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

type WorkerReply = { id: number; value?: unknown; error?: string; errcode?: number; health?: FleetDatabaseHealth };

class FleetWorker {
  readonly ready: Promise<unknown>;
  private serial = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: Error) => void }>();
  private failure?: Error;

  constructor(readonly worker: Worker, onFailure: (error: Error) => void, onHealth?: (health: FleetDatabaseHealth) => void) {
    this.ready = new Promise((resolve, reject) => this.pending.set(0, { resolve, reject }));
    worker.on('message', ({ id, value, error, errcode, health }: WorkerReply) => {
      if (health) onHealth?.(health);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (error) {
        const failure = Object.assign(new Error(error), { errcode });
        if (id === 0) fail(failure);
        pending.reject(failure);
      } else pending.resolve(value);
    });
    const fail = (error: Error) => {
      if (this.failure) return;
      this.failure = error;
      onFailure(error);
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
    };
    worker.on('error', fail);
    worker.on('exit', () => fail(new Error('Fleet database worker is unavailable')));
  }

  async call<T>(action: string, ...args: unknown[]): Promise<T> {
    await this.ready;
    if (this.failure) throw this.failure;
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as T), reject });
      try { this.worker.postMessage({ id, action, args }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  async close() {
    try { await this.call('close'); }
    finally { await this.worker.terminate(); }
  }
}

const waitingReadLimit = 4;
const readSnapshotAttempts = 3;
export class FleetReadBusy extends Error {
  constructor() { super('Fleet reads are busy; please retry shortly'); }
}
type ReadValue = FleetPage | FleetDetail | undefined;
type ReadSubscriber = { resolve: (value: ReadValue) => void; reject: (error: unknown) => void };
type FleetRead = {
  key: string;
  action: 'list' | 'detail';
  args: [Record<string, string> | string, number];
  subscribers: Set<ReadSubscriber>;
};

export class FleetService {
  readonly worker: Worker;
  readonly ready: Promise<unknown>;
  error = '';
  readError = '';
  initialized = false;
  observationError: string | null = null;
  droppedSnapshots = 0;
  droppedObservations = 0;
  lastDropAt: string | null = null;
  databaseHealth: FleetDatabaseHealth | null = null;
  private readonly writer: FleetWorker;
  private readonly readerReady: Promise<FleetWorker>;
  private readonly reads = new Map<string, FleetRead>();
  private activeRead?: FleetRead;
  private writeSequence = 0;
  private queued: { snapshots: FleetSnapshot[]; now: number; attempts: number; sequence: number }[] = [];
  private observationSequence = 0;
  private pendingClearAfter: number | null = null;
  private writing = false;
  private writeDone: Promise<void> = Promise.resolve();
  private closing = false;
  private readonly stop = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  constructor(file: string) {
    const membershipVersion = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT);
    this.worker = new Worker(new URL('./fleet-worker.mjs', import.meta.url), { workerData: {
      file, membershipVersion, stopBuffer: this.stop.buffer, deferCleanup: process.env.SFN_FLEET_DEFER_CLEANUP === '1',
    } });
    this.writer = new FleetWorker(this.worker, error => {
      this.error = error.message;
      this.databaseHealth = null;
    }, health => { this.databaseHealth = health; });
    this.ready = this.writer.ready;
    this.readerReady = this.ready.then(() => {
      this.initialized = true;
      if (this.closing) throw new Error('Fleet service is closing');
      return new FleetWorker(new Worker(new URL('./fleet-reader.mjs', import.meta.url), { workerData: {
        file, membershipVersion,
      } }), error => { if (!this.closing) this.readError = error.message; });
    });
    void this.readerReady.then(reader => reader.ready).catch(error => {
      if (!this.closing && !this.error) this.readError = String(error);
    });
  }
  call<T>(action: string, ...args: unknown[]): Promise<T> {
    // Keep the internal benchmark and callers on the same bounded read path.
    if (action === 'list') return this.list(args[0] as Record<string, string>, args[1] as number) as Promise<T>;
    if (action === 'detail') return this.detail(args[0] as string, args[1] as number) as Promise<T>;
    // A request arriving after a write is submitted must not join an older read.
    this.writeSequence++;
    return this.writer.call<T>(action, ...args);
  }
  list(query: Record<string, string>, now: number, signal?: AbortSignal) {
    const filters = Object.fromEntries(Object.entries(query).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    return this.read<FleetPage>('list', filters, now, signal);
  }
  detail(id: string, now: number, signal?: AbortSignal) {
    return this.read<FleetDetail | undefined>('detail', id, now, signal);
  }
  private read<T extends ReadValue>(action: FleetRead['action'], input: FleetRead['args'][0], now: number, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closing || this.error || this.readError) return Promise.reject(new Error('Fleet database unavailable'));
    const key = JSON.stringify([this.writeSequence, action, input, now]);
    let entry = this.reads.get(key);
    if (!entry) {
      if (this.reads.size >= 1 + waitingReadLimit) return Promise.reject(new FleetReadBusy());
      entry = { key, action, args: [input, now], subscribers: new Set() };
      this.reads.set(key, entry);
    }
    const read = entry;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        read.subscribers.delete(subscriber);
        if (read !== this.activeRead && !read.subscribers.size) this.reads.delete(key);
        subscriber.reject(signal?.reason);
      };
      const subscriber: ReadSubscriber = {
        resolve: value => { signal?.removeEventListener('abort', onAbort); resolve(value as T); },
        reject: error => { signal?.removeEventListener('abort', onAbort); reject(error); },
      };
      read.subscribers.add(subscriber);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.startNextRead();
    });
  }
  private startNextRead() {
    if (this.activeRead || this.closing) return;
    const read = this.reads.values().next().value;
    if (!read) return;
    this.activeRead = read;
    const finish = (notify: (subscriber: ReadSubscriber) => void) => {
      this.reads.delete(read.key);
      this.activeRead = undefined;
      for (const subscriber of read.subscribers) notify(subscriber);
      read.subscribers.clear();
      this.startNextRead();
    };
    void this.runRead(read).then(
      value => finish(subscriber => subscriber.resolve(value)),
      error => finish(subscriber => subscriber.reject(error)),
    );
  }
  private async runRead(read: FleetRead): Promise<ReadValue> {
    for (let attempt = 0; attempt < readSnapshotAttempts; attempt++) {
      if (!read.subscribers.size) return;
      // Take the writer's current map on demand. The writer never waits for the reader.
      const snapshot = await this.writer.call<{ current: Map<string, string>; version: bigint }>('current');
      const reader = await this.readerReady;
      if (!read.subscribers.size) return;
      const result = await reader.call<{ value?: ReadValue; retry?: true }>(
        read.action, read.args, snapshot.current, snapshot.version,
      );
      if (!result.retry) return result.value;
    }
    throw new FleetReadBusy();
  }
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
    for (const read of this.reads.values()) {
      for (const subscriber of read.subscribers) subscriber.reject(new Error('Fleet service is closing'));
      read.subscribers.clear();
    }
    this.reads.clear();
    const readerClose = this.readerReady.then(reader => reader.close()).catch(() => {});
    try { await this.writeDone; await this.writer.close(); }
    finally { await readerClose; }
  }
}
