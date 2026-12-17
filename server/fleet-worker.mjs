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
  const publish = () => parentPort.postMessage({ health: store.health() });
  parentPort.postMessage({ id: 0, value: true, health: store.health() });
  let cleanupDone = Promise.resolve();
  parentPort.on('message', async ({ id, action, args }) => {
    try {
      if (!['list', 'detail', 'observe', 'clearCurrent', 'importRoster', 'cleanup', 'backup', 'close'].includes(action)) throw new Error('Unknown fleet operation');
      let value;
      if (action === 'cleanup') {
        // Serialize cleanup requests while ordinary fleet reads and writes can run between batches.
        const cleanup = cleanupDone.then(() => store.cleanup(args[0], {
          defer: workerData.deferCleanup,
          stopping: () => Atomics.load(stop, 0) !== 0,
          publish,
        }));
        cleanupDone = cleanup.catch(() => {});
        await cleanup;
      } else {
        if (action === 'close') await cleanupDone;
        value = store[action](...args);
        if (action === 'observe' || action === 'importRoster') publish();
      }
      parentPort.postMessage({ id, value });
      if (action === 'close') parentPort.close();
    } catch (error) { parentPort.postMessage({ id, error: String(error), errcode: error?.errcode }); }
  });
} catch (error) { parentPort.postMessage({ id: 0, error: String(error) }); parentPort.close(); }
