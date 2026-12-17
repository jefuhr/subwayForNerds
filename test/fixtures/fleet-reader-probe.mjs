import { DatabaseSync } from 'node:sqlite';
import { BroadcastChannel, receiveMessageOnPort, threadId, workerData } from 'node:worker_threads';

// Widen the synchronous history query window without creating a large database.
if (workerData?.fleetProbe) {
  const { channel, mode } = workerData.fleetProbe;
  const probe = new BroadcastChannel(channel);
  probe.unref();
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  const hold = () => {
    const deadline = performance.now() + 4000;
    while (performance.now() < deadline) {
      if (receiveMessageOnPort(probe)?.message === 'release') return;
      Atomics.wait(sleep, 0, 0, 5);
    }
    throw new Error('Timed out waiting to release fleet reader probe');
  };
  const prepare = DatabaseSync.prototype.prepare;
  let held = false;
  DatabaseSync.prototype.prepare = function (sql) {
    if (sql.startsWith('SELECT DISTINCT e.id,e.data,e.timestamp FROM events')) {
      probe.postMessage({ step: 'history', threadId });
      if (mode === 'slow') Atomics.wait(sleep, 0, 0, 500);
      if (mode === 'hold' && !held) { held = true; hold(); }
    }
    if (mode === 'pin' && sql === "SELECT data FROM meta WHERE key='observedAt'") {
      probe.postMessage({ step: 'pin', threadId });
      if (!held) { held = true; hold(); }
    }
    return prepare.call(this, sql);
  };
  if (mode === 'hold') {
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
        probe.postMessage({ step: 'write-probe', threadId, errcode });
      }
      return exec.call(this, sql);
    };
  }
}
