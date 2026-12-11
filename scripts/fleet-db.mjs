import { fork } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { link } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { assertOutsideBackupStaging, cleanupBackupStaging, createBackupStaging, findOrphanedBackupStaging } from './fleet-backup-staging.mjs';
import { fleetReaderTimeoutMs, watchFleetReader } from '../server/fleet-wal.mjs';

const [action, input, output] = process.argv.slice(2);
if (!['backup', 'check'].includes(action) || !input || (action === 'backup' && !output)) {
  throw new Error('Usage: node scripts/fleet-db.mjs check <database> | backup <database> <new-snapshot>');
}
const inputPath = resolve(input);
assertOutsideBackupStaging(inputPath);
if (!existsSync(inputPath)) throw new Error('Source database does not exist');
const file = realpathSync.native(inputPath);
assertOutsideBackupStaging(file);
const outputPath = output && resolve(output);
if (outputPath) assertOutsideBackupStaging(outputPath);
if (outputPath && existsSync(outputPath)) throw new Error('Destination exists; refusing to overwrite it');
const destination = outputPath && join(realpathSync.native(dirname(outputPath)), basename(outputPath));
if (destination) assertOutsideBackupStaging(destination);
// Report abandoned staging to both human-readable command output and stderr;
// leave it to an operator to preserve or remove after confirming ownership.
if (action === 'backup') {
  const { orphans, deferred } = findOrphanedBackupStaging(dirname(destination));
  for (const { path, bytes } of orphans) {
    const message = `Orphaned backup staging: ${path} (${bytes === null ? 'size unknown' : `${bytes} bytes`}); left intact for operator review`;
    console.warn(message); console.log(message);
  }
  if (deferred) {
    const message = 'Orphan staging scan deferred: another backup owner may still be active';
    console.warn(message); console.log(message);
  }
}
// Only a completed, validated backup becomes visible at the requested path.
const staging = action === 'backup' ? createBackupStaging(dirname(destination)) : undefined;
const snapshot = staging && join(staging.path, 'snapshot.sqlite');
try {
  await new Promise((resolve, reject) => {
    const child = fork(new URL('./fleet-db-worker.mjs', import.meta.url), [action, file, ...(snapshot ? [snapshot] : [])]);
    let failure;
    const abort = error => { failure ??= error; child.kill('SIGKILL'); };
    // Stay in the caller's process group. A graceful signal aborts the child
    // and waits for its close before releasing staging ownership.
    const interrupt = () => abort(new Error('Fleet database operation interrupted'));
    process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
    const stopWatch = watchFleetReader(file, {}, abort);
    const timeout = setTimeout(() => abort(new Error('Fleet database operation timed out')), fleetReaderTimeoutMs);
    child.on('message', message => { if (message === 'readerReleased') stopWatch(); });
    child.once('error', error => { failure = error; });
    child.once('close', code => {
      clearTimeout(timeout); stopWatch();
      process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
      if (failure || code !== 0) reject(failure || new Error(`Fleet database operation failed (${code})`));
      else resolve();
    });
  });
  if (snapshot) {
    await link(snapshot, destination); // Atomic and refuses overwrite even if another command won the race.
    console.log(`Consistent snapshot created: ${destination}`);
  } else console.log('Database integrity: ok');
} finally {
  if (staging) {
    try { cleanupBackupStaging(staging.path); }
    finally { staging.release(); }
  }
}
