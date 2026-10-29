import { timingSafeEqual } from 'node:crypto';
import { Api, GrammyError, type ApiClientOptions } from 'grammy';
import type { Update } from 'grammy/types';
import type { SocialInput } from '../contracts/index.js';
import { ChannelLifecycle, emptyPoll, splitText } from './lifecycle.js';
import { ChannelError, type ChannelDependencies, type PollResult, type SendOutcome, type SendRequest, type SocialRoute, type TelegramConfig, type TelegramOptions } from './types.js';

export function chunkTelegramText(text: string): string[] { return splitText(text, 4096); }
const WEEK = 7 * 86400_000;
function numericId(value: unknown, positive = false): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || (positive && value < 0)) throw new ChannelError('INVALID_TELEGRAM_ID', 'Invalid Telegram identifier');
  return String(value);
}
function topicParameters(request: SendRequest): { message_thread_id?: number; direct_messages_topic_id?: number } {
  if (!request.topicId && !request.topicKind) return {};
  if (!request.topicId || !/^\d+$/.test(request.topicId) || !Number.isSafeInteger(Number(request.topicId))) throw new ChannelError('INVALID_TOPIC', 'Invalid Telegram topic');
  if (request.topicKind === 'message_thread') return { message_thread_id: Number(request.topicId) };
  if (request.topicKind === 'direct_messages_topic') return { direct_messages_topic_id: Number(request.topicId) };
  throw new ChannelError('INVALID_TOPIC', 'Unsupported Telegram topic');
}
function apiError(error: unknown): ChannelError {
  if (error instanceof ChannelError) return error;
  if (error instanceof GrammyError) return new ChannelError(`TELEGRAM_${error.error_code}`, 'Telegram request rejected', error.error_code === 401, error.parameters.retry_after);
  return new ChannelError('TELEGRAM_UNAVAILABLE', 'Telegram unavailable');
}

/** Use grammY's typed API only. The durable receiver owns getUpdates offsets;
 * Bot.start() would acknowledge updates independently of Anywhere admission. */
