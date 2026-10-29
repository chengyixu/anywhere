import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { SocialInputSchema, type SocialInput } from '../contracts/index.js';
import type { ChannelDependencies, ChannelStatus, ConnectionConfig, PollCheckpoint, PollResult, SendOutcome } from './types.js';
import { ChannelError } from './types.js';

export abstract class ChannelLifecycle {
  readonly connectionId: string;
  protected readonly holder = randomUUID();
  protected key = '';
  protected active = false;
  protected controller = new AbortController();
  protected checkpoint: PollCheckpoint | null = null;
  protected view: ChannelStatus;
  private pollInFlight?: Promise<PollResult>;
  private loop?: Promise<void>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private renewing?: Promise<void>;
  private sends = new Set<Promise<SendOutcome>>();
  private stopping?: Promise<void>;
  protected readonly leaseMs = 120_000;
  constructor(protected readonly config: ConnectionConfig, protected readonly deps: ChannelDependencies, platform: ChannelStatus['platform'], capabilities: string[]) {
    this.connectionId = config.connectionId;
    this.view = { connectionId: this.connectionId, platform, state: 'disabled', capabilities };
  }
  status(): ChannelStatus { return { ...this.view, capabilities: [...this.view.capabilities] }; }
  isActive(): boolean { return this.active && !this.controller.signal.aborted; }
  protected beginStart(): boolean {
    if (this.config.enabled !== true) return false;
    if (this.stopping || this.active || this.view.state === 'connecting' || this.loop || this.pollInFlight) throw new ChannelError('CHANNEL_ALREADY_STARTED', 'Stop the channel before restarting it');
    this.controller = new AbortController(); this.view.state = 'connecting'; delete this.view.code;
    return true;
  }
  protected async activate(accountId: string, poll: boolean): Promise<void> {
    this.key = `${this.view.platform}:${accountId}`;
    if (this.controller.signal.aborted) throw new ChannelError('CHANNEL_DISABLED', 'Channel disabled');
    if (!await this.deps.state.confirmIdentity(this.connectionId, this.key)) throw new ChannelError('ACCOUNT_IDENTITY_CHANGED', 'Confirmed account identity changed; reconnect required', true);
    if (!await this.deps.state.acquireLease(this.key, this.holder, this.leaseMs)) throw new ChannelError('ACCOUNT_LEASE_HELD', 'Another receiver holds the account lease');
    try {
      this.checkpoint = await this.deps.state.loadCheckpoint(this.key);
      if (this.controller.signal.aborted) throw new ChannelError('CHANNEL_DISABLED', 'Channel disabled');
    } catch (error) {
      await this.deps.state.releaseLease(this.key, this.holder);
      throw error instanceof ChannelError ? error : new ChannelError('STATE_UNAVAILABLE', 'Channel state unavailable');
    }
    this.active = true; this.view.accountId = accountId; this.view.state = 'ready';
    this.view.lastEventAt = this.checkpoint?.lastEventAt;
    // Keep the receiver fenced while a long media/intake operation is pending.
    this.heartbeat = setInterval(() => {
      if (!this.renewing && this.active) {
        this.renewing = this.requireLease().catch(error => { this.fail(error); }).finally(() => { this.renewing = undefined; });
      }
    }, this.leaseMs / 3);
    this.heartbeat.unref();
    if (poll) this.loop = this.receiveLoop();
  }
  protected fail(error: unknown): ChannelError {
    const safe = error instanceof ChannelError ? error : new ChannelError('CHANNEL_UNAVAILABLE', 'Channel unavailable');
    this.view.code = safe.code; this.view.state = safe.reconnect ? 'reconnect_required' : 'degraded';
    if (safe.reconnect) { this.active = false; this.controller.abort(); }
    if (!this.active) { clearInterval(this.heartbeat); this.heartbeat = undefined; }
    return safe;
  }
  protected async requireLease(): Promise<void> {
    if (!this.active || this.controller.signal.aborted) throw new ChannelError('CHANNEL_DISABLED', 'Channel disabled');
    let renewed = false;
    try { renewed = await this.deps.state.renewLease(this.key, this.holder, this.leaseMs); }
    catch { this.active = false; this.controller.abort(); throw this.fail(new ChannelError('STATE_UNAVAILABLE', 'Channel lease state unavailable')); }
    if (!renewed) {
      this.active = false; this.controller.abort(); throw this.fail(new ChannelError('ACCOUNT_LEASE_LOST', 'Account lease lost'));
    }
    if (!this.active || this.controller.signal.aborted) throw new ChannelError('CHANNEL_DISABLED', 'Channel disabled');
  }
  protected async commit(cursor: string, event = false): Promise<void> {
    await this.requireLease();
    const checkpoint: PollCheckpoint = { cursor, lastEventAt: event ? Date.now() : this.checkpoint?.lastEventAt };
    try { await this.deps.state.commitCheckpoint(this.key, this.holder, checkpoint); }
    catch { throw new ChannelError('CHECKPOINT_UNAVAILABLE', 'Intake checkpoint unavailable'); }
    this.checkpoint = checkpoint; this.view.lastEventAt = checkpoint.lastEventAt;
  }
  protected async admit(input: SocialInput, result: PollResult): Promise<void> {
    const parsed = SocialInputSchema.safeParse(input);
    if (!parsed.success) { result.unsupported++; this.view.code = 'UNSUPPORTED_INPUT'; return; }
    await this.requireLease();
    try {
      const admission = await this.deps.admit(parsed.data);
      if (admission.duplicate) result.duplicate++; else result.admitted++;
    } catch (error) {
      if(error&&typeof error==='object'&&'code'in error&&error.code==='SOCIAL_EVENT_REBOUND'){result.duplicate++;return;}
      throw new ChannelError('INTAKE_UNAVAILABLE', 'Durable intake unavailable');
    }
  }
  async pollOnce(): Promise<PollResult> {
    if (this.pollInFlight) throw new ChannelError('POLL_IN_PROGRESS', 'A poll is already in progress');
    const task = this.pollGuarded(); this.pollInFlight = task;
    try { return await task; } finally { this.pollInFlight = undefined; }
  }
  private async pollGuarded(): Promise<PollResult> {
    try {
      await this.requireLease(); const result = await this.receive();
      if (this.active) { this.view.state = 'ready'; if (!result.unsupported) delete this.view.code; }
      return result;
    } catch (error) { throw this.fail(error); }
  }
  protected abstract receive(): Promise<PollResult>;
  private async receiveLoop(): Promise<void> {
    try {
      while (this.active && !this.controller.signal.aborted) {
        let delay = 250;
        try { await this.pollOnce(); }
        catch (error) { delay = Math.max(1000, (error instanceof ChannelError ? error.retryAfterSeconds ?? 0 : 0) * 1000); }
        if (this.active) await pause(delay, undefined, { signal: this.controller.signal }).catch(() => undefined);
      }
    } finally { await this.deps.state.releaseLease(this.key, this.holder).catch(() => { this.view.code = 'STATE_UNAVAILABLE'; }); }
  }
  protected trackSend(operation: () => Promise<SendOutcome>): Promise<SendOutcome> {
    const task = operation(); this.sends.add(task);
    void task.finally(() => this.sends.delete(task)).catch(() => undefined);
    return task;
  }
  /** Protocol-specific intake must settle before the account lease is released. */
  protected async drainIntake(): Promise<void> {}
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const task = this.stopGuarded().finally(() => { this.stopping = undefined; });
    this.stopping = task; return task;
  }
  private async stopGuarded(): Promise<void> {
    this.active = false; this.controller.abort();
    clearInterval(this.heartbeat); this.heartbeat = undefined;
    await this.renewing; await this.pollInFlight?.catch(() => undefined); await this.loop; this.loop = undefined;
    await this.drainIntake(); await Promise.allSettled([...this.sends]);
    if (this.key) await this.deps.state.releaseLease(this.key, this.holder);
    this.view.state = 'disabled'; delete this.view.code;
  }
  protected disabledSend(): SendOutcome { return { state: 'failed', externalIds: [], code: 'CHANNEL_DISABLED' }; }
}

/** Preserve every code point and whitespace character in plain text. */
export function splitText(text: string, limit: number): string[] {
  if (!text.trim() || text.length > 100_000) throw new ChannelError('INVALID_TEXT', 'Text is empty or exceeds the input limit');
  const result: string[] = [];
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + limit, text.length);
    const prior = text.charCodeAt(end - 1);
    if (end < text.length && prior >= 0xd800 && prior <= 0xdbff) end--;
    result.push(text.slice(offset, end)); offset = end;
  }
  return result;
}
export function emptyPoll(): PollResult { return { admitted: 0, duplicate: 0, denied: 0, unsupported: 0 }; }
