import { fork } from 'node:child_process';

export class FleetReaderProcess {
  readonly ready: Promise<unknown>;
  readonly stopped: Promise<Error>;
  readonly signal: AbortSignal;
  private serial = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly exited = new AbortController();
  private readonly child;
  private stopping?: Error;

  constructor(file: string) {
    this.child = fork(new URL('./fleet-reader.mjs', import.meta.url), [file], {
      execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    this.signal = this.exited.signal;
    this.ready = new Promise((resolve, reject) => this.pending.set(0, { resolve, reject }));
    this.child.on('message', ({ id, value, error }: { id: number; value?: unknown; error?: string }) => {
      if (this.stopping) return;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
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
      this.pending.set(id, { resolve: value => resolve(value as T), reject });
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
