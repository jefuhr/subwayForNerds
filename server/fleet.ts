import { Worker } from 'node:worker_threads';
import { setTimeout } from 'node:timers/promises';
import { setTimeout as schedule, clearTimeout as cancelTimer } from 'node:timers';
import type { FleetDetail, FleetPage, FleetSnapshot } from '../shared/fleet';
import type { Train } from '../shared/types';
import type { FleetDatabaseHealth, FleetReadWalStatus } from './fleet-store.mjs';
import { currentConsist } from '../shared/consist';
import { locationFor } from './transit';
import { FleetReaderProcess, FleetReaderRecycle } from './fleet-reader-process';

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
const readerHandshakeMs = 3000;
const defaultReadDeadlineMs = 3000;
const minReadDeadlineMs = 1000;
const maxReadDeadlineMs = 30000;
const readerRestartLimit = 3;
const readerRetryCooldownMs = 30000;
const checkpointRetryMs = 250;
const checkpointMaxRetryMs = 8000;
const walReasons = {
  'wal-pressure': 'WAL frames need checkpointing',
  'wal-size-unavailable': 'WAL size is unavailable',
  'checkpoint-low-space': 'WAL checkpoint deferred for disk reserve',
  'checkpoint-busy': 'WAL checkpoint blocked by another connection',
  'checkpoint-failed': 'WAL checkpoint failed',
};
type FleetReadOptions = {
  clock?: () => number;
  readDeadlineMs?: number;
  readSubscriberLimit?: number;
  walReadLimitBytes?: number;
};
export class FleetReadBusy extends Error {
  constructor(reason?: string) { super(reason ? `Fleet reads are busy: ${reason}` : 'Fleet reads are busy; please retry shortly'); }
}
class FleetReadDeadline extends FleetReadBusy {}

function configuredReadDeadlineMs() {
  const value = process.env.SFN_FLEET_READ_DEADLINE_MS ?? '';
  if (!value || /[^0-9]/.test(value)) return defaultReadDeadlineMs;
  const ms = Number(value);
  return ms >= minReadDeadlineMs && ms <= maxReadDeadlineMs ? ms : defaultReadDeadlineMs;
}

