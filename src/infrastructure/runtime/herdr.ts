import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { ConnectorConfigSchema, type ConnectorConfig } from '../../contracts/connector.js';
import { RuntimeTaskSchema, type RuntimeResult, type RuntimeTask } from '../../contracts/index.js';
import { AppError } from '../../domain/ports.js';

export type HerdrConfig = ConnectorConfig;
/** Identity Herdr reports for the agent session behind a pane. */
const NativeSessionIdentitySchema = z.object({ source: z.string().min(1), agent: z.string().min(1).max(80), kind: z.enum(['id', 'path']), value: z.string().min(1) }).strict();
const SequenceSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const AgentSchema = z.object({
  terminal_id: z.string().min(1), pane_id: z.string().min(1), workspace_id: z.string().min(1), tab_id: z.string().min(1),
  name: z.string().nullable().optional(), agent_status: z.enum(['idle', 'working', 'blocked', 'done', 'unknown']),
  completion_seq: SequenceSchema.nullable().optional(), focused: z.boolean(), revision: SequenceSchema,
  interactive_ready: z.boolean().optional(), launch_pending: z.boolean().optional(),
  agent_session: NativeSessionIdentitySchema.nullable().optional(),
});
const AgentInfoSchema = z.object({ type: z.literal('agent_info'), agent: AgentSchema });
const PromptSchema = z.object({ type: z.enum(['agent_info', 'agent_prompted']), agent: AgentSchema });
const ResponseSchema = z.object({ result: z.unknown().optional(), error: z.object({ code: z.string(), message: z.string() }).nullable().optional() });
type CliResult = { ok: true; result: unknown } | { ok: false; state: 'failed' | 'unknown'; error: string };
type Agent = z.infer<typeof AgentSchema>;
const noReplay = 'Do not resubmit automatically.';
const failure = (state: 'failed' | 'unknown', error: string): RuntimeResult => ({ state, output: '', error });

