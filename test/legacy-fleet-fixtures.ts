import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

// Temporary compatibility fixture for unchanged native UI and HTTP import tests.
// Never imported by the production server. The static 30-day full pack comes from the recorded
// fixture roster; the small import fixtures contain five synthetic cars; no database or export work occurs during requests.
export async function installLegacyFleetFixtures(app: FastifyInstance) {
  const prefix = (process.env.APP_BASE || '/subwaysForNerds/') + 'api/v1/fleet/offline/';
  const packPrefix = prefix + 'v2/';
  const fixture = async (name: string) => {
    const manifest = JSON.parse(await readFile(new URL(`fixtures/legacy-fleet/${name}.json`, import.meta.url), 'utf8'));
    const bytes = await readFile(new URL(`fixtures/legacy-fleet/${name}.jsonl.gz`, import.meta.url));
    return { manifest: { ...manifest, downloadURL: packPrefix + 'artifacts/' + manifest.id + '.jsonl.gz' }, bytes };
  };
  const fixtures = new Map([['7', await fixture('7')], ['30', await fixture('30')], ['7-R211A', await fixture('7-R211A')]]);
  const snapshot = JSON.parse(await readFile(new URL('fixtures/legacy-fleet/snapshot/manifest.json', import.meta.url), 'utf8'));
  const snapshotPath = 'snapshots/' + snapshot.id + '.sqlite.gz';
  snapshot.downloadURL = prefix + snapshotPath;
  const snapshotBytes = await readFile(new URL(`fixtures/legacy-fleet/snapshot/${snapshot.id}.sqlite.gz`, import.meta.url));
  const jobs = new Map<string, { fixture: string, polls: number }>();
  const progress = { stage: 'history', label: 'Scanning movement history', step: 6, steps: 8, done: 1, total: 2, fraction: 0.5 };
  const state = (jobId: string, job: { fixture: string, polls: number }) => job.polls < 2
    ? { jobId, state: 'preparing', progress }
    : { jobId, state: 'ready', manifest: fixtures.get(job.fixture)!.manifest };
  app.addHook('preHandler', (req, reply, done) => {
    if (!req.url.startsWith(prefix)) return done();
    const path = req.url.slice(prefix.length);
    if (req.method === 'GET' && path === 'manifest') {
      void reply.send(snapshot);
      return;
    }
    if (req.method === 'GET' && path === snapshotPath) {
      void reply.type('application/gzip').header('Content-Length', snapshotBytes.length).send(snapshotBytes);
      return;
    }
    if (req.method === 'POST' && path === 'v2/packs') {
      const selection = req.body as { equipment?: unknown[], yards?: unknown[], historyDays?: number } | undefined;
      const fixtureName = selection && Array.isArray(selection.equipment) && Array.isArray(selection.yards) && !selection.yards.length
        ? !selection.equipment.length && [7, 30].includes(selection.historyDays!) ? String(selection.historyDays)
          : selection.historyDays === 7 && selection.equipment.length === 1 && selection.equipment[0] === 'R211A' ? '7-R211A' : undefined
        : undefined;
      if (!fixtureName) {
        void reply.code(400).send({ error: 'Legacy fixture supports only Everything (7 or 30 days) or R211A (7 days)' });
        return;
      }
      const jobId = randomUUID(), job = { fixture: fixtureName, polls: fixtureName === '30' ? 0 : 2 };
      jobs.set(jobId, job);
      void reply.code(job.polls < 2 ? 202 : 200).send(state(jobId, job));
      return;
    }
    if (req.method === 'GET' && path.startsWith('v2/packs/')) {
      const jobId = path.slice('v2/packs/'.length), job = jobs.get(jobId);
      if (!job) { void reply.code(404).send({ error: 'Unknown legacy fixture job' }); return; }
      job.polls++;
      void reply.code(job.polls < 2 ? 202 : 200).send(state(jobId, job));
      return;
    }
    if (req.method === 'GET' && path.startsWith('v2/artifacts/')) {
      const item = [...fixtures.values()].find(({ manifest }) => path === 'v2/artifacts/' + manifest.id + '.jsonl.gz');
      if (item) {
        void reply.type('application/gzip').header('Content-Length', item.bytes.length).send(item.bytes);
        return;
      }
    }
    done();
  });
}
