import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Principal, Resource } from '../../contracts/index.js';
import { AppError } from '../../domain/ports.js';
import { schemaName, type PostgresOptions } from './migrations.js';

export const id = () => randomUUID();
export const now = () => new Date().toISOString();
export const fail = (code: string, message: string, status = 400): never => { throw new AppError(code, message, status); };
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.entries(value).filter(([,v]) => v !== undefined).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export const fingerprint = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
export function requireAdmin(principal: Principal): void { if (!principal.admin) fail('FORBIDDEN', 'Administrator grant required', 403); }
export function requireProject(principal: Principal, projectId: string): void {
  if (!principal.admin && !principal.projectIds.includes(projectId)) fail('FORBIDDEN', 'Project grant required', 403);
}
export function requireVector(vector: number[]): void {
  if (!vector.length || vector.length > 16000 || vector.some(n => !Number.isFinite(n)) || !vector.some(n => n !== 0)) fail('INVALID_VECTOR', 'A finite, nonzero embedding vector is required');
}
export function bounded(value: number, maximum: number, minimum = 1): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) fail('INVALID_LIMIT', 'Value exceeds the supported bounds');
  return value;
}
export class BaseStore {
  readonly schema: string;
  constructor(protected readonly pool: Pool, options: PostgresOptions = {}) { this.schema = schemaName(options.schema); }
  protected async tx<T>(action: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL search_path TO ${this.schema}, public`);
      await client.query("SET LOCAL statement_timeout = '10s'");
      await client.query("SET LOCAL lock_timeout = '5s'");
      const result = await action(client);
      await client.query('COMMIT');
      return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  async health(): Promise<boolean> { try { await this.pool.query('SELECT 1'); return true; } catch { return false; } }
  async close(): Promise<void> { await this.pool.end(); }
  protected async resource(client: PoolClient, principal: Principal, resourceId: string, lock = false): Promise<Resource> {
    const result = await client.query<{data: Resource}>('SELECT data FROM resources WHERE id=$1 AND owner_id=$2' + (lock ? ' FOR UPDATE' : ''), [resourceId,principal.ownerId]);
    const resource = result.rows[0]?.data;
    if (!resource || resource.config.removed === true) return fail('NOT_FOUND', 'Resource not found', 404);
    return resource;
  }
  protected async activeAncestry(client:PoolClient,p:Principal,resourceId:string):Promise<void>{
    const seen=new Set<string>();let current:string|undefined=resourceId;
    while(current){if(seen.has(current))return fail('INVALID_PARENT','Resource parent cycle');seen.add(current);const resource=await this.resource(client,p,current);if(!resource.enabled)return fail('RESOURCE_DISABLED','Resource or parent is disabled',403);current=resource.parentId;}
  }
  protected async projectThread(client: PoolClient, principal: Principal, projectId: string, threadId: string): Promise<void> {
    requireProject(principal, projectId);
    const project = await this.resource(client, principal, projectId);
    const thread = await this.resource(client, principal, threadId);
    if (project.kind !== 'project' || thread.kind !== 'thread' || thread.parentId !== projectId) fail('INVALID_THREAD', 'Thread must belong to the selected project');
    if (!project.enabled || !thread.enabled) fail('RESOURCE_DISABLED', 'Project or thread is disabled', 403);
  }
}
