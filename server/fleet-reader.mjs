import { FleetReader } from './fleet-store.mjs';

const respond = (message) => process.send(message, error => { if (error) process.exit(1); });
try {
  const reader = new FleetReader(process.argv[2]);
  process.on('disconnect', () => reader.close());
  process.on('message', ({ id, action, args }) => {
    try {
      let value;
      if (action === 'pin') value = reader.pin();
      else if (action === 'release') reader.release();
      else if (action === 'list' || action === 'detail') value = reader.read(action, ...args);
      else throw new Error('Unknown fleet read operation');
      respond({ id, value });
    } catch (error) { respond({ id, error: String(error) }); }
  });
  respond({ id: 0, value: true });
} catch (error) {
  process.send({ id: 0, error: String(error) }, () => process.exit(1));
}
