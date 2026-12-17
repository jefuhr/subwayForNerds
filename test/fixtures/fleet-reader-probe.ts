import { createRequire, syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { fork, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

type ProbeStep = { step: string; threadId: number; reader: number; errcode?: number };

export async function until(condition: () => boolean, message: string) {
  const deadline = performance.now() + 6000;
  while (!condition() && performance.now() < deadline) await delay(10);
  assert.ok(condition(), message);
}

export function readerProbe(
  dir: string,
  mode: 'slow' | 'hold' | 'pin' | 'serial' | 'opening' | 'failed-open' | 'native' | 'memory' | 'slow-list',
  { holdWriterCommits = false } = {},
) {
  const journal = join(dir, 'probe.jsonl');
  const releaseFile = join(dir, 'probe-release');
  const writerReleaseFile = join(dir, 'probe-writer-release');
  const require = createRequire(import.meta.url);
  const threads = require('node:worker_threads');
  const processes = require('node:child_process');
  const OriginalWorker = Worker;
  const originalFork = fork;
  const readers: (Worker | ChildProcess)[] = [];
  const preload = '--import=' + new URL('./fleet-reader-probe.mjs', import.meta.url).href;
  const steps = (): ProbeStep[] => existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const config = () => ({ journal, releaseFile, mode, reader: readers.length + 1 });
  threads.Worker = class extends OriginalWorker {
    constructor(file: URL, options: ConstructorParameters<typeof Worker>[1]) {
      const isReader = String(file).endsWith('/fleet-reader.mjs');
      const holdWriter = holdWriterCommits && String(file).endsWith('/fleet-worker.mjs');
      super(file, isReader || holdWriter ? {
        ...options,
        execArgv: [preload],
        workerData: { ...options?.workerData, fleetProbe: { ...config(), writerReleaseFile: holdWriter ? writerReleaseFile : undefined } },
      } : options);
      if (isReader) readers.push(this);
    }
  };
  processes.fork = (file: string | URL, args: string[], options: Parameters<typeof fork>[2]) => {
    if (!String(file).endsWith('/fleet-reader.mjs')) return originalFork(file, args, options);
    const child = originalFork(file, args, { ...options, execArgv: [...(options?.execArgv ?? []), preload], env: { ...options?.env, SFN_TEST_READER_PROBE: JSON.stringify(config()) } });
    readers.push(child);
    return child;
  };
  syncBuiltinESMExports();
  let released = 0;
  return {
    get steps() { return steps(); },
    async waitFor(step: string, count = 1) {
      await until(() => steps().filter(entry => entry.step === step).length >= count, `expected probe step ${step} #${count}`);
      return steps().filter(entry => entry.step === step)[count - 1];
    },
    release(value = ++released) { writeFileSync(releaseFile, String(value)); },
    allowCommits(count: number) { writeFileSync(writerReleaseFile, String(count)); },
    isStopped(index: number) {
      const reader = readers[index];
      return reader instanceof Worker ? reader.threadId === -1 : !!reader && (reader.exitCode !== null || reader.signalCode !== null);
    },
    async stopReader(index: number) {
      const reader = readers[index];
      if (reader instanceof Worker) { await reader.terminate(); return; }
      const exit = once(reader, 'close');
      reader.kill('SIGKILL');
      await exit;
    },
    close() { threads.Worker = OriginalWorker; processes.fork = originalFork; syncBuiltinESMExports(); },
  };
}
