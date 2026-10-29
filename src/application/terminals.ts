import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Principal, Resource } from '../contracts/index.js';
import {
  TerminalExchangeSchema, TerminalInputSchema, TerminalOpenInputSchema, TERMINAL_LIMITS, terminalFrameBytes,
  type TerminalCommand, type TerminalExchange, type TerminalExchangeResult, type TerminalFrame, type TerminalInput,
  type TerminalOpenInput, type TerminalPage, type TerminalSession, type TerminalTask,
} from '../contracts/terminal.js';
import { AppError, type Store } from '../domain/ports.js';

export type TerminalStore = Pick<Store, 'authenticate' | 'getResource'>;
export interface TerminalCaller { principal: Principal; tokenHash: string; }
interface Entry {
  session: TerminalSession; creator: TerminalCaller; request: TerminalOpenInput; nativeTargetId: string;
  created: number; viewerAt: number; connectorAt: number; connector?: TerminalCaller; lease?: string;
  frames: TerminalFrame[]; frameBytes: number; viewed: number; commands: TerminalCommand[]; commandBytes: number;
  nextCommand: number; delivered: number; commandIds: Map<string, string>;
}
const done = (entry: Entry) => entry.session.state === 'closed' || entry.session.state === 'unknown';
const fail = (code: string, message: string, status = 409): never => { throw new AppError(code, message, status); };
const copy = <T>(value: T): T => structuredClone(value);
const sameIdentity = (a: Principal, b: Principal) => a.ownerId === b.ownerId && a.subjectId === b.subjectId && !!a.grantId && a.grantId === b.grantId;

