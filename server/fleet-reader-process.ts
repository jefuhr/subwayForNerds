import { fork } from 'node:child_process';

const idleRssLimit = 64 * 1024 ** 2;
export const fleetReaderExecArgv = ['--jitless', '--optimize-for-size', '--max-old-space-size=12', '--max-semi-space-size=1', '--expose-gc'];

type Reply = { id: number; value?: unknown; error?: string; idleRss?: number };
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; waitForIdle?: boolean; result?: Reply };

export class FleetReaderRecycle extends Error {}

export class FleetReaderProcess {
  readonly ready: Promise<unknown>;
  readonly stopped: Promise<Error>;
  readonly signal: AbortSignal;
  private serial = 0;
  private pending = new Map<number, Pending>();
  private readonly exited = new AbortController();
  private readonly child;
  private stopping?: Error;

  constructor(file: string) {
    this.child = fork(new URL('./fleet-reader.mjs', import.meta.url), [file], {
      execArgv: fleetReaderExecArgv, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    this.signal = this.exited.signal;
    this.ready = new Promise((resolve, reject) => this.pending.set(0, { resolve, reject }));
    this.child.on('message', (reply: Reply) => {
      if (this.stopping) return;
      const { id, idleRss } = reply;
      const pending = this.pending.get(id);
      if (!pending) return;
      if (pending.waitForIdle && idleRss === undefined) { pending.result = reply; return; }
      this.pending.delete(id);
      if (idleRss !== undefined && idleRss > idleRssLimit) {
        const message = 'Fleet reader exceeded its 64 MiB idle RSS budget';
        if (id === 0) {
          const error = new Error(message);
          this.stop(error);
          pending.reject(error);
          return;
        }
        this.stop(new FleetReaderRecycle(message));
      }
      const { error, value } = pending.result ?? reply;
      if (error) pending.reject(new Error(error));
      else pending.resolve(value);
    });
    this.child.on('error', error => this.stop(error));
    this.stopped = new Promise(resolve => {
      this.child.once('close', () => {
        const error = this.stopping ?? new Error('Fleet reader process exited');
        this.exited.abort(error);
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
        resolve(error);
      });
    });
  }

  get usable() { return !this.stopping && !this.signal.aborted; }

  call<T>(action: string, ...args: unknown[]): Promise<T> {
    if (!this.usable) return Promise.reject(this.stopping ?? this.signal.reason);
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as T), reject, waitForIdle: action === 'list' || action === 'detail' });
      try { this.child.send({ id, action, args }, error => { if (error) this.stop(error); }); }
      catch (error) { this.stop(error as Error); }
    });
  }

  stop(reason: Error) {
    if (this.stopping || this.signal.aborted) return;
    this.stopping = reason;
    // A separate process can be killed while SQLite is executing native code.
    this.child.kill('SIGKILL');
  }
}
