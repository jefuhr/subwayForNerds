import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, readFileSync, readdirSync, rmdirSync, unlinkSync, lstatSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';

const prefix = '.fleet-backup-v2-';
const stagingName = /^\.fleet-backup-v2-[A-Za-z0-9]{6}$/;
const marker = 'fleet-backup-staging-v2\n';
const markerName = 'owner';
const createdFiles = new Set([markerName, 'snapshot.sqlite', 'snapshot.sqlite-journal', 'snapshot.sqlite-wal', 'snapshot.sqlite-shm']);

// Both lexical and canonical paths are checked by the CLI; never use the
// tool's private staging tree as a recovery source or destination.
export function assertOutsideBackupStaging(path) {
  if (path.split(sep).some(component => component.startsWith('.fleet-backup-'))) {
    throw new Error('Input or output cannot be inside the fleet backup staging namespace; preserve recovery files outside it first');
  }
}

// Shared locks prove a cooperating supervisor or reader still owns staging.
// An exclusive rollback-journal lock is necessary to reclaim any orphan.
// The coordination file is persistent and must never be unlinked.
function lock(directory, exclusive = false) {
  const db = new DatabaseSync(join(realpathSync(directory), '.fleet-backup-jobs.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=${exclusive ? 0 : 3000}`);
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') throw new Error('Backup staging coordination requires DELETE journal mode');
    db.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN; SELECT name FROM sqlite_master');
  } catch (error) { db.close(); throw error; }
  return () => db.close();
}

function owned(path) {
  return stagingName.test(basename(path)) && lstatSync(path).isDirectory() &&
    lstatSync(join(path, markerName)).isFile() && readFileSync(join(path, markerName), 'utf8') === marker;
}

// Never recurse. A directory containing an unexpected file, link or nested
// job is not ours to reclaim; even known files remain untouched in that case.
export function cleanupBackupStaging(path) {
  try {
    if (!owned(path)) { console.warn(`Unexpected backup staging ownership; leaving ${path} intact`); return; }
    const entries = readdirSync(path, { withFileTypes: true });
    if (entries.some(entry => !createdFiles.has(entry.name) || !entry.isFile())) {
      console.warn(`Unexpected contents in backup staging; leaving ${path} intact`);
      return;
    }
    for (const entry of entries) if (entry.name !== markerName) unlinkSync(join(path, entry.name));
    unlinkSync(join(path, markerName));
    rmdirSync(path);
  } catch (error) {
    // Never retry recursively, even if an external process changed the contents.
    console.warn(`Could not safely clean backup staging ${path}: ${error.message}`);
  }
}

// No deletion of older or unknown directories: they lack this ownership
// protocol. If another job is alive, defer reaping until a later invocation.
function reap(directory) {
  let release;
  try { release = lock(directory, true); }
  catch (error) { if ((error.errcode & 255) === 5 || (error.errcode & 255) === 6) return; throw error; }
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !stagingName.test(entry.name)) continue;
      const path = join(directory, entry.name);
      cleanupBackupStaging(path);
    }
  } finally { release(); }
}

export function createBackupStaging(directory) {
  assertOutsideBackupStaging(directory);
  assertOutsideBackupStaging(realpathSync(directory));
  reap(directory);
  const release = lock(directory);
  let path;
  try {
    path = mkdtempSync(join(directory, prefix));
    writeFileSync(join(path, markerName), marker, { flag: 'wx' });
    return { path, release };
  } catch (error) {
    try { if (path) cleanupBackupStaging(path); } finally { release(); }
    throw error;
  }
}

// The child owns staging separately, even if the supervisor is killed. If
// the supervisor died before this acquisition and a reaper won, fail before
// touching the source or writing the destination; never recreate staging.
export function acquireBackupStaging(path) {
  const release = lock(dirname(path));
  try { if (!owned(path)) throw new Error('Backup staging ownership is missing'); }
  catch (error) { release(); throw error; }
  return release;
}
