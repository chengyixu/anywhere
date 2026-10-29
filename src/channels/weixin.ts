import type { SocialInput } from '../contracts/index.js';
import { ChannelLifecycle, emptyPoll, splitText } from './lifecycle.js';
import { ChannelError, type ChannelDependencies, type PollResult, type SendOutcome, type SendRequest, type SocialRoute, type WeixinConfig, type WeixinOptions } from './types.js';
import { checkWeixinResult, trustedWeixinBaseUrl, WeixinProtocol, type WeixinMessage, type WeixinSendResponse, type WeixinUpdates } from './weixin-protocol.js';

export class WeixinTransport extends ChannelLifecycle {
  private protocol?: WeixinProtocol;
  private token?: string;
  private baseUrl = '';
  private pollTimeoutMs = 35_000;
  constructor(private readonly weixinConfig: WeixinConfig, deps: ChannelDependencies, private readonly options: WeixinOptions = {}) {
    super(weixinConfig, deps, 'wechat', ['text.receive', 'text.send', ...(deps.media?.weixin ? ['media.extract'] : [])]);
  }
  async start(options: { poll?: boolean } = {}): Promise<void> {
    if (!this.beginStart()) return;
    try {
      if (!this.weixinConfig.accountId.trim()) throw new ChannelError('INVALID_CONFIG', 'Weixin account ID required');
      this.baseUrl = trustedWeixinBaseUrl(this.weixinConfig.baseUrl, this.options.trustedHosts);
      this.protocol = new WeixinProtocol(this.weixinConfig, this.options);
      const token = await this.deps.secrets.resolve(this.config.credentialRef);
      if (!token?.trim()) throw new ChannelError('CREDENTIAL_UNAVAILABLE', 'Weixin credential unavailable');
      this.token = token;
      // iLink has no getMe endpoint. This identity is the trusted QR result (or
      // explicitly supplied account config); incoming recipients are checked too.
      await this.activate(this.weixinConfig.accountId, options.poll !== false);
    } catch (error) { this.token = undefined; throw this.fail(error); }
  }
  protected async receive(): Promise<PollResult> {
    const response = await this.protocol!.request<WeixinUpdates>(this.baseUrl, 'ilink/bot/getupdates', {
      body: { get_updates_buf: this.checkpoint?.cursor ?? '' }, token: this.token,
      signal: this.controller.signal, timeoutMs: this.pollTimeoutMs, metadata: true,
    });
    checkWeixinResult(response);
    if ((response.msgs !== undefined && !Array.isArray(response.msgs)) || (response.get_updates_buf !== undefined && typeof response.get_updates_buf !== 'string')) throw new ChannelError('INVALID_RESPONSE', 'Invalid Weixin updates response');
    const result = emptyPoll(); const seen = new Set<string>();
    for (const message of response.msgs ?? []) {
      if (message?.message_id && seen.has(message.message_id)) continue;
      await this.processMessage(message, result);
      if (message?.message_id) seen.add(message.message_id);
    }
    // Opaque server cursor, stored only after every permitted event is committed.
    if (response.get_updates_buf !== undefined) await this.commit(response.get_updates_buf, !!response.msgs?.length);
    if (response.longpolling_timeout_ms !== undefined) {
      const timeout = response.longpolling_timeout_ms;
      if (Number.isInteger(timeout) && timeout > 0 && timeout <= 50_000) this.pollTimeoutMs = timeout + 5_000;
    }
    return result;
  }
  private async processMessage(message: WeixinMessage, result: PollResult): Promise<void> {
    if (!message || typeof message !== 'object' || message.group_id || message.message_type !== 1 || message.message_state !== 2 || !message.message_id || typeof message.from_user_id !== 'string' || !message.from_user_id || message.to_user_id !== this.weixinConfig.accountId || !Array.isArray(message.item_list)) {
      result.unsupported++; this.view.code = 'UNSUPPORTED_INPUT'; return;
    }
    const route: SocialRoute = { connectionId: this.connectionId, platform: 'wechat', senderId: message.from_user_id, chatId: message.from_user_id };
    if (!await this.deps.authorize(route)) { result.denied++; return; }
    await this.requireLease();
    if (message.item_list.some(item => !item || typeof item !== 'object')) { result.unsupported++; this.view.code = 'UNSUPPORTED_INPUT'; return; }
    const date = new Date(message.create_time_ms ?? NaN);
    if (!Number.isFinite(date.getTime())) { result.unsupported++; return; }
    let text = message.item_list.filter(item => item.type === 1 && typeof item.text_item?.text === 'string').map(item => item.text_item!.text!).join('\n');
    const transcripts = message.item_list.filter(item => item.type === 3 && typeof item.voice_item?.text === 'string' && item.voice_item.text.trim()).map(item => `[WeChat provider voice transcript]\n${item.voice_item!.text}`);
    text = [text, ...transcripts].filter(Boolean).join('\n');
    let attachmentIds: string[] | undefined;
    const media = message.item_list.some(item => [2, 3, 4, 5].includes(item.type ?? 0));
    const other = message.item_list.some(item => ![1, 2, 3, 4, 5].includes(item.type ?? 0));
    if (media) {
      if (this.deps.media?.weixin) {
        try {
          const extracted = await this.deps.media.weixin(message, this.controller.signal, { route, eventId: message.message_id, messageId: message.message_id });
          text = [text, typeof extracted === 'string' ? extracted : extracted.text].filter(Boolean).join('\n');
          if (typeof extracted !== 'string' && extracted.attachmentIds.length) attachmentIds = extracted.attachmentIds;
        } catch { throw new ChannelError('MEDIA_UNAVAILABLE', 'Weixin media extraction unavailable'); }
      } else {
        result.unsupported++; this.view.code = 'MEDIA_UNSUPPORTED';
        text = [text, '[WeChat original media omitted: encrypted media retrieval is unavailable; original file not retained.]'].filter(Boolean).join('\n');
      }
    }
    if (other) { result.unsupported++; this.view.code = 'UNSUPPORTED_INPUT'; text = [text, '[Unsupported WeChat message content omitted.]'].filter(Boolean).join('\n'); }
    if (!text.trim() && attachmentIds?.length) text = 'Please consider the attached file.';
    if (!text.trim()) { if (!media && !other) result.unsupported++; return; }
    if (!await this.deps.authorize(route)) { result.denied++; return; }
    // Persist reply credentials before intake can make a reply eligible. If either
    // write fails the opaque cursor stays unchanged; replay is durably idempotent.
    if (message.context_token !== undefined) {
      if (typeof message.context_token !== 'string') throw new ChannelError('INVALID_RESPONSE', 'Invalid Weixin reply credential');
      if (message.context_token) {
        try { await this.deps.secrets.savePeerToken(this.key, route.senderId, message.context_token); }
        catch { throw new ChannelError('SECRET_STORE_UNAVAILABLE', 'Weixin reply credential storage unavailable'); }
      }
    }
    const input: SocialInput = { ...route, eventId: message.message_id, messageId: message.message_id, text, ...(attachmentIds ? { attachmentIds } : {}), occurredAt: date.toISOString(), replyState: { accountId: this.weixinConfig.accountId } };
    await this.admit(input, result);
  }
  send(request: SendRequest): Promise<SendOutcome> { return this.trackSend(() => this.sendText(request)); }
  private async sendText(request: SendRequest): Promise<SendOutcome> {
    if (!this.active || this.config.outboundEnabled !== true) return this.disabledSend();
    const externalIds: string[] = [];
    let chunks: string[]; let contextToken: string | null;
    try {
      await this.requireLease();
      if (!request.senderId || request.chatId !== request.senderId || request.topicId || request.topicKind || !request.deliveryId || request.deliveryId.length > 256) throw new ChannelError('INVALID_TARGET', 'Weixin direct peer target required');
      chunks = splitText(request.text, 4000);
      if (!await this.deps.authorize({ connectionId: this.connectionId, platform: 'wechat', senderId: request.senderId, chatId: request.chatId })) return { state: 'failed', externalIds, code: 'SENDER_DENIED' };
      contextToken = await this.deps.secrets.loadPeerToken(this.key, request.senderId);
      if (!contextToken) return { state: 'failed', externalIds, code: 'REPLY_TOKEN_UNAVAILABLE' };
    } catch (error) { return { state: 'failed', externalIds, code: error instanceof ChannelError ? error.code : 'SECRET_STORE_UNAVAILABLE' }; }
    for (let index = 0; index < chunks.length; index++) {
      try { await this.requireLease(); }
      catch (error) { return { state: 'failed', externalIds, code: error instanceof ChannelError ? error.code : 'STATE_UNAVAILABLE' }; }
      try {
        const response = await this.protocol!.request<WeixinSendResponse>(this.baseUrl, 'ilink/bot/sendmessage', {
          token: this.token, signal: this.controller.signal, metadata: true,
          body: { msg: { from_user_id: '', to_user_id: request.chatId, client_id: `${request.deliveryId}:${index}`, message_type: 2, message_state: 2, context_token: contextToken, item_list: [{ type: 1, text_item: { text: chunks[index] } }] } },
        });
        checkWeixinResult(response);
        // Success responses may omit protobuf-default ret=0; explicit errors were checked above.
        // Real iLink often returns ret:0 without a message ID. Do not invent one.
        if (response.message_id) externalIds.push(response.message_id);
      } catch (error) {
        const safe = error instanceof ChannelError ? error : new ChannelError('WEIXIN_UNAVAILABLE', 'Weixin unavailable');
        if (safe.reconnect) this.fail(safe);
        const known = safe.code === 'WEIXIN_REJECTED' || safe.code === 'WEIXIN_SESSION_EXPIRED' || /^WEIXIN_HTTP_4\d\d$/.test(safe.code);
        return { state: known ? 'failed' : 'unknown', externalIds, code: safe.code };
      }
    }
    return { state: 'accepted', externalIds };
  }
  override async stop(): Promise<void> { await super.stop(); this.token = undefined; this.protocol = undefined; }
}
