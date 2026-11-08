import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startSlowProxy, backgroundDuration } from './slow-proxy';

const body = Buffer.from('0123456789'.repeat(100));

async function listen(server: Server): Promise<number> {
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	return (server.address() as AddressInfo).port;
}

async function upstream(): Promise<{ port: number; close: () => Promise<void> }> {
	const server = createServer((req, res) => {
		const range = req.headers.range?.match(/^bytes=(\d+)-$/);
		if (range) {
			const start = Number(range[1]);
			res.writeHead(206, { 'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}`, 'Content-Length': body.length - start, ETag: '"abc"' });
			res.end(body.subarray(start));
		} else {
			res.writeHead(200, { 'Content-Length': body.length, ETag: '"abc"' });
			res.end(body);
		}
	});
	const port = await listen(server);
	return { port, close: () => new Promise(resolve => server.close(() => resolve())) };
}

async function fetchTimed(url: string, headers: Record<string, string> = {}) {
	const started = performance.now();
	const response = await fetch(url, { headers });
	const bytes = Buffer.from(await response.arrayBuffer());
	return { response, bytes, elapsed: performance.now() - started };
}

test('background duration slows only fleet artifacts', () => {
	const duration = backgroundDuration(900);
	assert.equal(duration('/api/v1/fleet/offline/v2/artifacts/abc.jsonl.gz'), 900);
	assert.equal(duration('/api/v1/fleet/offline/v2/packs'), 3000);
	assert.equal(duration('/api/v1/stations'), 3000);
});

test('slow proxy spreads bodies over the path duration and passes ranges through', async () => {
	const origin = await upstream();
	const logged: string[] = [];
	const proxy = await startSlowProxy({ upstreamPort: origin.port, port: 0, durationFor: path => path.includes('slow') ? 600 : 0, log: line => logged.push(line) });
	try {
		const base = `http://127.0.0.1:${proxy.port}`;
		// Only lower bounds on time: an upper bound flakes on a loaded machine.
		const fast = await fetchTimed(base + '/fast');
		assert.equal(fast.response.status, 200);
		assert.deepEqual(fast.bytes, body);

		const slow = await fetchTimed(base + '/slow');
		assert.deepEqual(slow.bytes, body);
		assert.ok(slow.elapsed >= 500, `slow path took only ${slow.elapsed}ms`);

		const partial = await fetchTimed(base + '/slow', { Range: 'bytes=400-', 'If-Range': '"abc"' });
		assert.equal(partial.response.status, 206);
		assert.equal(partial.response.headers.get('content-range'), `bytes 400-999/1000`);
		assert.deepEqual(partial.bytes, body.subarray(400));
		assert.ok(logged.some(line => line === 'GET /slow range=bytes=400- if-range="abc" status=206'), logged.join('\n'));
	} finally {
		await proxy.close();
		await origin.close();
	}
});
