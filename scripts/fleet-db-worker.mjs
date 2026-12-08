import { DatabaseSync } from 'node:sqlite';
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { acquireFleetReader, fleetReaderGuard } from '../server/fleet-wal.mjs';

process.once('disconnect', () => process.exit(1));
const [action, source, destination] = process.argv.slice(2);
const release = acquireFleetReader(source);
let db;
function check(database) {
  const result = database.prepare('PRAGMA integrity_check').all();
  if (result.length !== 1 || result[0].integrity_check !== 'ok') throw new Error('Database integrity check failed');
}
try {
  const guard = fleetReaderGuard(source); guard();
  db = new DatabaseSync(source, { readOnly: true });
  db.exec('PRAGMA busy_timeout=3000');
  if (action === 'backup') {
    const pages = Number(db.prepare('PRAGMA page_count').get().page_count);
    const pageSize = Number(db.prepare('PRAGMA page_size').get().page_size);
    const disk = statfsSync(dirname(destination));
    if (disk.bavail * disk.bsize < pages * pageSize + 2 * 1024 ** 3) throw new Error('Insufficient space for fleet backup');
    db.prepare('VACUUM INTO ?').run(destination);
  } else check(db);
  guard();
} finally {
  db?.close(); release();
}
process.send?.('readerReleased');
if (destination) {
  const snapshot = new DatabaseSync(destination, { readOnly: true });
  try { check(snapshot); } finally { snapshot.close(); }
}

process.removeAllListeners('disconnect');
if (process.connected) process.disconnect();