export class TelegramTransport extends ChannelLifecycle {
  private api?: Api;
  private webhookSecret?: string;
  private webhookInFlight?: Promise<{ status: number; code?: string; result?: PollResult }>;
  constructor(private readonly telegramConfig: TelegramConfig, deps: ChannelDependencies, private readonly options: TelegramOptions = {}) {
    super(telegramConfig, deps, 'telegram', ['text.receive', 'text.send', 'groups', 'topics', ...(deps.media?.telegram ? ['media.extract'] : [])]);
  }
  async start(options: { poll?: boolean } = {}): Promise<void> {
    if (!this.beginStart()) return;
    try {
      const token = await this.deps.secrets.resolve(this.config.credentialRef);
      if (!token?.trim()) throw new ChannelError('CREDENTIAL_UNAVAILABLE', 'Telegram credential unavailable');
      const timeout = this.options.pollTimeoutSeconds ?? 30;
      if (!Number.isInteger(timeout) || timeout < 0 || timeout > 50) throw new ChannelError('INVALID_CONFIG', 'Invalid Telegram polling timeout');
      // grammY's Node declarations use node-fetch/abort-controller shims; Node
      // 24 implements the same request and cancellation protocols natively.
      const fetcher = this.options.fetch as unknown as ApiClientOptions['fetch'];
      this.api = new Api(token, { apiRoot: this.options.apiRoot, fetch: fetcher, timeoutSeconds: Math.max(15, timeout + 10), baseFetchConfig: { redirect: 'error' } });
      if (this.telegramConfig.intake === 'webhook') {
        const ref = this.telegramConfig.webhookSecretRef;
        this.webhookSecret = ref ? await this.deps.secrets.resolve(ref) ?? undefined : undefined;
        if (!this.webhookSecret) throw new ChannelError('CREDENTIAL_UNAVAILABLE', 'Telegram webhook secret unavailable');
      }
      const identity = await this.api.getMe(this.apiSignal());
      await this.activate(numericId(identity.id, true), this.telegramConfig.intake !== 'webhook' && options.poll !== false);
    } catch (error) { throw this.fail(apiError(error)); }
  }
  private apiSignal(): NonNullable<Parameters<Api['getMe']>[0]> {
    return this.controller.signal as unknown as NonNullable<Parameters<Api['getMe']>[0]>;
  }
  protected async receive(): Promise<PollResult> {
    if (this.telegramConfig.intake === 'webhook') throw new ChannelError('WEBHOOK_MODE', 'Polling is disabled in webhook mode');
    const result = emptyPoll();
    const stale = this.checkpoint?.lastEventAt !== undefined && Date.now() - this.checkpoint.lastEventAt >= WEEK;
    let offset = stale ? undefined : this.checkpoint?.cursor;
    if (offset !== undefined && (!/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset)))) throw new ChannelError('INVALID_CHECKPOINT', 'Invalid Telegram checkpoint');
    let updates: Update[];
    try { updates = await this.api!.getUpdates({ offset: offset === undefined ? undefined : Number(offset), timeout: this.options.pollTimeoutSeconds ?? 30, allowed_updates: ['message'], limit: 100 }, this.apiSignal()); }
    catch (error) { throw apiError(error); }
    if (!Array.isArray(updates)) throw new ChannelError('INVALID_RESPONSE', 'Invalid Telegram updates');
    for (const update of updates) {
      const id = numericId(update.update_id, true);
      if (Number(id) >= Number.MAX_SAFE_INTEGER) throw new ChannelError('INVALID_TELEGRAM_ID', 'Invalid Telegram identifier');
      if (offset !== undefined && Number(id) < Number(offset)) continue;
      await this.processUpdate(update, result);
      // A failed admission never reaches this write or the next getUpdates ack.
      offset = String(Number(id) + 1); await this.commit(offset, true);
    }
    if (stale && !updates.length) await this.commit('0');
    return result;
  }
  private async processUpdate(update: Update, result: PollResult): Promise<void> {
    const message = update.message;
    if (!message || !message.chat || !message.from || message.from.is_bot || message.sender_chat) { result.unsupported++; return; }
    const route: SocialRoute = { connectionId: this.connectionId, platform: 'telegram', senderId: numericId(message.from.id, true), chatId: numericId(message.chat.id) };
    if (message.direct_messages_topic) { route.topicId = numericId(message.direct_messages_topic.topic_id, true); route.topicKind = 'direct_messages_topic'; }
    else if (message.message_thread_id !== undefined) { route.topicId = numericId(message.message_thread_id, true); route.topicKind = 'message_thread'; }
    if (!await this.deps.authorize(route)) { result.denied++; return; }
    await this.requireLease();
    if (!Number.isFinite(message.date)) { result.unsupported++; return; }
    const occurredAt = new Date(message.date * 1000);
    if (!Number.isFinite(occurredAt.getTime())) { result.unsupported++; return; }
    const eventId = numericId(update.update_id, true); const messageId = numericId(message.message_id, true);
    let text = typeof message.text === 'string' ? message.text : typeof message.caption === 'string' ? message.caption : '';
    let attachmentIds: string[] | undefined;
    const media = !!(message.photo || message.document || message.video || message.audio || message.voice || message.video_note || message.sticker || message.animation);
    if (media) {
      if (this.deps.media?.telegram) {
        try {
          const extracted = await this.deps.media.telegram(update, this.api!, this.controller.signal, { route, eventId, messageId });
          text = [text, typeof extracted === 'string' ? extracted : extracted.text].filter(Boolean).join('\n');
          if (typeof extracted !== 'string' && extracted.attachmentIds.length) attachmentIds = extracted.attachmentIds;
        } catch { throw new ChannelError('MEDIA_UNAVAILABLE', 'Telegram media extraction unavailable'); }
      } else {
        result.unsupported++; this.view.code = 'MEDIA_UNSUPPORTED';
        text = [text, '[Telegram media omitted: original file retrieval is unavailable.]'].filter(Boolean).join('\n');
      }
    }
    if (!text.trim() && attachmentIds?.length) text = 'Please consider the attached file.';
    if (!text.trim()) { if (!media) result.unsupported++; return; }
    if (!await this.deps.authorize(route)) { result.denied++; return; }
    const input: SocialInput = { ...route, eventId, messageId, text, ...(attachmentIds ? { attachmentIds } : {}), occurredAt: occurredAt.toISOString(), replyState: { accountId: this.view.accountId } };
    await this.admit(input, result);
  }
  async acceptWebhook(secret: string | undefined, update: unknown): Promise<{ status: number; code?: string; result?: PollResult }> {
    if (!this.active || this.telegramConfig.intake !== 'webhook') return { status: 503, code: 'CHANNEL_DISABLED' };
    const expected = Buffer.from(this.webhookSecret ?? ''); const supplied = Buffer.from(secret ?? '');
    if (!expected.length || expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return { status: 401, code: 'WEBHOOK_SECRET_INVALID' };
    if (!update || typeof update !== 'object' || !Number.isSafeInteger((update as Update).update_id) || (update as Update).update_id < 0) return { status: 400, code: 'INVALID_UPDATE' };
    // Do not compare webhook IDs with a cursor: Telegram can deliver out of order.
    // Durable admission deduplicates; one serialized intake per receiver.
    if (this.webhookInFlight) return { status: 503, code: 'INTAKE_BUSY' };
    const task = (async () => {
      try { await this.requireLease(); const result = emptyPoll(); await this.processUpdate(update as Update, result); return { status: 200, result }; }
      catch (error) { return { status: 503, code: this.fail(error).code }; }
    })();
    this.webhookInFlight = task;
    try { return await task; } finally { this.webhookInFlight = undefined; }
  }
  send(request: SendRequest): Promise<SendOutcome> { return this.trackSend(() => this.sendText(request)); }
  private async sendText(request: SendRequest): Promise<SendOutcome> {
    if (!this.active || this.config.outboundEnabled !== true) return this.disabledSend();
    const externalIds: string[] = [];
    let chunks: string[]; let topic: ReturnType<typeof topicParameters>;
    try {
      await this.requireLease();
      if (!/^\-?\d+$/.test(request.chatId) || !request.senderId || !request.deliveryId) throw new ChannelError('INVALID_TARGET', 'Invalid Telegram target');
      topic = topicParameters(request); chunks = chunkTelegramText(request.text);
      if (!await this.deps.authorize({ connectionId: this.connectionId, platform: 'telegram', senderId: request.senderId, chatId: request.chatId, topicId: request.topicId, topicKind: request.topicKind })) return { state: 'failed', externalIds, code: 'SENDER_DENIED' };
    } catch (error) { return { state: 'failed', externalIds, code: apiError(error).code }; }
    for (const text of chunks) {
      try { await this.requireLease(); }
      catch (error) { return { state: 'failed', externalIds, code: apiError(error).code }; }
      try {
        const sent = await this.api!.sendMessage(request.chatId, text, topic, this.apiSignal());
        externalIds.push(numericId(sent.message_id, true));
      } catch (error) {
        const safe = apiError(error);
        if (safe.reconnect) this.fail(safe);
        const knownRejection = error instanceof GrammyError && error.error_code >= 400 && error.error_code < 500;
        return { state: knownRejection ? 'failed' : 'unknown', externalIds, code: safe.code, ...(safe.retryAfterSeconds !== undefined ? { retryAfterSeconds: safe.retryAfterSeconds } : {}) };
      }
    }
    return { state: 'accepted', externalIds };
  }
  protected override async drainIntake(): Promise<void> { await this.webhookInFlight; }
  override async stop(): Promise<void> { await super.stop(); this.api = undefined; this.webhookSecret = undefined; }
}
