import { createServer, request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SlowProxyOptions {
	upstreamPort: number;
	port: number;
	/** Milliseconds over which a response body for this path is spread. Zero sends it at once. */
	durationFor: (path: string) => number;
	/** Receives one line per response when set: `METHOD path range=… if-range=… status=…`. */
	log?: (line: string) => void;
}

const ARTIFACT_PATH = '/fleet/offline/v2/artifacts/';
const DEFAULT_BODY_MS = 3000;

/** Fleet archive bodies take `archiveMs`; every other body keeps the usual three seconds. */
export function backgroundDuration(archiveMs: number): (path: string) => number {
	return path => path.includes(ARTIFACT_PATH) ? archiveMs : DEFAULT_BODY_MS;
}

export const uniformDuration = (ms = DEFAULT_BODY_MS) => () => ms;

function header(req: IncomingMessage, name: string): string {
	const value = req.headers[name];
	return Array.isArray(value) ? value.join(',') : value ?? '-';
}

/**
 * Proxies the fixture API with response bodies spread over time so UI tests can watch
 * progress, leave the app mid-download, and resume. Headers, ranges and status pass through.
 */
export async function startSlowProxy(options: SlowProxyOptions): Promise<{ port: number; close: () => Promise<void> }> {
	const proxy = createServer((req, res) => {
		const path = req.url ?? '/';
		const upstream = request({ host: '127.0.0.1', port: options.upstreamPort, path, method: req.method, headers: req.headers }, async response => {
			response.on('error', error => res.destroy(error));
			const status = response.statusCode ?? 502;
			options.log?.(`${req.method} ${path} range=${header(req, 'range')} if-range=${header(req, 'if-range')} status=${status}`);
			res.writeHead(status, response.headers);
			const chunks: Buffer[] = [];
			for await (const chunk of response) chunks.push(chunk);
			const body = Buffer.concat(chunks), duration = Math.max(0, options.durationFor(path));
			const pieces = duration > 0 ? Math.min(30, body.length) : 0;
			if (!pieces) { res.end(body); return; }
			for (let index = 0; index < pieces && !res.destroyed; index++) {
				res.write(body.subarray(Math.floor(index * body.length / pieces), Math.floor((index + 1) * body.length / pieces)));
				// A fixed thirtieth per piece keeps tiny bodies as quick as they always were.
				await new Promise(resolve => setTimeout(resolve, duration / 30));
			}
			res.end();
		});
		upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
		req.pipe(upstream);
	});
	await new Promise<void>(resolve => proxy.listen(options.port, '127.0.0.1', resolve));
	return {
		port: (proxy.address() as AddressInfo).port,
		close: () => new Promise(resolve => { proxy.closeAllConnections(); proxy.close(() => resolve()); }),
	};
}
