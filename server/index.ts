import Fastify, { type FastifyReply } from 'fastify';
import { accountOptions, registerAccounts } from './accounts';
import compress from '@fastify/compress';
import staticFiles from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { loadEnvFile } from 'node:process';
import { TransitService } from './service';
import { nowSeconds } from './transit';
import { transfers } from './transfers';
import { registerRetiredFleetRoutes } from './fleet-retirement-routes';
import { registerAnalytics } from './analytics';
import { FleetReadBusy } from './fleet';

export async function createServer(service = new TransitService({ fixtureDir: process.env.FIXTURE_DIR }), { exemptLoopbackRateLimits = false } = {}) {
  const app = Fastify({ trustProxy: process.env.SFN_TRUST_PROXY ? process.env.SFN_TRUST_PROXY.split(',') : false, logger: process.env.NODE_ENV === 'production' ? { serializers: { req: req => ({ method: req.method, url: req.url?.split('?')[0] }) } } : false });
  const base = process.env.APP_BASE || '/subwaysForNerds/';
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base)) throw new Error('APP_BASE must be an absolute path ending in /');
  await app.register(compress);
  const api = base + 'api/v1';
  let accounts;
  try { accounts = accountOptions(); } catch { app.log.error('Account configuration unavailable; authentication disabled'); }
  await registerAccounts(app, api, accounts, { exemptLoopback: exemptLoopbackRateLimits });
  registerAnalytics(app, api, service.catalog);
  const encoded = new WeakMap<object, { json: string; gzip: Buffer; etag: string; length: number }>();
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    return payload;
  });
  const send = (req: any, reply: any, value: unknown) => {
    let cached = typeof value === 'object' && value !== null ? encoded.get(value) : undefined;
    if (!cached) {
      const json = JSON.stringify(value), etag = '"' + createHash('sha1').update(json).digest('hex') + '"';
      cached = { json, gzip: gzipSync(json, { level: 4 }), etag, length: Buffer.byteLength(json) };
      if (typeof value === 'object' && value !== null) encoded.set(value, cached);
    }
    const { json, gzip, etag, length } = cached;
    reply.header('ETag', etag).header('Cache-Control', 'no-cache').type('application/json');
    reply.header('Vary', 'Accept-Encoding');
    // A 304 has no body, so it carries no length; clients reuse their cached copy.
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    // Clients receive the decoded body, so this is the size their download progress counts toward.
    reply.header('X-Uncompressed-Length', String(length));
    if ((req.headers['accept-encoding'] || '').split(',').some((s: string) => /^\s*gzip\s*(?:;\s*q=(?!0(?:\.0*)?\s*$)[\d.]+)?\s*$/.test(s))) return reply.header('Content-Encoding', 'gzip').send(gzip);
    return reply.send(json);
  };
  app.get(api + '/stations', (req, reply) => send(req, reply, service.catalog));
	app.get<{ Params: { mapVersion: string } }>(api + '/track-map/:mapVersion/snapshot', (req, reply) => {
		if (!service.trackMap) return reply.code(503).send({ error: 'Track map unavailable' });
		if (req.params.mapVersion !== service.trackMapVersion) return reply.code(404).send({ error: 'Unsupported track map version' });
		const snapshot = service.mapSnapshot();
		return snapshot ? send(req, reply, snapshot) : reply.code(503).send({ error: 'Track map unavailable' });
	});
  app.get<{ Params: { id: string } }>(api + '/stations/:id/board', (req, reply) => {
    const board = service.boards.get(req.params.id);
    return board ? send(req, reply, board) : reply.code(404).send({ error: 'Unknown station' });
  });
  app.get<{ Params: { id: string } }>(api + '/stations/:id/context', (req, reply) => {
    const context = service.context(req.params.id);
    return context ? send(req, reply, context) : reply.code(404).send({ error: 'Unknown station' });
  });
  app.get<{ Querystring: { key?: string } }>(api + '/trips', (req, reply) => {
    const detail = service.details.get(req.query.key || '');
    return detail ? send(req, reply, detail) : reply.code(404).send({ error: 'This trip is no longer in the current feed' });
  });
  app.get<{ Querystring: { key?: string; stopId?: string; sequence?: string } }>(api + '/trips/transfers', (req, reply) => {
    const { key, stopId, sequence } = req.query;
    if (!key || !stopId || (sequence != null && !/^\d+$/.test(sequence))) return reply.code(400).send({ error: 'Trip and valid stop identity required' });
    return send(req, reply, transfers(service.details.get(key)?.train, service.boards, stopId, sequence == null ? undefined : Number(sequence), nowSeconds()));
  });
  const readFleet = async <T>(reply: FastifyReply, read: (signal: AbortSignal) => Promise<T>, respond: (data: T) => FastifyReply) => {
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    reply.raw.once('close', abort);
    if (reply.raw.destroyed) abort();
    try {
      const data = await read(disconnected.signal);
      return disconnected.signal.aborted ? reply.hijack() : respond(data);
    } catch (error) {
      if (disconnected.signal.aborted) return reply.hijack();
      if (error instanceof FleetReadBusy) return reply.header('Retry-After', '1').code(503).send({ error: error.message });
      return reply.code(503).send({ error: 'Fleet database unavailable; departures are unaffected' });
    } finally { reply.raw.removeListener('close', abort); }
  };
  app.get<{ Querystring: Record<string, string> }>(api + '/fleet', (req, reply) => {
    const fleet = service.fleet;
    if (!fleet) return reply.code(503).send({ error: 'Fleet database is starting or unavailable' });
    if (Object.values(req.query).some(v => typeof v !== 'string' || v.length > 200) || (req.query.page && !/^[1-9]\d{0,5}$/.test(req.query.page))) return reply.code(400).send({ error: 'Invalid fleet filter' });
    return readFleet(reply, signal => fleet.list(req.query, nowSeconds(), signal), data => send(req, reply, data));
  });
  for (const kind of ['cars', 'consists']) app.get<{ Params: { id: string } }>(api + '/fleet/' + kind + '/:id', (req, reply) => {
    const fleet = service.fleet;
    if (!fleet) return reply.code(503).send({ error: 'Fleet database unavailable' });
    return readFleet(reply, signal => fleet.detail(req.params.id, nowSeconds(), signal), data =>
      data ? send(req, reply, data) : reply.code(404).send({ error: 'Car or consist has not been recorded' }));
  });
  app.get(api + '/fleet/health', () => {
    const fleet = service.fleet;
    const database = fleet?.databaseHealth;
    return {
      available: !!fleet?.initialized && !fleet.error && !fleet.readError, error: fleet?.error || fleet?.readError || null,
      lastCheckpoint: database?.lastCheckpoint ?? null, walSizeBytes: database?.walSizeBytes ?? null,
      sampledAt: database?.sampledAt ?? null, cleanup: database?.cleanup ?? null,
      observationError: fleet?.observationError ?? null,
      droppedSnapshots: fleet?.droppedSnapshots ?? 0, droppedObservations: fleet?.droppedObservations ?? 0,
      lastDropAt: fleet?.lastDropAt ?? null,
      // Keep the legacy health shape without consulting retired publishers.
      offline: { available: false, generatedAt: null, error: null },
      offlineV2: { available: false, error: null },
    };
  });
  registerRetiredFleetRoutes(app, api);
	app.get(api + '/health', () => {
		const now = nowSeconds();
		const feeds = [...service.slots.values()].map(({ state }) => ({
			...state,
			age: state.timestamp ? now - state.timestamp : null,
			fetchAge: state.fetchedAt ? now - state.fetchedAt : null,
		}));
		const arrivalsOk = feeds.filter(s => s.id !== 'subway-alerts').every(s => s.age !== null && s.age <= 90 && !s.error);
		const alertFeed = feeds.find(s => s.id === 'subway-alerts');
		// Alert snapshots can remain unchanged while polling succeeds. Allow two
		// 60-second polling intervals, without claiming an old snapshot is fresh.
		const alertsOk = !!alertFeed?.timestamp && alertFeed.fetchAge !== null && alertFeed.fetchAge <= 120 && !alertFeed.error;
		const alertsFresh = alertsOk && alertFeed?.age != null && alertFeed.age <= 90;
		return {
			status: arrivalsOk && alertsOk ? 'ok' : 'degraded',
			arrivals: { status: arrivalsOk ? 'ok' : 'degraded' },
			alerts: { status: alertsOk ? 'ok' : 'degraded', freshness: alertsFresh ? 'live' : 'uncertain' },
			feeds, stationCount: service.catalog.length, njt: service.njt.health(now), slowZones: service.slowZones.health(now),
			trackMap: { available: service.trackMapAvailable, version: service.trackMapVersion ?? null },
		};
	});
  app.get('/healthz', () => ({ status: 'ok' }));
  if (base !== '/') app.get(base.slice(0, -1), (_req, reply) => reply.redirect(base));
  if (existsSync(resolve('dist'))) {
    app.get(base + 'stats', (_req, reply) => reply.header('Cache-Control', 'no-cache').sendFile('index.html'));
    await app.register(staticFiles, { root: resolve('dist'), prefix: base, index: ['index.html'],
      setHeaders: (reply, file) => { reply.header('Cache-Control', file.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'); } });
  }
  app.addHook('onClose', () => service.stop());
  return app;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (existsSync('.env')) loadEnvFile('.env');
  const service = new TransitService({ fixtureDir: process.env.FIXTURE_DIR });
  // Empty station boards are available before any upstream request completes.
  service.refreshBoards();
  const app = await createServer(service);
  await app.listen({ host: process.env.HOST || '127.0.0.1', port: Number(process.env.PORT || 8091) });
  void service.start();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { void app.close().then(() => process.exit(0)); });
}
