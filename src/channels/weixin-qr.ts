import { ChannelError, type ChannelSecretStore, type WeixinOptions } from './types.js';
import { WEIXIN_BASE_URL, WEIXIN_BOT_TYPE, trustedWeixinBaseUrl, WeixinProtocol, type WeixinProtocolConfig, type WeixinQrResponse, type WeixinQrStatus } from './weixin-protocol.js';

export interface WeixinQrConfig extends WeixinProtocolConfig { credentialRef: string; }
export interface WeixinQrResult {
  status: WeixinQrStatus;
  /** Sensitive pairing display, expose only to the requesting authenticated admin. */
  qrcodeUrl?: string;
  credentialRef?: string; accountId?: string; baseUrl?: string; scannerId?: string;
}

/** Admin-directed QR pairing; it neither enables a connection nor grants a sender.
 * QR nonce and pending verification code remain private to this short-lived flow. */
export class WeixinQrLogin {
  private readonly protocol: WeixinProtocol;
  private baseUrl = WEIXIN_BASE_URL;
  private qrcode?: string;
  private startedAt = 0;
  private verifyCode?: string;
  private terminal?: WeixinQrResult;
  private busy = false;
  private controller = new AbortController();
  constructor(private readonly config: WeixinQrConfig, private readonly secrets: ChannelSecretStore, private readonly options: WeixinOptions = {}) {
    if (!config.credentialRef.trim()) throw new ChannelError('INVALID_CONFIG', 'Weixin credential reference required');
    this.protocol = new WeixinProtocol(config, options);
  }
  async begin(): Promise<WeixinQrResult> {
    if (this.busy) throw new ChannelError('QR_BUSY', 'QR operation in progress');
    this.busy = true;
    try {
      this.controller.abort(); this.controller = new AbortController();
      this.qrcode = undefined; this.verifyCode = undefined; this.terminal = undefined; this.baseUrl = WEIXIN_BASE_URL;
      const response = await this.protocol.request<{ qrcode?: string; qrcode_img_content?: string }>(this.baseUrl, `ilink/bot/get_bot_qrcode?bot_type=${WEIXIN_BOT_TYPE}`, { body: { local_token_list: [] }, signal: this.controller.signal });
      if (!response.qrcode || typeof response.qrcode !== 'string' || !response.qrcode_img_content || typeof response.qrcode_img_content !== 'string') throw new ChannelError('INVALID_RESPONSE', 'Invalid Weixin QR response');
      this.qrcode = response.qrcode; this.startedAt = Date.now();
      return { status: 'wait', qrcodeUrl: response.qrcode_img_content };
    } finally { this.busy = false; }
  }
  async poll(verifyCode?: string): Promise<WeixinQrResult> {
    if (this.busy) throw new ChannelError('QR_BUSY', 'QR operation in progress');
    if (this.terminal) return { ...this.terminal };
    if (!this.qrcode) throw new ChannelError('QR_NOT_STARTED', 'QR login must be started');
    if (Date.now() - this.startedAt >= 5 * 60_000) { this.clear(); this.terminal = { status: 'expired' }; return { ...this.terminal }; }
    if (verifyCode !== undefined) {
      if (!/^\d{1,12}$/.test(verifyCode)) throw new ChannelError('INVALID_VERIFY_CODE', 'Invalid verification code');
      this.verifyCode = verifyCode;
    }
    this.busy = true;
    try {
      const query = new URLSearchParams({ qrcode: this.qrcode });
      if (this.verifyCode) query.set('verify_code', this.verifyCode);
      const response = await this.protocol.request<WeixinQrResponse>(this.baseUrl, `ilink/bot/get_qrcode_status?${query}`, { method: 'GET', signal: this.controller.signal, timeoutMs: 35_000 });
      const statuses: readonly string[] = ['wait', 'scaned', 'confirmed', 'expired', 'scaned_but_redirect', 'need_verifycode', 'verify_code_blocked', 'binded_redirect'];
      if (!statuses.includes(response.status)) throw new ChannelError('INVALID_RESPONSE', 'Invalid Weixin QR status');
      if (response.status === 'scaned') this.verifyCode = undefined;
      if (response.status === 'scaned_but_redirect') {
        // Exact hosts, HTTPS only, no credentials/port/path. HTTP redirects are
        // separately forbidden by the client so the QR nonce cannot leak.
        if (typeof response.redirect_host !== 'string' || !/^[a-zA-Z0-9.-]+$/.test(response.redirect_host)) throw new ChannelError('UNTRUSTED_HOST', 'Weixin redirect host must be trusted');
        this.baseUrl = trustedWeixinBaseUrl(`https://${response.redirect_host}`, this.options.trustedHosts);
      }
      if (response.status === 'confirmed') {
        if (!response.bot_token || typeof response.bot_token !== 'string' || !response.ilink_bot_id || typeof response.ilink_bot_id !== 'string' || !response.baseurl || typeof response.baseurl !== 'string' || (response.ilink_user_id !== undefined && typeof response.ilink_user_id !== 'string')) throw new ChannelError('INVALID_RESPONSE', 'Incomplete Weixin QR confirmation');
        const baseUrl = trustedWeixinBaseUrl(response.baseurl, this.options.trustedHosts);
        try { await this.secrets.saveWeixinAccount(this.config.credentialRef, { accountId: response.ilink_bot_id, token: response.bot_token, baseUrl, ...(response.ilink_user_id ? { scannerId: response.ilink_user_id } : {}) }); }
        catch { throw new ChannelError('SECRET_STORE_UNAVAILABLE', 'Weixin account storage unavailable'); }
        this.terminal = { status: 'confirmed', credentialRef: this.config.credentialRef, accountId: response.ilink_bot_id, baseUrl, ...(response.ilink_user_id ? { scannerId: response.ilink_user_id } : {}) };
        this.clear(); return { ...this.terminal };
      }
      if (['expired', 'verify_code_blocked', 'binded_redirect'].includes(response.status)) { this.clear(); this.terminal = { status: response.status }; }
      return { status: response.status };
    } finally { this.busy = false; }
  }
  cancel(): void { this.controller.abort(); this.clear(); this.terminal = undefined; }
  private clear(): void { this.qrcode = undefined; this.verifyCode = undefined; this.startedAt = 0; }
}