type ReadValue = FleetPage | FleetDetail | undefined;
type ReadSubscriber = { resolve: (value: ReadValue) => void; reject: (error: unknown) => void };
type FleetRead = {
  key: string;
  action: 'list' | 'detail';
  input: Record<string, string> | string;
  asOf?: number;
  reader?: FleetReaderProcess;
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
  private reader?: FleetReaderProcess;
  private readerConnected = false;
  private readerRestart?: NodeJS.Timeout;
  private readerFailures = 0;
  private retryReaderAfter = 0;
  private walPressure = false;
  private walReason: keyof typeof walReasons = 'wal-pressure';
  private checkpointDelay = checkpointRetryMs;
  private checkpointTimer?: NodeJS.Timeout;
  private checkpointRunning = false;
  private readSubscribers = 0;
  private readonly limits: Required<Omit<FleetReadOptions, 'clock'>>;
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
  constructor(private readonly file: string, private readonly options: FleetReadOptions = {}) {
    this.limits = {
      readDeadlineMs: options.readDeadlineMs ?? configuredReadDeadlineMs(),
      readSubscriberLimit: options.readSubscriberLimit ?? 32,
      walReadLimitBytes: options.walReadLimitBytes ?? 16 * 1024 ** 2,
    };
    this.worker = new Worker(new URL('./fleet-worker.mjs', import.meta.url), { workerData: {
      file, stopBuffer: this.stop.buffer, deferCleanup: process.env.SFN_FLEET_DEFER_CLEANUP === '1',
      walReadLimitBytes: this.limits.walReadLimitBytes,
    } });
    this.writer = new FleetWorker(this.worker, error => {
      this.error = error.message;
      this.databaseHealth = null;
      this.reader?.stop(error);
      this.rejectWaiting(error);
    }, health => this.updateDatabaseHealth(health));
    this.ready = this.writer.ready;
    void this.ready.then(() => {
      this.initialized = true;
      this.openReader();
    }).catch(() => {});
  }
  get readAvailable() {
    return !!this.reader?.usable && this.readerConnected && !this.walPressure && !this.error && !this.closing;
  }
  get walReadError() { return this.walPressure ? walReasons[this.walReason] : ''; }
  private openReader() {
    if (this.closing || this.error) return;
    let reader;
    try { reader = new FleetReaderProcess(this.file); }
    catch (error) { this.restartReader(error as Error); return; }
    this.reader = reader;
    const handshake = schedule(() => reader.stop(new Error('Fleet reader handshake timed out')), readerHandshakeMs);
    void reader.ready.then(() => {
      cancelTimer(handshake);
      if (this.closing || !reader.usable) return;
      this.readerConnected = true;
      this.readError = '';
      this.startNextRead();
    }, error => reader.stop(error));
    void reader.stopped.then(error => {
      cancelTimer(handshake);
      this.reader = undefined;
      this.readerConnected = false;
      this.restartReader(error);
    });
  }
  private restartReader(error: Error) {
    if (this.closing || this.error) return;
    let delay = 250;
    if (error.name !== 'AbortError' && !(error instanceof FleetReaderRecycle) && !(error instanceof FleetReadDeadline)) {
      this.readError = error.message;
      this.rejectWaiting(error);
      // After three failed restarts the next request after cooldown may retry.
      if (this.readerFailures >= readerRestartLimit) {
        this.retryReaderAfter = performance.now() + readerRetryCooldownMs;
        return;
      }
      delay *= 2 ** this.readerFailures++;
    }
    this.readerRestart = schedule(() => {
      this.readerRestart = undefined;
      this.openReader();
    }, delay);
  }
  private updateDatabaseHealth(health: FleetDatabaseHealth) {
    this.databaseHealth = health;
    const status = health.readWalStatus;
    const wasPaused = this.walPressure;
    if (status !== 'below-limit' && status !== 'reusable') {
      this.walPressure = true;
      if (!wasPaused || status === 'wal-size-unavailable' || status === 'checkpoint-failed') this.walReason = status ?? 'wal-pressure';
      this.rejectWaiting(new FleetReadBusy(this.walReadError));
      this.queueCheckpoint();
    } else {
      this.walPressure = false;
      this.checkpointDelay = checkpointRetryMs;
      cancelTimer(this.checkpointTimer);
      this.checkpointTimer = undefined;
      this.startNextRead();
    }
  }
  private queueCheckpoint() {
    if (!this.walPressure || this.activeRead || this.checkpointTimer || this.checkpointRunning || this.closing || this.error) return;
    this.checkpointTimer = schedule(() => {
      this.checkpointTimer = undefined;
      if (!this.walPressure || this.closing || this.error) return;
      this.checkpointRunning = true;
      void this.writer.call<FleetReadWalStatus>('checkpointForReads').catch(() => 'checkpoint-failed' as const).then(status => {
        if (this.walPressure) {
          if (status !== 'below-limit' && status !== 'reusable') this.walReason = status;
          this.checkpointDelay = Math.min(checkpointMaxRetryMs, this.checkpointDelay * 2);
        }
      }).finally(() => {
        this.checkpointRunning = false;
        this.queueCheckpoint();
      });
    }, this.checkpointDelay);
  }
  private rejectWaiting(error: Error) {
    for (const read of this.reads.values()) {
      if (read === this.activeRead) continue;
      this.reads.delete(read.key);
      for (const subscriber of read.subscribers) subscriber.reject(error);
      read.subscribers.clear();
    }
  }
  call<T>(action: string, ...args: unknown[]): Promise<T> {
    // Keep the internal benchmark and callers on the same bounded read path.
    if (action === 'list') return this.list(args[0] as Record<string, string>, args[1] as number) as Promise<T>;
    if (action === 'detail') return this.detail(args[0] as string, args[1] as number) as Promise<T>;
    // A request arriving after a write is submitted must not join an older read.
    this.writeSequence++;
    return this.writer.call<T>(action, ...args);
  }
  list(query: Record<string, string>, asOf?: number, signal?: AbortSignal) {
    const filters = Object.fromEntries(Object.entries(query).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    return this.read<FleetPage>('list', filters, asOf, signal);
  }
  detail(id: string, asOf?: number, signal?: AbortSignal) {
    return this.read<FleetDetail | undefined>('detail', id, asOf, signal);
  }
  private read<T extends ReadValue>(action: FleetRead['action'], input: FleetRead['input'], asOf?: number, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closing || this.error) return Promise.reject(new Error('Fleet database unavailable'));
    if (this.walPressure) return Promise.reject(new FleetReadBusy(this.walReadError));
    if (this.readSubscribers >= this.limits.readSubscriberLimit) return Promise.reject(new FleetReadBusy());
    if (this.readError) {
      if (this.retryReaderAfter && performance.now() >= this.retryReaderAfter) {
        this.retryReaderAfter = 0;
        this.readerFailures = 0;
        this.openReader();
      }
      return Promise.reject(new FleetReadBusy());
    }
    // Live subscribers must arrive in the same second. The child still samples
    // the snapshot clock when it pins the database, including on retries.
    const liveSecond = asOf === undefined ? (this.options.clock?.() ?? Math.floor(Date.now() / 1000)) : null;
    const key = JSON.stringify([this.writeSequence, action, input, asOf, liveSecond]);
    let entry = this.reads.get(key);
    if (!entry) {
      const activeCount = this.activeRead && this.reads.get(this.activeRead.key) === this.activeRead ? 1 : 0;
      if (this.reads.size - activeCount >= waitingReadLimit) return Promise.reject(new FleetReadBusy());
      entry = { key, action, input, asOf, subscribers: new Set() };
      this.reads.set(key, entry);
    }
    const read = entry;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        subscriber.reject(signal?.reason);
        if (!read.subscribers.size) {
          this.reads.delete(key);
          read.reader?.stop(new DOMException('Fleet read abandoned', 'AbortError'));
        }
      };
      const release = () => {
        signal?.removeEventListener('abort', onAbort);
        if (read.subscribers.delete(subscriber)) this.readSubscribers--;
      };
      const subscriber: ReadSubscriber = {
        resolve: value => { release(); resolve(value as T); },
        reject: error => { release(); reject(error); },
      };
      read.subscribers.add(subscriber);
      this.readSubscribers++;
      signal?.addEventListener('abort', onAbort, { once: true });
      this.startNextRead();
    });
  }
  private startNextRead() {
    const reader = this.reader;
    if (!reader || this.activeRead || !this.readAvailable) return;
    const read = this.reads.values().next().value;
    if (!read) return;
    this.activeRead = read;
    const finish = (notify: (subscriber: ReadSubscriber) => void) => {
      if (this.reads.get(read.key) === read) this.reads.delete(read.key);
      this.activeRead = undefined;
      for (const subscriber of read.subscribers) notify(subscriber);
      this.queueCheckpoint();
      this.startNextRead();
    };
    void this.runRead(read, reader).then(
      value => { this.readerFailures = 0; finish(subscriber => subscriber.resolve(value)); },
      error => finish(subscriber => subscriber.reject(error)),
    );
  }
  private async runRead(read: FleetRead, reader: FleetReaderProcess): Promise<ReadValue> {
    let onExit!: () => void;
    const exited = new Promise<never>((_resolve, reject) => {
      onExit = () => reject(reader.signal.reason);
      reader.signal.addEventListener('abort', onExit, { once: true });
    });
    try { return await Promise.race([exited, this.readSnapshot(read, reader)]); }
    finally {
      reader.signal.removeEventListener('abort', onExit);
    }
  }
  private async readSnapshot(read: FleetRead, reader: FleetReaderProcess): Promise<ReadValue> {
    for (let attempt = 0; attempt < readSnapshotAttempts; attempt++) {
      if (!read.subscribers.size) return;
      const snapshot = await this.writer.call<{ current: Map<string, string>; version: bigint }>('current');
      if (!read.subscribers.size) return;
      if (this.walPressure) throw new FleetReadBusy(this.walReadError);
      const timeout = schedule(() => reader.stop(read.subscribers.size
        ? new FleetReadDeadline() : new DOMException('Fleet read abandoned', 'AbortError')), this.limits.readDeadlineMs);
      try {
        const pinnedAt = await reader.call<number>('pin');
        read.reader = reader;
        if (!read.subscribers.size) { await reader.call('release'); return; }
        const now = read.asOf ?? this.options.clock?.() ?? pinnedAt;
        // Both writer RPCs run between commits and their map updates. The same
        // generation on either side of pinning proves the SQL and map agree.
        const version = await this.writer.call<bigint>('membershipVersion');
        if (version === snapshot.version && read.subscribers.size) {
          return await reader.call<ReadValue>(read.action, read.input, now, snapshot.current);
        }
        await reader.call('release');
      } catch (error) {
        if (read.reader && reader.usable) {
          // A failed writer RPC can leave the SQL transaction pinned.
          reader.stop(error as Error);
          await reader.stopped;
        }
        throw error;
      } finally {
        read.reader = undefined;
        cancelTimer(timeout);
      }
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
    cancelTimer(this.readerRestart);
    cancelTimer(this.checkpointTimer);
    const error = new Error('Fleet service is closing');
    this.rejectWaiting(error);
    const reader = this.reader;
    reader?.stop(error);
    try {
      await reader?.stopped;
      await this.writeDone;
      await this.writer.close();
    } finally { await this.worker.terminate(); }
  }
}
