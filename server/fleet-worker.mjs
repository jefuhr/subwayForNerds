import { parentPort, workerData } from 'node:worker_threads';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { FleetStore } from './fleet-store.mjs';

try {
  await mkdir(dirname(workerData.file), { recursive: true });
  const store = new FleetStore(workerData.file);
  if (!store.db.prepare("SELECT data FROM meta WHERE key='roster'").get()) {
    const seed = JSON.parse(gunzipSync(Buffer.from(await readFile(new URL('../data/fleet-roster.base64', import.meta.url), 'utf8'), 'base64')).toString());
    store.importRoster(seed.rows, seed.date);
  }
  store.importSupplement(JSON.parse(await readFile(new URL('../data/fleet-supplement.json', import.meta.url), 'utf8')));
  const stop = new Int32Array(workerData.stopBuffer);
  let membershipVersion = 0n;
  const readWalLimit = workerData.walReadLimitBytes ?? 16 * 1024 ** 2;
  const health = () => {
    const sample = store.health();
    // A failed stats probe must not turn a committed observation into a failed write.
    let readWalStatus;
    try { readWalStatus = store.readWalStatus(readWalLimit, sample.walSizeBytes); }
    catch { readWalStatus = 'checkpoint-failed'; }
    return { ...sample, readWalStatus };
  };
  const publish = () => parentPort.postMessage({ health: health() });
  parentPort.postMessage({ id: 0, value: true, health: health() });
  let cleanupDone = Promise.resolve();
  parentPort.on('message', async ({ id, action, args }) => {
    try {
      let value;
      if (action === 'cleanup') {
        // Serialize cleanup requests while observations can run between batches.
        const cleanup = cleanupDone.then(() => store.cleanup(args[0], {
          defer: workerData.deferCleanup,
          stopping: () => Atomics.load(stop, 0) !== 0,
          publish,
        }));
        cleanupDone = cleanup.catch(() => {});
        await cleanup;
      } else if (action === 'current') {
        value = { version: membershipVersion, current: store.current };
      } else if (action === 'membershipVersion') {
        value = membershipVersion;
      } else if (action === 'observe' || action === 'clearCurrent') {
        // Both actions finish synchronously before another message can sample the generation.
        store[action](...args);
        membershipVersion++;
        if (action === 'observe') publish();
      } else if (action === 'checkpointForReads') {
        try { value = store.checkpointForReads(readWalLimit); }
        finally { publish(); }
      } else if (['importRoster', 'backup', 'close'].includes(action)) {
        if (action === 'close') await cleanupDone;
        value = store[action](...args);
        if (action === 'importRoster') publish();
      } else throw new Error('Unknown fleet operation');
      parentPort.postMessage({ id, value });
      if (action === 'close') parentPort.close();
    } catch (error) { parentPort.postMessage({ id, error: String(error), errcode: error?.errcode }); }
  });
} catch (error) { parentPort.postMessage({ id: 0, error: String(error) }); parentPort.close(); }
