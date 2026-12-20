import { createServer } from '../server/index';
import { createFixtureService, fixtureNow } from './fixture-service';
import { backgroundDuration, startSlowProxy, uniformDuration } from './slow-proxy';

Date.now = () => fixtureNow * 1000;
const fixture = await createFixtureService();
if (process.env.FIXTURE_EXPRESS === '1') {
  const { installExpressUIFixture } = await import('./express-ui-fixture');
  installExpressUIFixture(fixture.service);
}
if (process.env.FIXTURE_NJT === '1') {
  const { installNjtUIFixture } = await import('./njt-ui-fixture');
  installNjtUIFixture(fixture.service);
}
// Analytics writes beside the temporary fleet database, never into ./state.
process.env.STATE_DIR = fixture.directory;
const app = await createServer(fixture.service, { exemptLoopbackRateLimits: true });
if (process.env.FIXTURE_TRACK_MAP === '1') {
  const { installTrackMapFixtureControls } = await import('./track-map-fixture');
  installTrackMapFixtureControls(app);
}
if (process.env.FIXTURE_NJT === '1') {
  app.addHook('onRequest', async request => { console.log('[beta-fixture-request] ' + request.method + ' ' + request.url); });
}
app.addHook('onClose', async () => { await fixture.close(); });
const port = Number(process.env.FIXTURE_PORT || 8092);
// The same API on a second port with every response body spread over three seconds,
// so UI tests can watch loading progress. Headers, ranges and status pass through.
const slowPort = Number(process.env.FIXTURE_SLOW_PORT || 0);
// A third port for leaving the app mid-download: fleet archive bodies take
// FIXTURE_BACKGROUND_ARCHIVE_MS (default 15 s) and every other body three seconds.
const backgroundPort = Number(process.env.FIXTURE_BACKGROUND_PORT || 0);
const log = process.env.FIXTURE_LOG_RANGES === '1' ? (line: string) => console.log('[fixture] ' + line) : undefined;
const proxies = await Promise.all([
  ...(slowPort ? [startSlowProxy({ upstreamPort: port, port: slowPort, durationFor: uniformDuration(), log })] : []),
  ...(backgroundPort ? [startSlowProxy({ upstreamPort: port, port: backgroundPort, log,
    durationFor: backgroundDuration(Number(process.env.FIXTURE_BACKGROUND_ARCHIVE_MS || 15000)) })] : []),
]);
for (const proxy of proxies) app.addHook('onClose', proxy.close);
await app.listen({ host: '127.0.0.1', port });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { void app.close().then(() => process.exit(0)); });
