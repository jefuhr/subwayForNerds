export const walRetainedBytes: number;
export const walReaderBudgetBytes: number;
export const fleetReaderTimeoutMs: number;
export function fleetWalBytes(file: string): number;
export function acquireFleetReader(file: string): () => void;
export function fleetReaderGuard(file: string, options?: { maximumWalBytes?: number; readerTimeoutMs?: number }): () => void;
export function fleetWalHealth(file: string): { bytes: number; retainedLimitBytes: number; readerBudgetBytes: number; status: 'critical' | 'elevated' | 'ok' };
export function watchFleetReader(file: string, options: { maximumWalBytes?: number; readerTimeoutMs?: number }, abort: (error: Error) => void): () => void;
