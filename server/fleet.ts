import { Worker } from 'node:worker_threads';
import { setTimeout } from 'node:timers/promises';
import type { FleetDetail, FleetPage, FleetSnapshot } from '../shared/fleet';
import type { Train } from '../shared/types';
import type { FleetDatabaseHealth } from './fleet-store.mjs';
import { currentConsist } from '../shared/consist';
import { locationFor } from './transit';

const pendingObservationLimit = 8;
const observationRetryDelayMs = 250;
const observationAttemptLimit = 3;
const retryableSqliteCodes = new Set([5, 6, 13]); // SQLITE_BUSY, SQLITE_LOCKED, SQLITE_FULL

export function fleetSnapshot(train: Train, now: number): FleetSnapshot | undefined {
  if (!currentConsist(train.consist, now) || now - train.timestamp > 300 || train.assigned === false || ['CANCELED', 'DELETED'].includes(train.relationship || '')) return;
  const positionIndex = train.position?.stopId ? train.stops.findIndex(s => s.id === train.position!.stopId) : -1;
  const next = train.stops.find((s, index) => s.relationship !== 'SKIPPED' &&
    index >= Math.max(0, positionIndex + (train.position?.status === 'STOPPED_AT' ? 1 : 0)) &&
    ((s.arrival ?? s.departure) == null || (s.arrival ?? s.departure)! >= now));
  return { cars: train.consist.cars, namespace: train.feed === 'gtfs-si' ? 'sir' : 'nyct', observation: {
    timestamp: Math.min(train.timestamp, train.consist.updatedAt), locationTimestamp: train.position?.timestamp,
    location: train.position?.stopId ? locationFor(train) : next ? `Next reported stop · ${next.name}` : 'Position unavailable', route: train.route, tripKey: train.key,
    next: next ? { stationId: next.stationId, name: next.name, time: next.arrival ?? next.departure } : undefined,
  } };
}

export class FleetService {
  readonly worker: Worker;
  ready: Promise<unknown>;
  error = '';
  initialized = false;
  observationError: string | null = null;
  droppedSnapshots = 0;
  droppedObservations = 0;
  lastDropAt: string | null = null;
  databaseHealth: FleetDatabaseHealth | null = null;
  private serial = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (reason: Error) => void }>();
  private queued: { snapshots: FleetSnapshot[]; now: number; attempts: number; sequence: number }[] = [];
  private observationSequence = 0;
  private pendingClearAfter: number | null = null;
  private writing = false;
  private writeDone: Promise<void> = Promise.resolve();
  private closing = false;
  private readonly stop = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  constructor(file: string) {
    this.worker = new Worker(new URL('./fleet-worker.mjs', import.meta.url), { workerData: {
      file, stopBuffer: this.stop.buffer, deferCleanup: process.env.SFN_FLEET_DEFER_CLEANUP === '1',
    } });
    this.ready = new Promise((resolve, reject) => this.pending.set(0, { resolve, reject }));
    this.worker.on('message', ({ id, value, error, errcode, health }) => {
      if (health) this.databaseHealth = health;
      const pending = this.pending.get(id); if (!pending) return;
      this.pending.delete(id);
      if (error) {
        if (id === 0) this.error = error;
        pending.reject(Object.assign(new Error(error), { errcode }));
      }
      else pending.resolve(value);
    });
    const fail = (error: Error) => {
      this.error = error.message;
      this.databaseHealth = null;
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
    };
    this.worker.on('error', fail);
    this.worker.on('exit', () => fail(new Error('Fleet database worker is unavailable')));
    // Initialization may finish before the background startup task awaits it.
    void this.ready.then(() => { this.initialized = true; }).catch(() => {});
  }
  async call<T>(action: string, ...args: unknown[]): Promise<T> {
    await this.ready;
    if (this.error && this.worker.threadId === -1) throw new Error(this.error);
    const id = ++this.serial;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.worker.postMessage({ id, action, args }); });
  }
  list(query: Record<string, string>, now: number) { return this.call<FleetPage>('list', query, now); }
  detail(id: string, now: number) { return this.call<FleetDetail | undefined>('detail', id, now); }
  private recordDrops(...batches: FleetSnapshot[][]) {
    this.droppedSnapshots += batches.length;
    this.droppedObservations += batches.reduce((total, snapshots) => total + snapshots.length, 0);
    this.lastDropAt = new Date().toISOString();
  }
  private trimObservationQueue() {
    if (this.queued.length <= pendingObservationLimit) return;
    this.recordDrops(this.queued.shift()!.snapshots);
  }
  observe(snapshots: FleetSnapshot[], now: number) {
    if (this.closing) return;
    if (this.error) { if (snapshots.length) this.recordDrops(snapshots); return; }
    if (snapshots.length) {
      this.queued.push({ snapshots, now, attempts: 0, sequence: ++this.observationSequence });
      this.trimObservationQueue();
    } else {
      // Coalesce empty refreshes into one in-memory reporting reset outside the write queue.
      if (!this.observationSequence) return;
      this.pendingClearAfter = this.observationSequence;
    }
    if (this.writing) return;
    this.writing = true;
    this.writeDone = (async () => {
      while (this.queued.length || this.pendingClearAfter !== null) {
        const next = this.queued[0];
        if (this.pendingClearAfter !== null && (!next || next.sequence > this.pendingClearAfter)) {
          this.pendingClearAfter = null;
          try { await this.call('clearCurrent'); }
          catch (error) { this.observationError = String(error); }
          continue;
        }
        const batch = this.queued.shift()!;
        batch.attempts++;
        try {
          await this.call('observe', batch.snapshots, batch.now);
          this.observationError = null;
        } catch (error) {
          this.observationError = String(error);
          const code = error instanceof Error && 'errcode' in error && typeof error.errcode === 'number'
            ? error.errcode & 0xff : 0;
          const retry = retryableSqliteCodes.has(code) && batch.attempts < observationAttemptLimit;
          // A permanent worker failure or shutdown cannot drain an unwritable queue.
          if (this.error || (this.closing && retry)) {
            this.recordDrops(batch.snapshots, ...this.queued.map(entry => entry.snapshots));
            this.queued.length = 0;
            this.pendingClearAfter = null;
            break;
          }
          if (!retry) {
            this.recordDrops(batch.snapshots);
            continue;
          }
          // Retry in arrival order when there is room. Overflow favors the newest pending state.
          this.queued.unshift(batch);
          this.trimObservationQueue();
          await setTimeout(observationRetryDelayMs * batch.attempts);
        }
      }
      this.writing = false;
    })();
  }
  async close() {
    this.closing = true;
    Atomics.store(this.stop, 0, 1);
    try { await this.writeDone; await this.call('close'); }
    finally { await this.worker.terminate(); }
  }
}
