import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const prefix = '.fleet-backup-v2-';
const stagingName = /^\.fleet-backup-v2-[A-Za-z0-9]{6}$/;
const marker = 'fleet-backup-staging-v2\n';
const markerName = 'owner';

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
  return stagingName.test(basename(path)) && readFileSync(join(path, markerName), 'utf8') === marker;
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
      let confirmed;
      try { confirmed = owned(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (confirmed) rmSync(path, { recursive: true, force: true });
    }
  } finally { release(); }
}

export function createBackupStaging(directory) {
  reap(directory);
  const release = lock(directory);
  let path;
  try {
    path = mkdtempSync(join(directory, prefix));
    writeFileSync(join(path, markerName), marker, { flag: 'wx' });
    return { path, release };
  } catch (error) {
    try { if (path) rmSync(path, { recursive: true, force: true }); } finally { release(); }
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
