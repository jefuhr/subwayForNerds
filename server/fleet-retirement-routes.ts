import type { FastifyInstance, FastifyReply } from 'fastify';

const retirement = { error: 'Fleet downloads have been retired. Automatic board and trip saving continues.' };

export function registerRetiredFleetRoutes(app: FastifyInstance, api: string) {
  const prefix = api + '/fleet/offline/';
  const gone = (_req: unknown, reply: FastifyReply) => reply.code(410).header('Cache-Control', 'no-store').send(retirement);
  // Android treats 404 and 410 on binary downloads as expiry and may prepare
  // another pack. A terminal 409 prevents that automatic re-preparation.
  const conflict = (_req: unknown, reply: FastifyReply) => reply.code(409).header('Cache-Control', 'no-store').send(retirement);
  app.post(prefix + 'v2/packs', gone);
  app.get(prefix + 'v2/packs/:jobId', gone);
  app.get(prefix + 'manifest', gone);
  for (const suffix of ['v2/artifacts/:id.jsonl.gz', 'snapshots/:id.sqlite', 'snapshots/:id.sqlite.gz']) {
    app.get(prefix + suffix, { compress: false }, conflict);
  }
}
