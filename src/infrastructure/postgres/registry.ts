import type { PoolClient } from 'pg';
import { PrincipalSchema, ResourceInputSchema, ResourcePatchSchema, SessionBindingInputSchema, type Principal, type Resource, type ResourceInput, type ResourceKind, type ResourcePatch, type SessionBinding, type SessionBindingInput } from '../../contracts/index.js';
import { BaseStore, fail, id, now, requireAdmin, requireProject } from './base.js';

function safeConfig(value: unknown): void {
  if (Array.isArray(value)) { value.forEach(safeConfig); return; }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (/(?:token|password|secret|api[_-]?key|authorization|private[_-]?key|cookie)/i.test(key) && !/Ref$/.test(key)) fail('SECRET_CONFIG', 'Resource configuration accepts credential references only');
    if (typeof child === 'string' && /(?:Bearer\s+\S+|-----BEGIN .*PRIVATE KEY-----|https?:\/\/[^/\s]+:[^/\s]+@)/i.test(child)) fail('SECRET_CONFIG', 'Credential values cannot be stored in resource configuration');
    safeConfig(child);
  }
}

export class RegistryStore extends BaseStore {
  async authenticate(tokenHash: string): Promise<Principal | null> {
    return this.tx(async c => {
      const rows = await c.query<{id:string;principal: Principal}>('SELECT id,principal FROM tokens WHERE hash=$1 AND revoked=false', [tokenHash]);
      const row=rows.rows[0];if(!row)return null;
      const subject=await c.query('SELECT id FROM resources WHERE id=$1 AND owner_id=$2',[row.principal.subjectId,row.principal.ownerId]);
      if(subject.rowCount){try{await this.activeAncestry(c,row.principal,row.principal.subjectId);}catch{return null;}}
      return {...row.principal,grantId:row.id};
    });
  }
  async ownerPrincipals(): Promise<Principal[]> {
    return this.tx(async c => {
      const rows=await c.query<{principal:Principal}>("SELECT DISTINCT ON (principal->>'ownerId') principal FROM tokens WHERE revoked=false AND (principal->>'admin')::boolean ORDER BY principal->>'ownerId',created_at");
      return rows.rows.map(row=>row.principal);
    });
  }
  private async insertToken(c: PoolClient, principal: Principal, hash: string, label: string): Promise<string> {
    PrincipalSchema.parse(principal);
    if (!/^[a-f0-9]{64}$/.test(hash)) fail('INVALID_TOKEN_HASH', 'Token must be hashed with SHA-256 before storage');
    if (!label.trim() || label.length > 160) fail('INVALID_TOKEN_LABEL', 'Token label is required');
    const tokenId = id();
    const result = await c.query('INSERT INTO tokens(id,hash,principal,label) VALUES($1,$2,$3,$4) ON CONFLICT(hash) DO NOTHING RETURNING id', [tokenId,hash,principal,label]);
    if (!result.rowCount) fail('TOKEN_CONFLICT', 'This token hash is already registered', 409);
    return tokenId;
  }
  /** Explicit first-token provisioning only; never invoked by authentication or the constructor. */
  async bootstrapToken(principal: Principal, hash: string, label: string): Promise<string> {
    return this.tx(async c => {
      await c.query('LOCK TABLE tokens IN EXCLUSIVE MODE');
      const existing = await c.query('SELECT 1 FROM tokens LIMIT 1');
      if (existing.rowCount) fail('BOOTSTRAP_COMPLETE', 'Bootstrap has already been completed', 409);
      return this.insertToken(c, principal, hash, label);
    });
  }
  async issueToken(principal: Principal, hash: string, label: string): Promise<string> {
    requireAdmin(principal);
    return this.tx(c => this.insertToken(c, principal, hash, label));
  }
  async issueScopedToken(admin: Principal, claims: Principal, hash: string, label: string): Promise<string> {
    requireAdmin(admin);
    if (claims.ownerId !== admin.ownerId || claims.admin) fail('FORBIDDEN', 'Only non-administrator tokens in this owner scope may be issued', 403);
    return this.tx(async c => {
      for (const projectId of claims.projectIds) {
        const project = await this.resource(c, admin, projectId);
        if (project.kind !== 'project' || !project.enabled) fail('FORBIDDEN', 'Enabled project grant required', 403);
      }
      return this.insertToken(c, claims, hash, label);
    });
  }
  async revokeToken(principal: Principal, tokenId: string): Promise<void> {
    requireAdmin(principal);
    await this.tx(async c => {
      const result = await c.query("UPDATE tokens SET revoked=true WHERE id=$1 AND principal->>'ownerId'=$2 RETURNING id", [tokenId,principal.ownerId]);
      if (!result.rowCount) fail('NOT_FOUND', 'Token not found', 404);
    });
  }
  protected async accessible(c: PoolClient, p: Principal, resource: Resource): Promise<boolean> {
    if (p.admin) return true;
    if (resource.kind === 'project') return p.projectIds.includes(resource.id);
    if (resource.kind === 'source' && resource.id === p.subjectId) return true;
    if (resource.kind === 'thread') return !!resource.parentId && p.projectIds.includes(resource.parentId);
    if (typeof resource.config.projectId === 'string') return p.projectIds.includes(resource.config.projectId);
    if (resource.parentId) {
      const parent = await this.resource(c, p, resource.parentId);
      return this.accessible(c,p,parent);
    }
    const result = await c.query('SELECT 1 FROM bindings WHERE owner_id=$1 AND source_id=$2 AND project_id=ANY($3::text[]) LIMIT 1', [p.ownerId,resource.id,p.projectIds]);
    return !!result.rowCount;
  }
  async listResources(principal: Principal, kind?: ResourceKind): Promise<Resource[]> {
    return this.tx(async c => {
      const result = await c.query<{data: Resource}>('SELECT data FROM resources WHERE owner_id=$1 AND ($2::text IS NULL OR kind=$2) ORDER BY id', [principal.ownerId,kind ?? null]);
      const resources: Resource[] = [];
      for (const row of result.rows) if (row.data.config.removed !== true && await this.accessible(c,principal,row.data)) resources.push(row.data);
      return resources;
    });
  }
  async getResource(principal: Principal, resourceId: string): Promise<Resource> {
    return this.tx(async c => {
      const resource = await this.resource(c,principal,resourceId);
      if (!await this.accessible(c,principal,resource)) fail('FORBIDDEN', 'Resource grant required', 403);
      return resource;
    });
  }
  private async validateParent(c: PoolClient, p: Principal, resource: ResourceInput, resourceId?: string): Promise<void> {
    if (resource.kind === 'thread' && !resource.parentId) fail('INVALID_PARENT', 'A thread requires a project parent');
    if (!resource.parentId) return;
    let parent = await this.resource(c,p,resource.parentId);
    if (['project','device','deployment'].includes(resource.kind)) fail('INVALID_PARENT', 'This resource kind cannot have a parent');
    if (resource.kind === 'thread' && parent.kind !== 'project') fail('INVALID_PARENT', 'A thread parent must be a project');
    if (resource.kind === 'source' && !['device','project'].includes(parent.kind)) fail('INVALID_PARENT', 'A source parent must be a device or project');
    if (resource.kind === 'workspace' && !['project','device','source'].includes(parent.kind)) fail('INVALID_PARENT', 'A workspace parent must be a project, device or source');
    if (resource.kind === 'social' && parent.kind !== 'project') fail('INVALID_PARENT', 'A social binding parent must be a project');
    const visited = new Set<string>();
    while (true) {
      if (parent.id === resourceId || visited.has(parent.id)) fail('INVALID_PARENT', 'Resource parent cycle');
      visited.add(parent.id);
      if (!parent.parentId) break;
      parent = await this.resource(c,p,parent.parentId);
    }
  }
  async createResource(principal: Principal, value: ResourceInput): Promise<Resource> {
    requireAdmin(principal);
    const input = ResourceInputSchema.parse(value);
    safeConfig(input.config);
    if ('removed' in input.config) fail('INVALID_CONFIG', 'Removal state is server managed');
    return this.tx(async c => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`resources:${principal.ownerId}`]);
      await this.validateParent(c,principal,input);
      const resource: Resource = { ...input,id: id(),ownerId: principal.ownerId,revision: 1,createdAt: now(),updatedAt: now() };
      await c.query('INSERT INTO resources(id,owner_id,kind,parent_id,data) VALUES($1,$2,$3,$4,$5)', [resource.id,resource.ownerId,resource.kind,resource.parentId ?? null,resource]);
      return resource;
    });
  }
  async updateResource(principal: Principal, resourceId: string, value: ResourcePatch, revision: number): Promise<Resource> {
    requireAdmin(principal);
    const patch = ResourcePatchSchema.parse(value);
    if (patch.config) { safeConfig(patch.config); if ('removed' in patch.config) fail('INVALID_CONFIG', 'Removal state is server managed'); }
    return this.tx(async c => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`resources:${principal.ownerId}`]);
      const previous = await this.resource(c,principal,resourceId,true);
      if (previous.revision !== revision) fail('REVISION_CONFLICT', 'Resource revision has changed', 409);
      const resource = { ...previous,...patch,revision: previous.revision+1,updatedAt: now() };
      await this.validateParent(c,principal,resource,resourceId);
      if (previous.parentId !== resource.parentId) {
        const bound = await c.query('SELECT 1 FROM bindings WHERE thread_id=$1 UNION ALL SELECT 1 FROM runs WHERE thread_id=$1 UNION ALL SELECT 1 FROM social_routes WHERE thread_id=$1 LIMIT 1', [resourceId]);
        if (bound.rowCount) fail('PARENT_CONFLICT', 'A thread with evidence or runs cannot change projects', 409);
      }
      await c.query('UPDATE resources SET parent_id=$2,data=$3 WHERE id=$1', [resourceId,resource.parentId ?? null,resource]);
      return resource;
    });
  }
  async removeResource(principal: Principal, resourceId: string): Promise<void> {
    requireAdmin(principal);
    await this.tx(async c => {
      const resource = await this.resource(c,principal,resourceId,true);
      const removed = { ...resource,enabled:false,revision:resource.revision+1,updatedAt:now(),config:{...resource.config,removed:true} };
      await c.query('UPDATE resources SET data=$2 WHERE id=$1', [resourceId,removed]);
      await c.query("UPDATE tokens SET revoked=true WHERE principal->>'ownerId'=$1 AND principal->>'subjectId'=$2", [principal.ownerId,resourceId]);
    });
  }
  async createBinding(principal: Principal, value: SessionBindingInput): Promise<SessionBinding> {
    const input = SessionBindingInputSchema.parse(value);
    return this.tx(async c => {
      await this.projectThread(c,principal,input.projectId,input.threadId);
      const source = await this.resource(c,principal,input.sourceId);
      if (source.kind !== 'source' || !source.enabled) fail('RESOURCE_DISABLED', 'Enabled source required', 403);
      if (!principal.admin && principal.subjectId !== source.id) fail('FORBIDDEN', 'Source identity grant required', 403);
      const binding: SessionBinding = { ...input,id:id(),ownerId:principal.ownerId,gatewaySessionId:`aw_${id().replaceAll('-','')}`,createdAt:now() };
      const inserted = await c.query('INSERT INTO bindings(id,owner_id,source_id,project_id,thread_id,agent,native_session_id,gateway_session_id,data) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(owner_id,source_id,agent,native_session_id) DO NOTHING RETURNING data', [binding.id,binding.ownerId,binding.sourceId,binding.projectId,binding.threadId,binding.agent,binding.nativeSessionId,binding.gatewaySessionId,binding]);
      if (inserted.rowCount) return binding;
      const result = await c.query<{data:SessionBinding}>('SELECT data FROM bindings WHERE owner_id=$1 AND source_id=$2 AND agent=$3 AND native_session_id=$4', [principal.ownerId,input.sourceId,input.agent,input.nativeSessionId]);
      const existing = result.rows[0]!.data;
      if (existing.projectId !== input.projectId || existing.threadId !== input.threadId) fail('BINDING_CONFLICT', 'Native session is already bound to another thread', 409);
      return existing;
    });
  }
  async listBindings(principal: Principal): Promise<SessionBinding[]> {
    return this.tx(async c => (await c.query<{data:SessionBinding}>('SELECT data FROM bindings WHERE owner_id=$1 AND ($2 OR project_id=ANY($3::text[])) ORDER BY id', [principal.ownerId,principal.admin,principal.projectIds])).rows.map(x=>x.data));
  }
  async getBindingByGateway(agent: string, sessionId: string): Promise<SessionBinding | null> {
    return this.tx(async c => {
      const result = await c.query<{data:SessionBinding}>('SELECT b.data FROM bindings b JOIN resources s ON s.id=b.source_id JOIN resources p ON p.id=b.project_id JOIN resources t ON t.id=b.thread_id WHERE b.agent=$1 AND b.gateway_session_id=$2 AND (s.data->>\'enabled\')::boolean AND (p.data->>\'enabled\')::boolean AND (t.data->>\'enabled\')::boolean', [agent,sessionId]);
      return result.rows[0]?.data ?? null;
    });
  }
}
