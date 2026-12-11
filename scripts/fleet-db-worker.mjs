import * as sqlite from 'node:sqlite';
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { acquireBackupStaging } from './fleet-backup-staging.mjs';
import { acquireFleetReader, fleetReaderGuard } from '../server/fleet-wal.mjs';

process.once('disconnect', () => process.exit(1));
const [action, source, destination] = process.argv.slice(2);
const releaseStaging = destination ? acquireBackupStaging(dirname(destination)) : undefined;
// Fleet backups are recovery artifacts, not generic SQLite exports. Validate
// the initialized version and required v1 tables/columns on the pinned view.
function check(database) {
  if (!Number(database.prepare('PRAGMA page_count').get().page_count)) throw new Error('Uninitialized fleet database (zero pages)');
  const result = database.prepare('PRAGMA integrity_check').all();
  if (result.length !== 1 || result[0].integrity_check !== 'ok') throw new Error('Database integrity check failed');
  const expected = {
    migrations: ['version'], cars: ['id', 'data', 'last', 'signature'],
    assertions: ['id', 'car_id', 'data'], consists: ['id', 'data'],
    events: ['id', 'timestamp', 'data'], event_cars: ['event_id', 'car_id'],
    meta: ['key', 'data'],
  };
  for (const [table, columns] of Object.entries(expected)) {
    if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? COLLATE NOCASE").get(table)) {
      throw new Error(`Invalid fleet schema: missing table ${table}`);
    }
    // The service uses SQLite identifiers, not case-sensitive metadata
    // equality or stricter declared-type checks. Let SQLite resolve them.
    try { database.prepare(`SELECT ${columns.join(',')} FROM ${table} LIMIT 0`).all(); }
    catch { throw new Error(`Invalid fleet schema: missing columns in ${table}`); }
  }
  if (database.prepare('SELECT MAX(version) AS v FROM migrations').get().v !== 1) throw new Error('Invalid fleet schema: expected migration version 1');
}
try {
  const release = acquireFleetReader(source);
  let db;
  try {
    const guard = fleetReaderGuard(source); guard();
    db = new sqlite.DatabaseSync(source, { readOnly: true });
    db.exec('PRAGMA busy_timeout=3000; BEGIN');
    if (action === 'backup') {
      const pages = Number(db.prepare('PRAGMA page_count').get().page_count);
      const pageSize = Number(db.prepare('PRAGMA page_size').get().page_size);
      const disk = statfsSync(dirname(destination));
      if (disk.bavail * disk.bsize < pages * pageSize + 2 * 1024 ** 3) throw new Error('Insufficient space for fleet backup');
      // The first read and integrity check establish the same snapshot used
      // by SQLite's physical backup API; VACUUM cannot run in this transaction
      // and could silently omit damaged source pages.
      check(db); guard();
      if (!sqlite.backup) throw new Error('Fleet backup requires Node.js 22.16 or newer');
      await sqlite.backup(db, destination, { rate: 1000 });
    } else check(db);
    guard();
    db.exec('COMMIT');
  } finally {
    db?.close(); release();
  }
  process.send?.('readerReleased');
  if (destination) {
    const snapshot = new sqlite.DatabaseSync(destination);
    try {
      // Publish a standalone SQLite file, never a main file depending on WAL.
      if (snapshot.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') throw new Error('Could not finalize standalone fleet backup');
      check(snapshot);
    } finally { snapshot.close(); }
  }
} finally { releaseStaging?.(); }
process.removeAllListeners('disconnect');
if (process.connected) process.disconnect();
