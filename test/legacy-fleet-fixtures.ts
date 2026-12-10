import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

// Temporary compatibility fixture for unchanged native UI tests only. This is
// never imported by the production server. Both archives contain five synthetic
// cars and one observation; no database or export work occurs during requests.
export async function installLegacyFleetFixtures(app: FastifyInstance) {
  const prefix = (process.env.APP_BASE || '/subwaysForNerds/') + 'api/v1/fleet/offline/v2/';
  const fixture = async (days: number) => {
    const manifest = JSON.parse(await readFile(new URL(`fixtures/legacy-fleet/${days}.json`, import.meta.url), 'utf8'));
    const bytes = await readFile(new URL(`fixtures/legacy-fleet/${days}.jsonl.gz`, import.meta.url));
    return { manifest: { ...manifest, downloadURL: prefix + 'artifacts/' + manifest.id + '.jsonl.gz' }, bytes };
  };
  const fixtures = new Map([[7, await fixture(7)], [30, await fixture(30)]]);
  const jobs = new Map<string, { days: number, polls: number }>();
  const progress = { stage: 'history', label: 'Scanning movement history', step: 6, steps: 8, done: 1, total: 2, fraction: 0.5 };
  const state = (jobId: string, job: { days: number, polls: number }) => job.polls < 2
    ? { jobId, state: 'preparing', progress }
    : { jobId, state: 'ready', manifest: fixtures.get(job.days)!.manifest };
  app.addHook('preHandler', (req, reply, done) => {
    if (!req.url.startsWith(prefix)) return done();
    const path = req.url.slice(prefix.length);
    if (req.method === 'POST' && path === 'packs') {
      const selection = req.body as { equipment?: unknown[], yards?: unknown[], historyDays?: number } | undefined;
      if (!selection || !Array.isArray(selection.equipment) || selection.equipment.length || !Array.isArray(selection.yards) || selection.yards.length || !fixtures.has(selection.historyDays!)) {
        void reply.code(400).send({ error: 'Legacy fixture supports only Everything, 7 or 30 days' });
        return;
      }
      const jobId = randomUUID(), job = { days: selection.historyDays!, polls: selection.historyDays === 30 ? 0 : 2 };
      jobs.set(jobId, job);
      void reply.code(job.polls < 2 ? 202 : 200).send(state(jobId, job));
      return;
    }
    if (req.method === 'GET' && path.startsWith('packs/')) {
      const jobId = path.slice('packs/'.length), job = jobs.get(jobId);
      if (!job) { void reply.code(404).send({ error: 'Unknown legacy fixture job' }); return; }
      job.polls++;
      void reply.code(job.polls < 2 ? 202 : 200).send(state(jobId, job));
      return;
    }
    if (req.method === 'GET' && path.startsWith('artifacts/')) {
      const item = [...fixtures.values()].find(({ manifest }) => path === 'artifacts/' + manifest.id + '.jsonl.gz');
      if (item) {
        void reply.type('application/gzip').header('Content-Length', item.bytes.length).send(item.bytes);
        return;
      }
    }
    done();
  });
}
