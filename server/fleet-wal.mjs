import { DatabaseSync } from 'node:sqlite';
import { realpathSync, statSync } from 'node:fs';

export const walRetainedBytes = 64 * 1024 ** 2;
export const walReaderBudgetBytes = 512 * 1024 ** 2;
export const fleetReaderTimeoutMs = 20 * 60_000;

export function fleetWalBytes(file) {
  const source = realpathSync(file);
  try { return statSync(source + '-wal').size; }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
}

// A separate SQLite lock database coordinates cooperating readers across
// workers AND the backup CLI. It contains no fleet data. SQLite releases the
// lock on connection/process exit; never unlink the lock database.
export function acquireFleetReader(file) {
  const source = realpathSync(file);
  const lock = new DatabaseSync(source + '.reader-lock.sqlite');
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
  catch (error) {
    lock.close();
    if ((error.errcode & 255) === 5 || (error.errcode & 255) === 6) {
      const busy = new Error('Another fleet export, backup or retention batch is active; retry shortly');
      busy.code = 'FLEET_READER_BUSY'; throw busy;
    }
    throw error;
  }
  return () => lock.close();
}

// No extra full-size copy: preserve one consistent snapshot, but fail closed
// instead of letting a slow export pin an arbitrarily large WAL.
export function fleetReaderGuard(file, options = {}) {
  const source = file;
  const started = performance.now();
  const limit = options.maximumWalBytes ?? walReaderBudgetBytes;
  const timeout = options.readerTimeoutMs ?? fleetReaderTimeoutMs;
  return () => {
    if (performance.now() - started >= timeout) throw new Error('Fleet read snapshot timed out');
    if (fleetWalBytes(source) > limit) throw new Error('Fleet WAL exceeds reader budget; retry after checkpoint');
  };
}

export function fleetWalHealth(file) {
  const bytes = fleetWalBytes(file);
  return { bytes, retainedLimitBytes: walRetainedBytes, readerBudgetBytes: walReaderBudgetBytes,
    status: bytes > walReaderBudgetBytes ? 'critical' : bytes > walRetainedBytes ? 'elevated' : 'ok' };
}

// The parent timer also observes WAL growth during blocked output/backpressure.
// It never closes or writes the live connection itself.
export function watchFleetReader(file, options, abort) {
  const guard = fleetReaderGuard(file, options);
  const timer = setInterval(() => {
    try { guard(); } catch (error) { clearInterval(timer); abort(error); }
  }, 1000);
  timer.unref();
  return () => clearInterval(timer);
}
