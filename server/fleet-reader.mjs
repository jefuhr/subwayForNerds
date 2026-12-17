import { parentPort, workerData } from 'node:worker_threads';
import { FleetReader } from './fleet-store.mjs';

try {
  const reader = new FleetReader(workerData.file);
  const membershipVersion = new BigInt64Array(workerData.membershipVersion);
  parentPort.postMessage({ id: 0, value: true });
  parentPort.on('message', ({ id, action, args }) => {
    try {
      if (action === 'close') {
        reader.close();
        parentPort.postMessage({ id });
        parentPort.close();
      } else if (action === 'list' || action === 'detail') {
        parentPort.postMessage({ id, value: reader.read(action, ...args, membershipVersion) });
      } else throw new Error('Unknown fleet read operation');
    } catch (error) { parentPort.postMessage({ id, error: String(error), errcode: error?.errcode }); }
  });
} catch (error) { parentPort.postMessage({ id: 0, error: String(error) }); parentPort.close(); }