/** Dispatches once to a verified native target; terminal observations are not native message exports. */
export class HerdrRuntime {
  readonly sourceId: string;
  private readonly config: ConnectorConfig;
  private readonly outcomes = new Map<string, Promise<RuntimeResult>>();
  constructor(config: ConnectorConfig) {
    const parsed = ConnectorConfigSchema.safeParse(config);
    if (!parsed.success) throw new AppError('runtime_unconfigured', 'Herdr requires a valid connector configuration with selected targets', 503);
    const socket = parsed.data.env?.HERDR_SOCKET_PATH;
    if (!socket || !isAbsolute(socket) || socket.includes('\0')) throw new AppError('runtime_unconfigured', 'Herdr requires an explicit absolute HERDR_SOCKET_PATH in connector env', 503);
    this.config = parsed.data;
    this.sourceId = this.config.sourceId;
  }
  async execute(input: RuntimeTask): Promise<RuntimeResult> {
    const task = RuntimeTaskSchema.parse(input);
    const target = this.config.targets.find(target => target.id === task.targetId);
    if (!target) throw new AppError('runtime_target_unregistered', 'Runtime target is not registered to this source', 403);
    const previous = this.outcomes.get(task.id); if (previous) return previous;
    const outcome = this.invoke(task, target); this.outcomes.set(task.id, outcome); return outcome;
  }
  private async invoke(task: RuntimeTask, target: ConnectorConfig['targets'][number]): Promise<RuntimeResult> {
    const timeoutMs = this.config.timeoutMs ?? 120000;
    const inspectionTimeoutMs = Math.min(timeoutMs, 10000);
    const preflight = await this.command(['agent', 'get', target.agentId], target, inspectionTimeoutMs);
    if (!preflight.ok) return failure(preflight.state, `Herdr preflight failed before input was sent. ${preflight.error}`);
    const parsedBefore = AgentInfoSchema.safeParse(preflight.result);
    if (!parsedBefore.success) return failure('unknown', `Herdr returned invalid target preflight evidence; input was not sent. ${noReplay}`);
    const before = parsedBefore.data.agent;
    const selected = target.agentId === before.pane_id || target.agentId === before.name || (before.name != null && target.agentId === `${before.name}@${before.pane_id}`);
    if (!selected || (target.expectedTerminalId !== undefined && target.expectedTerminalId !== before.terminal_id)) {
      return failure('failed', 'Herdr selected target or expected terminal identity did not match; input was not sent.');
    }
    if (before.agent_status === 'unknown') return failure('unknown', `Native agent readiness is unknown; input was not sent. ${noReplay}`);
    if (before.agent_status === 'working' || before.agent_status === 'blocked' || before.interactive_ready === false || before.launch_pending === true) {
      return failure('failed', 'Native agent is not ready; input was not sent.');
    }

    // A name may be reassigned; dispatch and read through the exact pane resolved by preflight.
    const prompted = await this.command(['agent', 'prompt', before.pane_id, task.input, '--wait', '--timeout', String(timeoutMs)], target, timeoutMs);
    if (!prompted.ok) return failure(prompted.state, prompted.error);
    const parsedAfter = PromptSchema.safeParse(prompted.result);
    if (!parsedAfter.success) return failure('unknown', `Herdr returned invalid completion evidence. ${noReplay}`);
    const after = parsedAfter.data.agent;
    if (!this.sameIdentity(before, after)) return failure('unknown', `Herdr target or native session identity changed while waiting. ${noReplay}`);
    if (after.agent_status === 'blocked') return failure('failed', 'Native agent requires intervention.');
    if ((after.agent_status !== 'done' && after.agent_status !== 'idle') || after.completion_seq == null || after.completion_seq <= (before.completion_seq ?? 0)) {
      return failure('unknown', `Native agent did not report a new settled completion beyond preflight. ${noReplay}`);
    }

    const observed = await this.command(['agent', 'read', before.pane_id, '--source', 'recent-unwrapped', '--lines', '120'], target, inspectionTimeoutMs, 'text');
    if (!observed.ok) return failure('unknown', `Native completion was verified, but terminal observation failed. ${observed.error} Do not repeat the prompt.`);
    if (typeof observed.result !== 'string' || !observed.result.trim()) {
      return failure('unknown', 'Native completion was verified, but terminal observation was empty or invalid. Do not repeat the prompt.');
    }
    const confirmation = await this.command(['agent', 'get', before.pane_id], target, inspectionTimeoutMs);
    if (!confirmation.ok) return failure('unknown', `Native completion was verified, but identity confirmation after terminal observation failed. ${confirmation.error} Do not repeat the prompt.`);
    const parsedConfirmation = AgentInfoSchema.safeParse(confirmation.result);
    if (!parsedConfirmation.success || !this.sameIdentity(before, parsedConfirmation.data.agent) || !this.sameIdentity(after, parsedConfirmation.data.agent)) {
      return failure('unknown', `Native completion was verified, but target or native session identity changed during terminal observation. ${noReplay}`);
    }
    const confirmed = parsedConfirmation.data.agent;
    if ((confirmed.agent_status !== 'done' && confirmed.agent_status !== 'idle') || confirmed.completion_seq !== after.completion_seq) {
      return failure('unknown', `Native completion was verified, but the completed turn changed during terminal observation. ${noReplay}`);
    }
    return { state: 'completed', output: `Terminal observation (recent-unwrapped, up to 120 lines); not guaranteed to be the exact native final message:\n\n${observed.result}` };
  }
  private sameIdentity(before: Agent, after: Agent): boolean {
    if (before.terminal_id !== after.terminal_id || before.pane_id !== after.pane_id || before.workspace_id !== after.workspace_id || before.tab_id !== after.tab_id) return false;
    const session = before.agent_session;
    return session == null || (after.agent_session != null && session.source === after.agent_session.source && session.agent === after.agent_session.agent && session.kind === after.agent_session.kind && session.value === after.agent_session.value);
  }
  private command(args: string[], target: ConnectorConfig['targets'][number], timeoutMs: number, format: 'json' | 'text' = 'json'): Promise<CliResult> {
    return new Promise(resolve => {
      let child;
      try {
        child = spawn(this.config.binary, args, { cwd: target.cwd, env: { ...this.config.env, HERDR_ENV: '1' }, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch { resolve({ ok: false, state: 'failed', error: 'Herdr process could not start' }); return; }
      const output: Buffer[] = [], errorOutput: Buffer[] = [];
      let bytes = 0, overflow = false, timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs + 1000);
      const collect = (chunk: Buffer, stderr: boolean) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) { overflow = true; child.kill('SIGKILL'); return; }
        (stderr ? errorOutput : output).push(chunk);
      };
      child.stdout.on('data', chunk => collect(chunk, false)); child.stderr.on('data', chunk => collect(chunk, true));
      child.once('error', () => { clearTimeout(timer); resolve({ ok: false, state: 'failed', error: 'Herdr process could not start' }); });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        if (timedOut || signal || overflow) { resolve({ ok: false, state: 'unknown', error: `Herdr outcome is unknown after timeout, interruption or output overflow. ${noReplay}` }); return; }
        // The CLI prints only read.text on successful reads; get/prompt keep their JSON envelopes.
        if (format === 'text' && code === 0) {
          try { resolve({ ok: true, result: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(output)) }); }
          catch { resolve({ ok: false, state: 'unknown', error: `Herdr returned invalid UTF8 terminal text. ${noReplay}` }); }
          return;
        }
        let raw: unknown;
        try { raw = JSON.parse(Buffer.concat(output.length ? output : errorOutput).toString('utf8')); }
        catch { resolve({ ok: false, state: 'unknown', error: `Herdr returned no verifiable response. ${noReplay}` }); return; }
        const parsed = ResponseSchema.safeParse(raw);
        if (!parsed.success) { resolve({ ok: false, state: 'unknown', error: `Herdr returned an invalid response. ${noReplay}` }); return; }
        if (parsed.data.error) {
          const rejected = ['invalid_params', 'invalid_target', 'not_found', 'agent_not_found', 'permission_denied', 'agent_blocked'].includes(parsed.data.error.code);
          resolve({ ok: false, state: rejected ? 'failed' : 'unknown', error: `Herdr ${parsed.data.error.code}. ${noReplay}` }); return;
        }
        if (code !== 0 || parsed.data.result == null) { resolve({ ok: false, state: 'unknown', error: `Herdr did not verify the command outcome. ${noReplay}` }); return; }
        resolve({ ok: true, result: parsed.data.result });
      });
    });
  }
}
