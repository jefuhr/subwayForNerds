import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetReader, FleetStore } from '../server/fleet-store.mjs';

test('detail and inventory pages materialize only the cars they return', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sfn-reader-materialization-'));
  const file = join(dir, 'synthetic.sqlite');
  const store = new FleetStore(file);
  const now = 1000;
  const car = 'nyct:R160:1';
  store.importRoster(Array.from({ length: 220 }, (_, i) => ({
    car_number: String(i + 1), car_class: 'R160', retirement_date: 'In-Service', marker: `materialization-${i + 1}`,
  })), '2026-01-01', 1);
  store.importRoster([{ car_number: '1', car_class: 'R46', retirement_date: 'Scrapped' }], '2026-01-01', 1);
  const expectedDetail = store.detail(car, now);
  const expectedList = store.list({ page: '2' }, now);
  const reader = new FleetReader(file);
  t.after(async () => { reader.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const parse = JSON.parse;
  const materialized: number[] = [];
  t.mock.method(JSON, 'parse', (text: string) => {
    const marker = /"marker":"materialization-(\d+)"/.exec(text);
    if (marker) materialized.push(Number(marker[1]));
    return parse(text);
  });
  reader.pin();
  assert.deepEqual(reader.read('detail', car, now, new Map()), expectedDetail);
  const detailCars = materialized.splice(0);
  assert.deepEqual(detailCars, [1]);
  reader.pin();
  assert.deepEqual(reader.read('list', { page: '2' }, now, new Map()), expectedList);
  assert.deepEqual(materialized, Array.from({ length: 100 }, (_, i) => i + 101));
});
