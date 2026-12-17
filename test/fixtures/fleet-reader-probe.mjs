import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { threadId, workerData } from 'node:worker_threads';

const config = workerData?.fleetProbe || JSON.parse(process.env.SFN_TEST_READER_PROBE || 'null');
if (config) {
  const { journal, releaseFile, writerReleaseFile, mode, reader } = config;
  const probe = (step, fields) => appendFileSync(journal, JSON.stringify({ step, threadId: threadId || process.pid, reader, ...fields }) + '\n');
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  const hold = (target = 1, file = releaseFile) => {
    const deadline = performance.now() + 4500;
    while (performance.now() < deadline) {
      if (existsSync(file) && Number(readFileSync(file, 'utf8')) >= target) return;
      Atomics.wait(sleep, 0, 0, 5);
    }
    throw new Error('Timed out waiting to release fleet reader probe');
  };
  if (mode === 'opening' || mode === 'failed-open') {
    probe('opening');
    if (reader === 1) {
      hold();
      if (mode === 'failed-open') throw new Error('Synthetic reader handshake failure');
    }
    if (mode === 'failed-open' && reader === 2) hold(2);
  }
  const prepare = DatabaseSync.prototype.prepare;
  let held = false;
  let histories = 0;
  if (mode === 'memory') {
    const rss = process.memoryUsage.rss;
    process.memoryUsage.rss = () => reader === 1 && histories ? 65 * 1024 ** 2 : rss();
  }
  DatabaseSync.prototype.prepare = function (sql) {
    if (mode === 'slow-list' && reader === 1 && sql.startsWith('SELECT id,') && sql.includes('FROM cars ORDER BY rowid')) {
      probe('list');
      hold();
    }
    if (/^SELECT (DISTINCT )?e\.id,e\.data,e\.timestamp FROM events/.test(sql)) {
      histories++;
      probe('history');
      if (mode === 'slow') Atomics.wait(sleep, 0, 0, 500);
      if (mode === 'hold' && !held) { held = true; hold(); }
      if (mode === 'serial') hold(histories);
      if (mode === 'native' && reader === 1) {
        // Enter a synchronous SQLite statement which cannot return for 4.5 s.
        this.function('synthetic_delay', () => { Atomics.wait(sleep, 0, 0, 4500); return 1; });
        prepare.call(this, 'SELECT synthetic_delay()').get();
      }
    }
    if (mode === 'pin' && sql === "SELECT data FROM meta WHERE key='observedAt'") {
      probe('pin');
      if (!held) { held = true; hold(); }
    }
    return prepare.call(this, sql);
  };
  if (writerReleaseFile) {
    const exec = DatabaseSync.prototype.exec;
    let commits = 0;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'COMMIT' && existsSync(writerReleaseFile)) {
        probe('commit');
        hold(++commits, writerReleaseFile);
      }
      return exec.call(this, sql);
    };
  } else if (mode === 'hold') {
    const exec = DatabaseSync.prototype.exec;
    let probed = false;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'BEGIN' && !probed) {
        probed = true;
        let errcode = null;
        exec.call(this, 'BEGIN');
        try { exec.call(this, 'CREATE TABLE read_only_probe(id)'); }
        catch (error) { errcode = error.errcode; }
        finally { exec.call(this, 'ROLLBACK'); }
        probe('write-probe', { errcode });
      }
      return exec.call(this, sql);
    };
  }
}