/** Ephemeral terminal transport. Owns no native sessions, runs, transcripts or durable evidence. */
export class TerminalBroker {
  private readonly sessions = new Map<string, Entry>();
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  constructor(private readonly store: TerminalStore, options: { now?: () => number } = {}) { this.now = options.now ?? Date.now; }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => { this.running(); this.sweep(); return work(); });
    this.queue = result.catch(() => {});
    return result;
  }
  private running(): void { if (this.stopped) fail('TERMINAL_STOPPED', 'Terminal broker has stopped', 503); }
  private async authenticate(caller: TerminalCaller): Promise<Principal> {
    const live = caller.tokenHash ? await this.store.authenticate(caller.tokenHash) : null;
    if (!live || !sameIdentity(live, caller.principal)) return fail('UNAUTHORIZED', 'Terminal credential is no longer authorized', 401);
    return live;
  }
  private project(p: Principal, projectId: string, connector = false): void {
    if ((!p.admin || connector) && !p.projectIds.includes(projectId)) fail('FORBIDDEN', 'Terminal project grant required', 403);
  }
  private async ancestry(p: Principal, id: string): Promise<Resource> {
    const seen = new Set<string>(); let current: string | undefined = id; let first: Resource | undefined;
    while (current) {
      if (seen.has(current) || seen.size >= 256) fail('FORBIDDEN', 'Terminal resource ancestry is invalid', 403);
      seen.add(current);
      const resource = await this.store.getResource({...p,admin:true}, current);
      if (resource.id !== current || resource.ownerId !== p.ownerId || !resource.enabled || resource.config.removed === true) fail('FORBIDDEN', 'Terminal resource or ancestor is unavailable', 403);
      first ??= resource; current = resource.parentId;
    }
    return first!;
  }
  private async resources(p: Principal, input: Pick<TerminalSession, 'projectId' | 'threadId' | 'targetId' | 'mode'>): Promise<{ sourceId: string; nativeTargetId: string }> {
    this.project(p, input.projectId);
    const project = await this.ancestry(p, input.projectId), thread = await this.ancestry(p, input.threadId);
    if (project.kind !== 'project' || thread.kind !== 'thread' || thread.parentId !== project.id) fail('FORBIDDEN', 'Terminal thread must belong to this project', 403);
    const target = await this.ancestry(p, input.targetId);
    if (target.kind !== 'source' && target.kind !== 'workspace') fail('FORBIDDEN', 'Terminal target must be a source or workspace', 403);
    if (target.kind === 'workspace' ? target.parentId !== project.id : target.config.projectId !== project.id) fail('FORBIDDEN', 'Terminal target must be bound to this project', 403);
    const sourceId = target.kind === 'workspace' ? target.config.sourceId : target.id;
    const nativeTargetId = target.config.nativeTargetId;
    if (typeof sourceId !== 'string' || typeof nativeTargetId !== 'string' || !nativeTargetId.length || nativeTargetId.length > 256) return fail('FORBIDDEN', 'Terminal target requires an explicit source and native target', 403);
    const source = await this.ancestry(p, sourceId);
    if (source.kind !== 'source' || !source.capabilities.includes(`terminal.${input.mode}`)) fail('TERMINAL_CAPABILITY_UNAVAILABLE', 'Terminal capability is unavailable');
    // Explicit source/project bindings may narrow scope but may never contradict it.
    if (typeof source.config.projectId === 'string' && source.config.projectId !== project.id) fail('FORBIDDEN', 'Terminal source is bound to another project', 403);
    if (source.parentId) {
      const parent = await this.store.getResource({...p,admin:true}, source.parentId);
      if (parent.kind === 'project' && parent.id !== project.id) fail('FORBIDDEN', 'Terminal source belongs to another project', 403);
    }
    return { sourceId, nativeTargetId };
  }
  private end(entry: Entry, state: 'closed' | 'unknown', error?: string): void {
    if (done(entry)) return;
    entry.session.state = state;
    if (error) entry.session.error = error;
    entry.commands = []; entry.commandBytes = 0;
    if (state === 'unknown') { entry.frames = []; entry.frameBytes = 0; }
  }
  private async boundResources(p: Principal, entry: Entry, connector = false): Promise<void> {
    this.project(p, entry.session.projectId, connector);
    const binding = await this.resources(p, entry.session);
    if (binding.sourceId !== entry.session.sourceId || binding.nativeTargetId !== entry.nativeTargetId) fail('FORBIDDEN', 'Terminal target binding has changed', 403);
  }
  private async authority(entry: Entry): Promise<void> {
    try {
      await this.boundResources(await this.authenticate(entry.creator), entry);
      if (entry.connector) {
        const connector = await this.authenticate(entry.connector);
        if (connector.subjectId !== entry.session.sourceId) fail('FORBIDDEN', 'Terminal connector identity has changed', 403);
        await this.boundResources(connector, entry, true);
      }
    } catch {
      this.end(entry, 'unknown', 'TERMINAL_ACCESS_REVOKED');
      fail('TERMINAL_ACCESS_REVOKED', 'Terminal grant, resource or binding is no longer authorized', 403);
    }
  }
  private entry(p: Principal, id: string): Entry {
    const entry = this.sessions.get(id);
    if (!entry || entry.creator.principal.ownerId !== p.ownerId) return fail('NOT_FOUND', 'Terminal session not found', 404);
    return entry;
  }
  private async viewer(caller: TerminalCaller, id: string, allowAdminClose=false): Promise<{ p: Principal; entry: Entry }> {
    let p:Principal;
    try{p=await this.authenticate(caller);}catch(error){const entry=this.sessions.get(id);if(entry?.creator.tokenHash===caller.tokenHash)this.end(entry,'unknown','TERMINAL_ACCESS_REVOKED');throw error;}
    const entry = this.entry(p, id);
    if(!this.owned(p,entry)&&!(allowAdminClose&&p.admin))return fail('TERMINAL_OWNER_REQUIRED','Only the creator may access this terminal',403);
    if(!this.owned(p,entry)){await this.boundResources(p,entry);return{p,entry};}
    try{await this.boundResources(p, entry);await this.authority(entry);}catch(error){this.end(entry,'unknown','TERMINAL_ACCESS_REVOKED');throw error;}
    this.running(); this.sweep();
    if (!this.sessions.has(id)) fail('NOT_FOUND', 'Terminal session expired', 404);
    return { p, entry };
  }
  private owned(p: Principal, entry: Entry): boolean { return p.ownerId === entry.creator.principal.ownerId && p.subjectId === entry.creator.principal.subjectId; }

  open(caller: TerminalCaller, value: TerminalOpenInput): Promise<TerminalSession> {
    return this.serial(async () => {
      const input = TerminalOpenInputSchema.parse(value), p = await this.authenticate(caller);
      const binding = await this.resources(p, input);
      this.running(); this.sweep();
      for (const entry of this.sessions.values()) {
        if (this.owned(p, entry) && entry.request.requestId === input.requestId) {
          if (JSON.stringify(entry.request) !== JSON.stringify(input)) fail('TERMINAL_REQUEST_CONFLICT', 'Terminal request identity names different work');
          await this.authority(entry); return copy(entry.session);
        }
      }
      if(this.sessions.size>=TERMINAL_LIMITS.maxSessions){const old=[...this.sessions].find(([,e])=>done(e));if(old)this.sessions.delete(old[0]);}
      if (this.sessions.size >= TERMINAL_LIMITS.maxSessions) fail('TERMINAL_SESSION_LIMIT', 'Terminal session capacity is exhausted', 429);
      if (input.mode === 'control' && [...this.sessions.values()].some(e => !done(e) && e.session.mode === 'control' && e.creator.principal.ownerId === p.ownerId && e.session.sourceId === binding.sourceId && e.nativeTargetId === binding.nativeTargetId)) fail('TERMINAL_CONTROL_BUSY', 'This native target already has a controller');
      const session: TerminalSession = { id: randomUUID(), projectId: input.projectId, threadId: input.threadId, targetId: input.targetId, sourceId: binding.sourceId, mode: input.mode, state: 'opening', cols: input.cols, rows: input.rows, cursor: 0 };
      const time = this.now();
      this.sessions.set(session.id, { session, request: input, creator: { tokenHash: caller.tokenHash, principal: copy(p) }, nativeTargetId: binding.nativeTargetId, created: time, viewerAt: time, connectorAt: time, frames: [], frameBytes: 0, viewed: 0, commands: [], commandBytes: 0, nextCommand: 1, delivered: 0, commandIds: new Map() });
      return copy(session);
    });
  }
  read(caller: TerminalCaller, id: string, after = 0): Promise<TerminalPage> {
    return this.serial(async () => {
      if (!Number.isSafeInteger(after) || after < 0) fail('INVALID_INPUT', 'Terminal frame cursor must be a nonnegative safe integer', 400);
      const { entry,p } = await this.viewer(caller, id);if(!this.owned(p,entry))fail('TERMINAL_OWNER_REQUIRED','Only the creator may view this terminal',403);entry.viewerAt = this.now();entry.viewed=Math.max(entry.viewed,after);
      const first = entry.frames[0]?.seq;
      if (entry.session.state!=='unknown' && (after > entry.session.cursor || (first !== undefined && after < first - 1))){this.end(entry, 'unknown', 'TERMINAL_FRAME_LAG');fail('TERMINAL_FRAME_LAG','Terminal reader fell behind; reopen explicitly');}
      const available = entry.frames.filter(frame => frame.seq > after), frames: TerminalFrame[] = []; let size = 0;
      for (const frame of available) {
        const next = terminalFrameBytes(frame.bytes); if (size + next > TERMINAL_LIMITS.maxFrameBytes) break;
        frames.push(frame); size += next;
      }
      return { session: copy(entry.session), frames: copy(frames), hasMore: available.length > frames.length };
    });
  }
  input(caller: TerminalCaller, id: string, value: TerminalInput): Promise<TerminalSession> {
    return this.serial(async () => {
      const input = TerminalInputSchema.parse(value), { p, entry } = await this.viewer(caller, id);
      if (!this.owned(p, entry)) fail('TERMINAL_OWNER_REQUIRED', 'Only the creating subject may control this terminal', 403);
      if (entry.session.mode !== 'control') fail('TERMINAL_CONTROL_REQUIRED', 'Observation sessions do not accept input');
      const fingerprint = JSON.stringify(input), previous = entry.commandIds.get(input.commandId);
      if (previous !== undefined) {
        this.end(entry,'unknown','TERMINAL_COMMAND_UNCERTAIN');fail('TERMINAL_COMMAND_UNCERTAIN','Terminal input identity was repeated; inspect before reopening');
      }
      if (entry.session.state !== 'active') fail('TERMINAL_NOT_ACTIVE', 'Terminal input requires an active session');
      const bytes = 'text' in input ? Buffer.byteLength(input.text) : 0;
      if (entry.commands.length >= TERMINAL_LIMITS.maxCommands || entry.commandBytes + bytes > TERMINAL_LIMITS.maxInputBytes || entry.commandIds.size >= 4096) {
        this.end(entry, 'unknown', 'TERMINAL_INPUT_OVERFLOW'); fail('TERMINAL_INPUT_OVERFLOW', 'Terminal input exceeded the bounded queue');
      }
      const seq = entry.nextCommand++;
      const command: TerminalCommand = 'text' in input ? { seq, type: 'input', text: input.text } : { seq, type: 'resize', cols: input.cols, rows: input.rows };
      entry.commands.push(command); entry.commandBytes += bytes; entry.commandIds.set(input.commandId, fingerprint); entry.viewerAt = this.now();
      return copy(entry.session);
    });
  }
  close(caller: TerminalCaller, id: string): Promise<TerminalSession> {
    return this.serial(async () => {
      const { p, entry } = await this.viewer(caller, id,true);
      if (!this.owned(p, entry) && !p.admin) fail('FORBIDDEN', 'Only the creator or an administrator may release this terminal', 403);
      this.end(entry, 'closed'); return copy(entry.session);
    });
  }
  claim(caller: TerminalCaller, sourceId: string): Promise<TerminalTask | null> {
    return this.serial(async () => {
      const p = await this.authenticate(caller);
      if (p.subjectId !== sourceId) fail('FORBIDDEN', 'Connector credential must name this source', 403);
      const source = await this.ancestry(p, sourceId);
      if (source.kind !== 'source' || source.ownerId !== p.ownerId || !source.enabled || source.config.removed === true) fail('FORBIDDEN', 'Enabled terminal source required', 403);
      for (const entry of this.sessions.values()) {
        if (entry.creator.principal.ownerId !== p.ownerId || entry.session.sourceId !== sourceId || entry.lease || done(entry) || !p.projectIds.includes(entry.session.projectId)) continue;
        try { await this.authority(entry); } catch (error) { if (error instanceof AppError && error.code === 'TERMINAL_ACCESS_REVOKED') continue; throw error; }
        await this.boundResources(p, entry, true);
        this.running(); this.sweep(); if (done(entry) || !this.sessions.has(entry.session.id)) continue;
        entry.connector = { tokenHash: caller.tokenHash, principal: copy(p) }; entry.lease = randomBytes(32).toString('base64url'); entry.connectorAt = this.now();
        return { session: copy(entry.session), nativeTargetId: entry.nativeTargetId, lease: entry.lease, after: entry.session.cursor };
      }
      return null;
    });
  }
  exchange(caller: TerminalCaller, sourceId: string, id: string, value: TerminalExchange): Promise<TerminalExchangeResult> {
    return this.serial(async () => {
      const input = TerminalExchangeSchema.parse(value), p = await this.authenticate(caller), entry = this.entry(p, id);
      if (p.subjectId !== sourceId || sourceId !== entry.session.sourceId || !entry.connector || caller.tokenHash !== entry.connector.tokenHash || !sameIdentity(p, entry.connector.principal) || !entry.lease || input.lease.length !== entry.lease.length || !timingSafeEqual(Buffer.from(input.lease), Buffer.from(entry.lease))) fail('TERMINAL_LEASE_INVALID', 'Terminal lease is not owned by this connector', 403);
      await this.boundResources(p, entry, true).catch(() => { this.end(entry, 'unknown', 'TERMINAL_ACCESS_REVOKED'); fail('TERMINAL_ACCESS_REVOKED', 'Terminal resource is no longer authorized', 403); });
      await this.authority(entry); this.running(); this.sweep();
      if (done(entry)) return { commands: [], closed: true };
      entry.connectorAt = this.now();
      if (input.afterCommand !== entry.delivered) { this.end(entry, 'unknown', 'TERMINAL_COMMAND_UNCERTAIN');fail('TERMINAL_COMMAND_UNCERTAIN','Connector command delivery is uncertain'); }
      if (input.error !== undefined) { this.end(entry, 'unknown', 'TERMINAL_CONNECTOR_FAILED'); return { commands: [], closed: true }; }
      if (input.closed) {
        this.end(entry, entry.commands.length ? 'unknown' : 'closed', entry.commands.length ? 'TERMINAL_INPUT_UNCERTAIN' : undefined);
        return { commands: [], closed: true };
      }
      // Validate the entire batch before admitting any of it or releasing commands.
      let cursor = entry.session.cursor;
      for (const frame of input.frames) {
        if (frame.seq !== cursor + 1 || (cursor === 0 && !frame.full)) { this.end(entry, 'unknown', 'TERMINAL_FRAME_GAP');fail('TERMINAL_FRAME_GAP','Terminal frame sequence is incomplete'); }
        cursor = frame.seq;
      }
      if(entry.frames.length+input.frames.length>TERMINAL_LIMITS.maxFrames&&entry.frames[0]!.seq>entry.viewed){this.end(entry,'unknown','TERMINAL_FRAME_LAG');fail('TERMINAL_FRAME_LAG','Terminal viewer cannot keep up');}
      for (const frame of input.frames) {
        entry.frames.push(copy(frame)); entry.frameBytes += terminalFrameBytes(frame.bytes); entry.session.cursor = frame.seq;
        entry.session.cols = frame.width; entry.session.rows = frame.height; entry.session.state = 'active';
        while (entry.frames.length > TERMINAL_LIMITS.maxFrames || entry.frameBytes > TERMINAL_LIMITS.maxRingBytes) entry.frameBytes -= terminalFrameBytes(entry.frames.shift()!.bytes);
      }
      const commands = entry.commands; entry.commands = []; entry.commandBytes = 0;
      if (commands.length) entry.delivered = commands[commands.length - 1]!.seq;
      return { commands: copy(commands), closed: false };
    });
  }
  /** Called by the server lifecycle; requests also apply deadlines before access. */
  sweep(): void {
    const time = this.now();
    for (const [id, entry] of this.sessions) {
      if (time - entry.created >= TERMINAL_LIMITS.ttlMs) this.end(entry, 'unknown', 'TERMINAL_EXPIRED');
      else if (!done(entry) && time - entry.viewerAt >= TERMINAL_LIMITS.idleMs) this.end(entry, 'unknown', 'TERMINAL_VIEWER_IDLE');
      else if (!done(entry) && entry.connector && time - entry.connectorAt >= TERMINAL_LIMITS.heartbeatMs) this.end(entry, 'unknown', 'TERMINAL_HEARTBEAT_LOST');
    }
  }
  stop(): void { for (const entry of this.sessions.values()) this.end(entry, 'unknown', 'TERMINAL_STOPPED'); this.sessions.clear(); this.stopped = true; }
}
