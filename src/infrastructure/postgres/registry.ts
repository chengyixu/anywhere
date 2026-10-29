import type { PoolClient } from 'pg';
import { PrincipalSchema, ResourceInputSchema, ResourcePatchSchema, type Principal, type Resource, type ResourceInput, type ResourceKind, type ResourcePatch, type SessionBinding } from '../../contracts/index.js';
import type { IngestCandidate } from '../../domain/ports.js';
import { BaseStore, fail, fingerprint, id, now, requireAdmin } from './base.js';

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
  protected async validateResourceUpdate(_c:PoolClient,_p:Principal,_previous:Resource,_resource:Resource):Promise<void>{}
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
    return this.tx(c => this.insertToken(c, claims, hash, label));
  }
  async revokeToken(principal: Principal, tokenId: string): Promise<void> {
    requireAdmin(principal);
    await this.tx(async c => {
      const result = await c.query("UPDATE tokens SET revoked=true WHERE id=$1 AND principal->>'ownerId'=$2 RETURNING id", [tokenId,principal.ownerId]);
      if (!result.rowCount) fail('NOT_FOUND', 'Token not found', 404);
    });
  }
  /** Administrators see everything; any other subject sees itself, what hangs under it, and its own conversation thread. */
  protected async accessible(c: PoolClient, p: Principal, resource: Resource): Promise<boolean> {
    if (p.admin || resource.id === p.subjectId) return true;
    if (resource.kind === 'thread') return !!(await c.query('SELECT 1 FROM social_routes WHERE id=$1 AND owner_id=$2 AND thread_id=$3', [p.subjectId,p.ownerId,resource.id])).rowCount;
    if (resource.parentId) return this.accessible(c,p,await this.resource(c,p,resource.parentId));
    return false;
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
    if (!resource.parentId) return;
    if (['thread','device','deployment'].includes(resource.kind)) fail('INVALID_PARENT', 'This resource kind cannot have a parent');
    let parent = await this.resource(c,p,resource.parentId);
    if (resource.kind === 'source' && parent.kind !== 'device') fail('INVALID_PARENT', 'A source parent must be a device');
    if (resource.kind === 'workspace' && !['device','source'].includes(parent.kind)) fail('INVALID_PARENT', 'A workspace parent must be a device or source');
    if (resource.kind === 'social' && parent.kind !== 'social') fail('INVALID_PARENT', 'A conversation binding parent must be a social connection');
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
      await this.validateResourceUpdate(c,principal,previous,resource);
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
  /**
   * Bind every listed Magpie gateway session that has no binding yet, each to a thread of its own, and return the
   * bindings whose retained text may have changed since they were last read. Binding is idempotent per session.
   */
  async ingestSessions(principal: Principal, candidates: IngestCandidate[]): Promise<Array<{ binding: SessionBinding; signature: string }>> {
    requireAdmin(principal);
    if (!candidates.length) return [];
    return this.tx(async c => {
      const known = await c.query<{data: SessionBinding; sync_signature: string | null}>('SELECT data,sync_signature FROM bindings WHERE owner_id=$1 AND gateway_session_id=ANY($2::text[])', [principal.ownerId,candidates.map(candidate => candidate.id)]);
      const bound = new Map(known.rows.map(row => [`${row.data.agent}:${row.data.gatewaySessionId}`,row]));
      const changed: Array<{ binding: SessionBinding; signature: string }> = [];
      for (const candidate of candidates) {
        const existing = bound.get(`${candidate.agent}:${candidate.id}`);
        if (existing) { if (existing.sync_signature !== candidate.signature) changed.push({ binding: existing.data, signature: candidate.signature }); continue; }
        const time = now();
        const threadId = `magpie-${fingerprint([principal.ownerId,candidate.agent,candidate.id])}`;
        const thread: Resource = { id: threadId, ownerId: principal.ownerId, kind: 'thread', name: (candidate.title?.trim() || `${candidate.agent} ${candidate.id}`).slice(0,160), enabled: true, config: { magpie: { agent: candidate.agent, sessionId: candidate.id, ...(candidate.cwd ? { cwd: candidate.cwd } : {}) } }, capabilities: [], revision: 1, createdAt: time, updatedAt: time };
        const binding: SessionBinding = { id: id(), ownerId: principal.ownerId, threadId, agent: candidate.agent, nativeSessionId: candidate.id, gatewaySessionId: candidate.id, createdAt: time };
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`history:${candidate.id}`]);
        await c.query('INSERT INTO resources(id,owner_id,kind,parent_id,data) VALUES($1,$2,$3,NULL,$4) ON CONFLICT DO NOTHING', [thread.id,thread.ownerId,thread.kind,thread]);
        const inserted = await c.query('INSERT INTO bindings(id,owner_id,thread_id,agent,native_session_id,gateway_session_id,data) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id', [binding.id,binding.ownerId,binding.threadId,binding.agent,binding.nativeSessionId,binding.gatewaySessionId,binding]);
        if (inserted.rowCount) changed.push({ binding, signature: candidate.signature });
      }
      return changed;
    });
  }
  async markSynced(principal: Principal, bindingId: string, signature: string): Promise<void> {
    requireAdmin(principal);
    await this.tx(async c => { await c.query('UPDATE bindings SET sync_signature=$3 WHERE id=$1 AND owner_id=$2', [bindingId,principal.ownerId,signature]); });
  }
  async listBindings(principal: Principal): Promise<SessionBinding[]> {
    requireAdmin(principal);
    return this.tx(async c => (await c.query<{data:SessionBinding}>('SELECT data FROM bindings WHERE owner_id=$1 ORDER BY id', [principal.ownerId])).rows.map(x=>x.data));
  }
  async getBindingByGateway(agent: string, sessionId: string): Promise<SessionBinding | null> {
    return this.tx(async c => {
      const result = await c.query<{data:SessionBinding}>('SELECT b.data FROM bindings b JOIN resources t ON t.id=b.thread_id WHERE b.agent=$1 AND b.gateway_session_id=$2 AND (t.data->>\'enabled\')::boolean AND (b.source_id IS NULL OR EXISTS(SELECT 1 FROM resources s WHERE s.id=b.source_id AND (s.data->>\'enabled\')::boolean))', [agent,sessionId]);
      return result.rows[0]?.data ?? null;
    });
  }
}
