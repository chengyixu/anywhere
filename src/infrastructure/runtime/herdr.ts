import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { RuntimeTaskSchema, type RuntimeResult, type RuntimeTask } from '../../contracts/index.js';
import { AppError } from '../../domain/ports.js';

export interface HerdrConfig {
  binary: string; sourceId: string; targets: Array<{ id: string; agentId: string; cwd?: string }>;
  timeoutMs?: number; env?: Record<string, string>;
}
const ResponseSchema = z.object({ result: z.object({ agent: z.object({ terminal_id: z.string(), pane_id: z.string().optional(), name: z.string().optional(), agent_status: z.enum(['idle', 'working', 'blocked', 'done', 'unknown']), completion_seq: z.number().int().nonnegative().optional() }).passthrough() }).optional(), error: z.object({ code: z.string(), message: z.string() }).optional() });

/** Executes the Herdr prompt/wait protocol as literal argv, preserving native session ownership. */
export class HerdrRuntime {
  readonly sourceId: string;
  private readonly outcomes = new Map<string, Promise<RuntimeResult>>();
  constructor(private readonly config: HerdrConfig) {
    if (!config.sourceId || !isAbsolute(config.binary) || !config.targets.length || config.targets.some(t => !t.id || !t.agentId || (t.cwd !== undefined && !isAbsolute(t.cwd))) || new Set(config.targets.map(t => t.id)).size !== config.targets.length || (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1))) throw new AppError('runtime_unconfigured', 'Herdr requires an absolute binary and registered targets', 503);
    this.sourceId = config.sourceId;
  }
  async execute(input: RuntimeTask): Promise<RuntimeResult> {
    const task = RuntimeTaskSchema.parse(input);
    const target = this.config.targets.find(target => target.id === task.targetId);
    if (!target) throw new AppError('runtime_target_unregistered', 'Runtime target is not registered to this source', 403);
    const previous = this.outcomes.get(task.id); if (previous) return previous;
    const outcome = this.invoke(task, target); this.outcomes.set(task.id, outcome); return outcome;
  }
  private invoke(task: RuntimeTask, target: HerdrConfig['targets'][number]): Promise<RuntimeResult> {
    const timeoutMs = this.config.timeoutMs ?? 120000;
    return new Promise(resolve => {
      const child = spawn(this.config.binary, ['agent', 'prompt', target.agentId, task.input, '--wait', '--timeout', String(timeoutMs)], { cwd: target.cwd, env: { HERDR_ENV: '1', ...this.config.env }, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '', errorOutput = '', overflow = false, timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs + 1000);
      const collect = (chunk: Buffer, stderr: boolean) => {
        if (Buffer.byteLength(output) + Buffer.byteLength(errorOutput) + chunk.length > 1024 * 1024) { overflow = true; child.kill('SIGKILL'); return; }
        if (stderr) errorOutput += chunk.toString('utf8'); else output += chunk.toString('utf8');
      };
      child.stdout.on('data', chunk => collect(chunk, false)); child.stderr.on('data', chunk => collect(chunk, true));
      child.once('error', () => { clearTimeout(timer); resolve({ state: 'failed', output: '', error: 'Herdr process could not start' }); });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        if (timedOut || signal || overflow) { resolve({ state: 'unknown', output, error: 'Herdr outcome is unknown; do not resubmit automatically' }); return; }
        let raw: unknown; try { raw = JSON.parse(output || errorOutput); } catch { resolve({ state: 'unknown', output, error: 'Herdr returned no verifiable completion response' }); return; }
        const parsed = ResponseSchema.safeParse(raw);
        if (!parsed.success) { resolve({ state: 'unknown', output, error: 'Herdr returned an invalid completion response' }); return; }
        if (parsed.data.error) {
          const rejected = ['invalid_params', 'invalid_target', 'not_found', 'agent_not_found', 'permission_denied'].includes(parsed.data.error.code);
          resolve({ state: rejected ? 'failed' : 'unknown', output: '', error: `Herdr ${parsed.data.error.code}` }); return;
        }
        const agent = parsed.data.result?.agent;
        const targetMatches = agent && [agent.terminal_id, agent.pane_id, agent.name, agent.name && agent.pane_id ? `${agent.name}@${agent.pane_id}` : undefined].includes(target.agentId);
        if (code !== 0 || !agent || !targetMatches) { resolve({ state: 'unknown', output, error: 'Herdr did not verify the registered target completion' }); return; }
        if (agent.agent_status === 'blocked') { resolve({ state: 'failed', output, error: 'Native agent requires intervention' }); return; }
        if (agent.agent_status === 'done' || (agent.agent_status === 'idle' && agent.completion_seq !== undefined)) { resolve({ state: 'completed', output }); return; }
        resolve({ state: 'unknown', output, error: 'Native agent acknowledgement is not completion' });
      });
    });
  }
}
