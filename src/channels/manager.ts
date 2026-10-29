import type { Resource } from '../contracts/index.js';
import { TelegramTransport } from './telegram.js';
import { WeixinTransport } from './weixin.js';
import { ChannelError, type ChannelConfig, type ChannelDependencies, type ChannelStatus, type ChannelTransport, type PollResult, type SendOutcome, type SendRequest, type TelegramOptions, type WeixinOptions } from './types.js';

export interface ChannelManagerOptions { telegram?: TelegramOptions; weixin?: WeixinOptions; }
export function channelConfigFromResource(resource: Resource): ChannelConfig {
  if (resource.kind !== 'social') throw new ChannelError('INVALID_CONFIG', 'Social resource required');
  const config = resource.config;
  const string = (key: string) => {
    const value = config[key];
    if (typeof value !== 'string' || !value.trim()) throw new ChannelError('INVALID_CONFIG', `Social configuration requires ${key}`);
    return value;
  };
  if (config.outboundEnabled !== undefined && typeof config.outboundEnabled !== 'boolean') throw new ChannelError('INVALID_CONFIG', 'outboundEnabled must be a boolean');
  const common = { connectionId: resource.id, credentialRef: string('credentialRef'), enabled: resource.enabled && config.removed !== true, outboundEnabled: config.outboundEnabled === true };
  if (config.platform === 'telegram') {
    if (config.intake !== undefined && config.intake !== 'polling' && config.intake !== 'webhook') throw new ChannelError('INVALID_CONFIG', 'Invalid Telegram intake');
    return { ...common, platform: 'telegram', intake: config.intake ?? 'polling', ...(config.intake === 'webhook' ? { webhookSecretRef: string('webhookSecretRef') } : {}) };
  }
  if (config.platform === 'wechat') return { ...common, platform: 'wechat', accountId: string('accountId'), baseUrl: string('baseUrl'), appId: string('appId'), clientVersion: string('clientVersion') };
  throw new ChannelError('INVALID_CONFIG', 'Unsupported social platform');
}

/** Transport supervisor only. The injected application service owns grants,
 * transactional intake, model execution and durable outbound delivery records. */
