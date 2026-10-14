import type { AnywhereService } from '../application/service.js';

export type WorkerService = Pick<AnywhereService, 'recover' | 'tick' | 'indexPending'>;
export interface WorkerOptions { intervalMs?: number; onError?: (error: unknown) => void; }
export interface WorkerSupervisor { done: Promise<void>; stop(): Promise<void>; }
/** One owned loop: a failed tick never creates an overlapping or orphaned execution. */
export function startWorkerSupervisor(service: WorkerService, options: WorkerOptions = {}): WorkerSupervisor {
  const intervalMs = options.intervalMs ?? 1000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new Error('Worker interval must be a positive integer');
  let stopped = false, wake: (() => void) | undefined;
  const onError = options.onError ?? (() => { console.error('Anywhere worker operation failed'); });
  const done = (async () => {
    try { await service.recover(); } catch (error) { onError(error); return; }
    while (!stopped) {
      try { let worked: boolean; do { worked = await service.tick(); } while (worked && !stopped); } catch (error) { onError(error); }
      if (stopped) break;
      try { await service.indexPending(); } catch (error) { onError(error); }
      if (stopped) break;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { wake = undefined; resolve(); }, intervalMs);
        wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
      });
    }
  })();
  return { done, async stop() { stopped = true; wake?.(); await done; } };
}
