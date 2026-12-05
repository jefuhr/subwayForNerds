import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerFleetPackRoutes } from '../server/fleet-pack-routes';
import type { TransitService } from '../server/service';

// The fixture server freezes Date.now, so a loopback client in a UI test run would otherwise
// exhaust the five-per-minute pack budget for good after its fifth prepare.
test('pack preparation is rate limited for loopback clients unless a test fixture exempts them', async () => {
	const service = { packs: { ready: true, request: async () => ({ state: 'ready', jobId: 'job' }), status: () => undefined } } as unknown as TransitService;
	const statuses = async (exemptLoopback: boolean) => {
		const app = Fastify();
		await registerFleetPackRoutes(app, service, '/api/v1', { exemptLoopback });
		try {
			const codes: number[] = [];
			for (let i = 0; i < 6; i++) codes.push((await app.inject({ method: 'POST', url: '/api/v1/fleet/offline/v2/packs', payload: {}, remoteAddress: '127.0.0.1' })).statusCode);
			return codes;
		} finally { await app.close(); }
	};
	assert.deepEqual(await statuses(false), [200, 200, 200, 200, 200, 429]);
	assert.deepEqual(await statuses(true), [200, 200, 200, 200, 200, 200]);
});
