import { FleetReader } from './fleet-store.mjs';

const respond = (message) => process.send(message, error => { if (error) process.exit(1); });
// Report idle RSS after releasing the SQL snapshot and sending the large reply.
// The parent waits for this sample before returning the slot to admission.
function respondToRead(id, message) {
  process.send({ id, ...message }, error => {
    if (error) process.exit(1);
    setImmediate(() => {
      globalThis.gc?.();
      respond({ id, idleRss: process.memoryUsage.rss() });
    });
  });
}
try {
  const reader = new FleetReader(process.argv[2]);
  process.on('disconnect', () => reader.close());
  process.on('message', ({ id, action, args }) => {
    try {
      let value;
      if (action === 'pin') value = reader.pin();
      else if (action === 'release') reader.release();
      else if (action === 'list' || action === 'detail') return respondToRead(id, { value: reader.read(action, ...args) });
      else throw new Error('Unknown fleet read operation');
      respond({ id, value });
    } catch (error) {
      if (action === 'list' || action === 'detail') respondToRead(id, { error: String(error) });
      else respond({ id, error: String(error) });
    }
  });
  respond({ id: 0, value: true, idleRss: process.memoryUsage.rss() });
} catch (error) {
  process.send({ id: 0, error: String(error) }, () => process.exit(1));
}
