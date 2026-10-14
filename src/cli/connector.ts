import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { IdSchema, RuntimeResultSchema, type RuntimeResult, type RuntimeTask } from '../contracts/index.js';
import { AnywhereApiError, AnywhereClient } from '../client/index.js';
import { readProtectedJson } from '../client/config.js';

const AbsolutePath = z.string().min(1).refine(isAbsolute);
export const ConnectorConfigSchema = z.object({
  sourceId: IdSchema,
  binary: AbsolutePath,
  targets: z.array(z.object({ id: IdSchema, agentId: IdSchema, cwd: AbsolutePath.optional() }).strict()).min(1).max(100),
  timeoutMs: z.number().int().positive().max(300_000).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
}).strict().refine(value => new Set(value.targets.map(target => target.id)).size === value.targets.length);
export type ConnectorConfig = z.infer<typeof ConnectorConfigSchema>;
export interface NativeRuntime { execute(task: RuntimeTask): Promise<RuntimeResult>; }
export interface ConnectorOptions { once?: boolean; pollMs?: number; signal?: AbortSignal; runtime?: NativeRuntime; }
function validateConfig(value: unknown): ConnectorConfig {
  const result = ConnectorConfigSchema.safeParse(value);
  if (!result.success) throw new AnywhereApiError('configuration', 'Invalid connector configuration; provide an absolute local binary and unique selected target IDs with agent IDs');
  return result.data;
}
export async function loadConnectorConfig(path: string): Promise<ConnectorConfig> { return validateConfig(await readProtectedJson(path)); }

/** Poll outbound, execute only locally registered native targets, and stop on an ambiguous HTTP outcome. */
export async function runConnector(client: AnywhereClient, input: ConnectorConfig, options: ConnectorOptions = {}): Promise<{ claimed: number; completed: number }> {
  const config = validateConfig(input);
  const pollMs = options.pollMs ?? 2000;
  if (!Number.isSafeInteger(pollMs) || pollMs < 100 || pollMs > 60_000) throw new AnywhereApiError('configuration', 'Connector polling interval must be 100–60000 milliseconds');
  const principal = await client.me();
  if (principal.subjectId !== config.sourceId) throw new AnywhereApiError('forbidden', 'Connector token source identity does not match its configured source ID', 403);
  let runtime = options.runtime;
  const counts = { claimed: 0, completed: 0 };
  const seen = new Set<string>();
  while (!options.signal?.aborted) {
    const task = await client.claimRuntime(config.sourceId);
    if (task) {
      if (seen.has(task.id)) throw new AnywhereApiError('unknown_outcome', 'Previously claimed task was offered again; native execution was not repeated');
      seen.add(task.id); counts.claimed++;
      const target = (await client.listResources()).find(resource => resource.id === task.targetId);
      const projectId = target?.kind === 'workspace' ? target.parentId : target?.config.projectId;
      const sourceId = target?.kind === 'workspace' ? target.config.sourceId : target?.id;
      const nativeTargetId = target?.config.nativeTargetId;
      const registered = target && (target.kind === 'workspace' || target.kind === 'source') && target.enabled && target.ownerId === principal.ownerId && sourceId === config.sourceId && typeof projectId === 'string' && (principal.admin || principal.projectIds.includes(projectId)) && typeof nativeTargetId === 'string' && config.targets.some(local => local.id === nativeTargetId);
      let result: RuntimeResult;
      if (!registered) {
        result = { state: 'failed', output: '', error: 'Runtime target resource is unavailable or does not map to a selected local target' };
      } else {
        if (!runtime) {
          const { HerdrRuntime } = await import('../infrastructure/runtime/herdr.js');
          runtime = new HerdrRuntime(config);
        }
        if (options.signal?.aborted) {
          result = { state: 'failed', output: '', error: 'Connector aborted before native execution; task was not dispatched' };
        } else {
          try { result = RuntimeResultSchema.parse(await runtime.execute({ ...task, targetId: nativeTargetId as string })); }
          catch { result = { state: 'unknown', output: '', error: 'Native execution failed without a confirmed outcome; inspect before resubmission' }; }
        }
      }
      await client.completeRuntime(config.sourceId, task.id, result); counts.completed++;
    }
    if (options.once || options.signal?.aborted) break;
    try { await delay(pollMs, undefined, { signal: options.signal }); }
    catch (error) { if (options.signal?.aborted) break; throw error; }
  }
  return counts;
}