export class ChannelManager {
  private channels = new Map<string, { config: ChannelConfig; transport: ChannelTransport }>();
  private unavailable = new Map<string, ChannelStatus>();
  private operation: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: ChannelDependencies, private readonly options: ChannelManagerOptions = {}) {
    if (!deps.state || !deps.secrets || typeof deps.authorize !== 'function' || typeof deps.admit !== 'function') throw new ChannelError('INVALID_DEPENDENCIES', 'Durable state, protected secrets, authorization and admission are required');
  }
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.operation.then(operation, operation); this.operation = pending.catch(() => undefined); return pending;
  }
  configure(config: ChannelConfig, start: { poll?: boolean } = {}): Promise<ChannelStatus> {
    return this.serialize(() => this.configureOne(config, start));
  }
  private async configureOne(config: ChannelConfig, start: { poll?: boolean }): Promise<ChannelStatus> {
    if (!config.connectionId || !config.credentialRef || typeof config.enabled !== 'boolean' || (config.outboundEnabled !== undefined && typeof config.outboundEnabled !== 'boolean')) throw new ChannelError('INVALID_CONFIG', 'Invalid channel configuration');
    const normalized = { ...config, outboundEnabled: config.outboundEnabled === true };
    const previous = this.channels.get(config.connectionId);
    if (previous) await previous.transport.stop();
    const transport = normalized.platform === 'telegram' ? new TelegramTransport(normalized, this.deps, this.options.telegram) : normalized.platform === 'wechat' ? new WeixinTransport(normalized, this.deps, this.options.weixin) : undefined;
    if (!transport) throw new ChannelError('INVALID_CONFIG', 'Unsupported social platform');
    this.unavailable.delete(normalized.connectionId);
    this.channels.set(normalized.connectionId, { config: normalized, transport });
    await transport.start(start); return transport.status();
  }
  /** Reconcile a complete, already authorized list of social resources. Missing
   * or disabled connections stop before return; unchanged active ones keep cursors. */
  reconcile(resources: Resource[], start: { poll?: boolean } = {}): Promise<ChannelStatus[]> {
    return this.serialize(async () => {
      // Canonical bindSocial also creates social-kind conversation binding rows.
      // Those rows route through a connection; they are not account receivers.
      const connections = resources.filter(resource => resource.kind === 'social' && resource.config.connectionId === undefined);
      if (new Set(connections.map(resource => resource.id)).size !== connections.length) throw new ChannelError('INVALID_CONFIG', 'Duplicate social connection');
      const wanted = new Map(connections.map(resource => [resource.id, resource]));
      for (const [id, channel] of this.channels) {
        if (!wanted.has(id)) { await channel.transport.stop(); this.channels.delete(id); }
      }
      for (const id of this.unavailable.keys()) if (!wanted.has(id)) this.unavailable.delete(id);
      for (const resource of connections) {
        // Unpaired disabled accounts need no credentials or complete account config.
        if (!resource.enabled || resource.config.removed === true) {
          await this.unavailableOne(resource, 'disabled'); continue;
        }
        let config: ChannelConfig;
        try { config = channelConfigFromResource(resource); }
        catch { await this.unavailableOne(resource, 'degraded'); continue; }
        const prior = this.channels.get(config.connectionId);
        if (prior && JSON.stringify(prior.config) === JSON.stringify(config)) {
          const state = prior.transport.status().state;
          if (prior.transport.isActive() || state === 'connecting' || state === 'reconnect_required') continue;
        }
        try { await this.configureOne(config, start); }
        catch { /* Transport retains a safe status; independent connections proceed. */ }
      }
      return this.status();
    });
  }
  private async unavailableOne(resource: Resource, state: 'disabled' | 'degraded'): Promise<void> {
    const prior = this.channels.get(resource.id);
    const previousStatus = prior?.transport.status() ?? this.unavailable.get(resource.id);
    if (prior) { await prior.transport.stop(); this.channels.delete(resource.id); }
    const platform = resource.config.platform === 'telegram' || resource.config.platform === 'wechat' ? resource.config.platform : previousStatus?.platform;
    // Unknown platforms cannot be represented by the canonical social status.
    if (!platform) { this.unavailable.delete(resource.id); return; }
    this.unavailable.set(resource.id, { connectionId: resource.id, platform, state, capabilities: [], ...(state === 'degraded' ? { code: 'INVALID_CONFIG' } : {}) });
  }
  disable(connectionId: string): Promise<void> {
    return this.serialize(async () => {
      const channel = this.channels.get(connectionId); if (channel) { await channel.transport.stop(); channel.config.enabled = false; }
      const status = this.unavailable.get(connectionId); if (status) { status.state = 'disabled'; delete status.code; }
    });
  }
  remove(connectionId: string): Promise<void> {
    return this.serialize(async () => { const channel = this.channels.get(connectionId); if (channel) await channel.transport.stop(); this.channels.delete(connectionId); this.unavailable.delete(connectionId); });
  }
  stop(): Promise<void> { return this.serialize(async () => {
    await Promise.all([...this.channels.values()].map(channel => channel.transport.stop()));
    for (const status of this.unavailable.values()) { status.state = 'disabled'; delete status.code; }
  }); }
  status(): ChannelStatus[] { return [...this.channels.values()].map(channel => channel.transport.status()).concat([...this.unavailable.values()].map(status => ({ ...status, capabilities: [...status.capabilities] }))); }
  async pollOnce(connectionId: string): Promise<PollResult> {
    const channel = this.channels.get(connectionId);
    if (!channel) throw new ChannelError('CHANNEL_DISABLED', 'Channel unavailable');
    return channel.transport.pollOnce();
  }
  async send(connectionId: string, request: SendRequest): Promise<SendOutcome> {
    const channel = this.channels.get(connectionId);
    return channel ? channel.transport.send(request) : { state: 'failed', externalIds: [], code: 'CHANNEL_DISABLED' };
  }
  async acceptTelegramWebhook(connectionId: string, secret: string | undefined, update: unknown): Promise<{ status: number; code?: string; result?: PollResult }> {
    const channel = this.channels.get(connectionId);
    return channel?.transport instanceof TelegramTransport ? channel.transport.acceptWebhook(secret, update) : { status: 503, code: 'CHANNEL_DISABLED' };
  }
}
