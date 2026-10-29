import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

export interface ProcessRequest {
  executable: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
}
export interface ProcessOutput { stdout: string; stderr: string }
export type ProcessRunner = (request: ProcessRequest) => Promise<ProcessOutput>;

export class LocalProcessError extends Error {
  constructor(readonly reason: 'deadline' | 'cancelled' | 'output' | 'unavailable' | 'failed') {
    super({ deadline: 'Extraction deadline exceeded', cancelled: 'Extraction cancelled', output: 'Extraction process output limit exceeded', unavailable: 'Configured extraction tool unavailable', failed: 'Extraction process failed' }[reason]);
    this.name = 'LocalProcessError';
  }
}

/** No shell, ambient executable lookup, inherited credentials, or unbounded pipes. */
export const runLocalProcess: ProcessRunner = request => new Promise((resolve, reject) => {
  if (!isAbsolute(request.executable) || !isAbsolute(request.cwd) || !Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 45000 || !Number.isInteger(request.maxOutputBytes) || request.maxOutputBytes < 1 || request.maxOutputBytes > 2097152) {
    reject(new LocalProcessError('unavailable')); return;
  }
  if (request.signal.aborted) { reject(new LocalProcessError('cancelled')); return; }
  const child = spawn(request.executable, [...request.args], {
    cwd: request.cwd, shell: false, detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { LANG: 'C', LC_ALL: 'C', OMP_THREAD_LIMIT: '2', TMPDIR: request.cwd },
  });
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  let size = 0;
  let failure: LocalProcessError | undefined;
  let settled = false;
  const stop = (reason: LocalProcessError['reason']) => {
    failure ??= new LocalProcessError(reason);
    if (child.pid && process.platform !== 'win32') {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    } else child.kill('SIGKILL');
  };
  const onAbort = () => stop('cancelled');
  const timer = setTimeout(() => stop('deadline'), request.timeoutMs);
  request.signal.addEventListener('abort', onAbort, { once: true });
  // An abort can occur between the initial check and listener registration.
  if (request.signal.aborted) onAbort();
  const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
    size += chunk.length;
    if (size > request.maxOutputBytes) { stop('output'); return; }
    if (!failure) chunks.push(chunk);
  };
  child.stdout.on('data', collect(stdout));
  child.stderr.on('data', collect(stderr));
  const finish = (error?: LocalProcessError) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    request.signal.removeEventListener('abort', onAbort);
    if (error) reject(error);
    else resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
  };
  child.once('error', () => finish(failure ?? new LocalProcessError('unavailable')));
  child.once('close', (code, signal) => finish(failure ?? (code === 0 && !signal ? undefined : new LocalProcessError('failed'))));
});
