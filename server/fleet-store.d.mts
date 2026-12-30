import type { DatabaseSync } from 'node:sqlite';
import type { FleetCar, FleetDetail, FleetPage, FleetSnapshot } from '../shared/fleet';
export type FleetReadWalStatus = 'below-limit' | 'reusable' | 'wal-pressure' | 'wal-size-unavailable' | 'checkpoint-low-space' | 'checkpoint-busy' | 'checkpoint-failed';
export interface FleetDatabaseHealth {
  walSizeBytes: number | null;
  readWalStatus?: FleetReadWalStatus;
  lastCheckpoint: { busy: number; logFrames: number; checkpointedFrames: number; ranAt: string } | null;
  sampledAt: string;
  cleanup: {
    state: 'running' | 'completed' | 'deferred' | 'failed';
    reason: 'shutdown' | 'operator-disabled' | 'low-space' | 'checkpoint-low-space' | 'checkpoint-backlog' | 'wal-pinned' | null;
    error: string | null;
    deletedEvents: number;
    oldestExpiredAt: number | null;
    trimFinished: boolean | null;
    walTruncated: boolean | null;
  } | null;
}
export function readFleetCars(db: DatabaseSync, now: number, current?: Map<string, string>): FleetCar[];
export class FleetReader {
  constructor(file: string);
  pin(): number;
  read(action: 'list', input: Record<string, string>, now: number, current: Map<string, string>): FleetPage;
  read(action: 'detail', input: string, now: number, current: Map<string, string>): FleetDetail | undefined;
  close(): void;
}
export class FleetStore {
  constructor(file: string);
  db: DatabaseSync;
  importRoster(rows: unknown, date: string, minimum?: number): number;
  importSupplement(supplement: { cars: FleetCar[]; sources: unknown[]; yardRules?: unknown[] }): void;
  observe(snapshots: FleetSnapshot[], now: number): void;
  clearCurrent(): void;
  list(query: Record<string, string>, now: number): FleetPage;
  detail(id: string, now: number): FleetDetail | undefined;
  all(now: number): FleetCar[];
  cleanup(now: number): Promise<void>;
  freeDiskBytes(): number;
  checkpointForReads(limit: number): FleetReadWalStatus;
  health(): FleetDatabaseHealth;
  backup(destination: string): void;
  close(): void;
}
