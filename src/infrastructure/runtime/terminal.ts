import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { z } from 'zod';
import { isAbsolute } from 'node:path';
import { ConnectorConfigSchema, type ConnectorConfig } from '../../contracts/connector.js';
import { TerminalCommandSchema, TerminalFrameSchema, TerminalTaskSchema, TERMINAL_LIMITS, terminalFrameBytes, type TerminalCommand, type TerminalFrame, type TerminalTask } from '../../contracts/terminal.js';

const maxLineBytes = 4 * Math.ceil(TERMINAL_LIMITS.maxFrameBytes / 3) + 1024;
const NativeFrameSchema = TerminalFrameSchema.extend({ type: z.literal('terminal.frame'), seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).strict();
const NativeClosedSchema = z.object({ type: z.literal('terminal.closed'), reason: z.string().max(4096) }).strict();

/** The native protocol acknowledges neither key application nor agent completion. */
export interface NativeTerminalSession {
  readonly ready: Promise<void>;
  readonly finished: Promise<void>;
  readonly closed: boolean;
  readonly error: string | undefined;
  takeFrames(): TerminalFrame[];
  write(command: TerminalCommand): Promise<void>;
  stop(): Promise<void>;
}

/** Owns only the disposable CLI wrapper, never the native agent or its process group. */
export class HerdrTerminalRuntime {
  private readonly config: ConnectorConfig;
  constructor(config: ConnectorConfig) {
    this.config = ConnectorConfigSchema.parse(config);
    const socket = this.config.env?.HERDR_SOCKET_PATH;
    if (!socket || !isAbsolute(socket) || socket.includes('\0')) throw new Error('Terminal requires an explicit absolute HERDR_SOCKET_PATH in connector env');
  }

  async open(input: TerminalTask, signal?: AbortSignal): Promise<NativeTerminalSession> {
    const task = TerminalTaskSchema.parse(input);
    if (task.session.sourceId !== this.config.sourceId) throw new Error('Terminal task source identity does not match this connector');
    const target = this.config.targets.find(target => target.id === task.nativeTargetId);
    if (!target) throw new Error('Terminal target is not registered to this source');
    if (signal?.aborted) throw new Error('Terminal connector stopped before opening');
    const { cols, rows } = task.session;
    const env: NodeJS.ProcessEnv = { HOME: process.env.HOME, PATH: process.env.PATH, LANG: process.env.LANG, ...this.config.env };
    const child = spawn(this.config.binary, ['terminal', 'session', task.session.mode, target.agentId, '--cols', String(cols), '--rows', String(rows)], {
      cwd: target.cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return new TerminalStream(child, task, this.config.timeoutMs ?? 10_000, signal);
  }
}

class TerminalStream implements NativeTerminalSession {
  readonly ready: Promise<void>;
  readonly finished: Promise<void>;
  error: string | undefined;
  closed = false;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private resolveFinished!: () => void;
  private pending = Buffer.alloc(0);
  private frames: TerminalFrame[] = [];
  private queuedBytes = 0;
  private decodedBytes = 0;
  private cursor: number;
  private lastFrame: number | undefined;
  private afterCommand = 0;
  private writing = false;
  private stopping = false;
  private reaped = false;
  private startupTimer: NodeJS.Timeout;
  private killTimer?: NodeJS.Timeout;
  private stderrBytes = 0;
  private readonly abort: () => void;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly task: TerminalTask, private readonly timeoutMs: number, private readonly signal?: AbortSignal) {
    this.cursor = task.after;
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    // A stream can fail between open() and its caller attaching to readiness.
    void this.ready.catch(() => undefined);
    this.finished = new Promise(resolve => { this.resolveFinished = resolve; });
    this.startupTimer = setTimeout(() => this.fail('Terminal first full frame timeout; native outcome unknown'), timeoutMs);
    this.abort = () => { void this.stop(); };
    signal?.addEventListener('abort', this.abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => this.collect(chunk));
    child.stderr.on('data', (chunk: Buffer) => { this.stderrBytes += chunk.length; if (this.stderrBytes > TERMINAL_LIMITS.maxFrameBytes) this.fail('Terminal stderr exceeded the output bound; native outcome unknown'); });
    child.stdin.on('error', () => this.fail('Terminal stdin disconnected; native input outcome unknown'));
    child.once('error', () => this.fail('Terminal wrapper could not start; native outcome unknown'));
    child.once('close', () => {
      this.reaped = true; this.closed = true;
      clearTimeout(this.startupTimer); clearTimeout(this.killTimer);
      signal?.removeEventListener('abort', this.abort);
      if (!this.stopping && !this.error) this.error = this.pending.length ? 'Terminal stream ended with a partial JSON frame; native outcome unknown' : 'Terminal stream disconnected; native input outcome unknown';
      if (this.lastFrame === undefined) this.rejectReady(new Error(this.error ?? 'Terminal closed before its first full frame'));
      this.resolveFinished();
    });
    if (signal?.aborted) this.abort();
  }

  private fail(message: string): void {
    if (this.error || this.reaped || this.stopping) return;
    this.error = message;
    this.rejectReady(new Error(message));
    this.closed = true;
    clearTimeout(this.startupTimer);
    // Killing this CLI closes its local socket and relinquishes writer ownership.
    this.child.kill('SIGKILL');
  }

  private collect(chunk: Buffer): void {
    if (this.closed || this.stopping) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (this.pending.length + end - start > maxLineBytes) { this.fail('Terminal JSON frame exceeds the byte bound; native outcome unknown'); return; }
      this.pending = Buffer.concat([this.pending, chunk.subarray(start, end)]);
      if (newline < 0) return;
      const line = this.pending; this.pending = Buffer.alloc(0); start = newline + 1;
      let value: unknown;
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); }
      catch { this.fail('Terminal returned invalid JSON frame bytes; native outcome unknown'); return; }
      const shutdown = NativeClosedSchema.safeParse(value);
      if (shutdown.success) { this.fail('Terminal native stream closed; input outcome unknown'); return; }
      const parsed = NativeFrameSchema.safeParse(value);
      if (!parsed.success) { this.fail('Terminal returned an invalid ANSI frame; native outcome unknown'); return; }
      const { type: _type, ...frame } = parsed.data;
      if (Buffer.from(frame.bytes, 'base64').toString('base64') !== frame.bytes) { this.fail('Terminal frame contains noncanonical base64; native outcome unknown'); return; }
      if ((this.lastFrame === undefined && !frame.full) || (this.lastFrame !== undefined && frame.seq !== this.lastFrame + 1) || this.cursor === Number.MAX_SAFE_INTEGER) {
        this.fail('Terminal frame sequence gap or missing first full frame; native outcome unknown'); return;
      }
      // Native sequence numbers belong to Herdr; the broker owns a separate session cursor.
      const mapped = { ...frame, seq: this.cursor + 1 };
      const size = Buffer.byteLength(JSON.stringify(mapped)) + 1;
      const decoded = terminalFrameBytes(frame.bytes);
      if (this.queuedBytes + size > TERMINAL_LIMITS.maxExchangeBodyBytes - 1024 || this.decodedBytes + decoded > TERMINAL_LIMITS.maxFrameBytes || this.frames.length >= TERMINAL_LIMITS.maxFrames) { this.fail('Terminal frame backlog exceeds the output bound; native outcome unknown'); return; }
      this.frames.push(mapped); this.queuedBytes += size; this.decodedBytes += decoded; this.lastFrame = frame.seq; this.cursor = mapped.seq;
      clearTimeout(this.startupTimer); this.resolveReady();
    }
  }

  takeFrames(): TerminalFrame[] {
    const frames = this.frames; this.frames = []; this.queuedBytes = 0; this.decodedBytes = 0; return frames;
  }

  async write(input: TerminalCommand): Promise<void> {
    const command = TerminalCommandSchema.parse(input);
    if (this.task.session.mode !== 'control') throw new Error('Observation cannot write native terminal input');
    if (this.closed || this.stopping || this.lastFrame === undefined) throw new Error('Terminal stream is unavailable; input outcome unknown');
    if (this.writing || command.seq !== this.afterCommand + 1) throw new Error('Terminal command sequence gap or replay; input was not written');
    this.writing = true;
    const message = command.type === 'input' ? { type: 'terminal.input', text: command.text } : { type: 'terminal.resize', cols: command.cols, rows: command.rows };
    try {
      await this.writeLine(message);
      this.afterCommand = command.seq;
    } catch {
      this.fail('Terminal stdin write failed; native input outcome unknown');
      throw new Error('Terminal stdin write failed; native input outcome unknown');
    } finally { this.writing = false; }
  }

  private writeLine(message: object): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('Terminal stdin write timeout')); }, this.timeoutMs);
      const onClose = () => { cleanup(); reject(new Error('Terminal stdin closed')); };
      const cleanup = () => { clearTimeout(timer); this.child.removeListener('close', onClose); };
      this.child.once('close', onClose);
      this.child.stdin.write(JSON.stringify(message) + '\n', error => { cleanup(); if (error) reject(error); else resolve(); });
    });
  }

  async stop(): Promise<void> {
    if (this.reaped) return this.finished;
    if (!this.stopping) {
      this.stopping = true; this.closed = true;
      clearTimeout(this.startupTimer);
      this.rejectReady(new Error('Terminal stopped before its first full frame'));
      this.killTimer = setTimeout(() => { this.child.kill('SIGKILL'); }, 100);
      if (this.task.session.mode === 'control' && !this.child.stdin.destroyed && !this.child.stdin.writableEnded) this.child.stdin.end(JSON.stringify({ type: 'terminal.release' }) + '\n');
      else this.child.stdin.end();
    }
    await this.finished;
  }
}
