/* Narrow wire adaptation of Tencent openclaw-weixin (2.4.10 reference).
 * Copyright (C) 2026 Tencent. All rights reserved.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 * of the Software, and to permit persons to whom the Software is furnished to
 * do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
import { randomBytes } from 'node:crypto';
import { ChannelError, type WeixinOptions } from './types.js';

export const WEIXIN_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const WEIXIN_BOT_TYPE = '3';
export interface WeixinMedia { encrypt_query_param?: string; aes_key?: string; encrypt_type?: number; full_url?: string; }
export interface WeixinMessageItem {
  type?: number; msg_id?: string; is_completed?: boolean;
  text_item?: { text?: string };
  image_item?: { media?: WeixinMedia; aeskey?: string; url?: string };
  voice_item?: { media?: WeixinMedia; text?: string; encode_type?: number; sample_rate?: number; playtime?: number };
  file_item?: { media?: WeixinMedia; file_name?: string; len?: string };
  video_item?: { media?: WeixinMedia; video_size?: number };
  ref_msg?: { message_item?: WeixinMessageItem; title?: string; svr_id?: string };
}
export interface WeixinMessage {
  message_id?: string; from_user_id?: string; to_user_id?: string; client_id?: string;
  create_time_ms?: number; group_id?: string; session_id?: string;
  message_type?: number; message_state?: number; item_list?: WeixinMessageItem[]; context_token?: string;
}
export interface WeixinUpdates { ret?: number; errcode?: number; msgs?: WeixinMessage[]; get_updates_buf?: string; longpolling_timeout_ms?: number; }
export interface WeixinSendResponse { ret?: number; errcode?: number; message_id?: string; }
export type WeixinQrStatus = 'wait' | 'scaned' | 'confirmed' | 'expired' | 'scaned_but_redirect' | 'need_verifycode' | 'verify_code_blocked' | 'binded_redirect';
export interface WeixinQrResponse { status: WeixinQrStatus; bot_token?: string; ilink_bot_id?: string; ilink_user_id?: string; baseurl?: string; redirect_host?: string; }
export interface WeixinProtocolConfig { appId: string; clientVersion: string; }
const ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id']);
const UINT64_MAX = 18446744073709551615n;
function validIdentifier(token: string): boolean { return /^(0|[1-9]\d*)$/.test(token) && token.length <= 20 && BigInt(token) <= UINT64_MAX; }

/** Scan JSON string boundaries before parsing; a regex would also rewrite user
 * text. Numeric uint64 IDs never pass through an IEEE-754 number. */
export function parseWeixinApiJson<T = unknown>(raw: string): T {
  let output = ''; let index = 0;
  while (index < raw.length) {
    if (raw[index] !== '"') { output += raw[index++]; continue; }
    const start = index++;
    let escaped = false;
    while (index < raw.length) {
      const character = raw[index++];
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') break;
    }
    const token = raw.slice(start, index); output += token;
    let cursor = index;
    while (/\s/.test(raw[cursor] ?? '')) cursor++;
    if (raw[cursor] !== ':' || !ID_FIELDS.has(JSON.parse(token))) continue;
    output += raw.slice(index, ++cursor);
    while (/\s/.test(raw[cursor] ?? '')) output += raw[cursor++];
    if (/[-\d]/.test(raw[cursor] ?? '')) {
      const numberStart = cursor;
      while (cursor < raw.length && !/[\s,}\]]/.test(raw[cursor]!)) cursor++;
      const number = raw.slice(numberStart, cursor);
      if (!validIdentifier(number)) throw new ChannelError('INVALID_IDENTIFIER', 'Invalid Weixin uint64 identifier');
      output += JSON.stringify(number); index = cursor;
    } else index = cursor;
  }
  return JSON.parse(output, (key, value) => {
    if (ID_FIELDS.has(key) && value !== undefined) {
      // Numeric wire tokens are validated before quoting above. Upstream also
      // declares string item/reference IDs, including empty protobuf defaults.
      if (typeof value !== 'string' || value.length > 256 || /[\x00-\x20\x7f]/.test(value)) throw new ChannelError('INVALID_IDENTIFIER', 'Invalid Weixin identifier');
      if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) && !validIdentifier(value)) throw new ChannelError('INVALID_IDENTIFIER', 'Invalid Weixin uint64 identifier');
    }
    return value;
  }) as T;
}
export function trustedWeixinBaseUrl(value: string, additionalHosts: readonly string[] = []): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new ChannelError('UNTRUSTED_HOST', 'Weixin host must be trusted'); }
  const hosts = new Set(['ilinkai.weixin.qq.com', ...additionalHosts]);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '') || !hosts.has(url.hostname)) throw new ChannelError('UNTRUSTED_HOST', 'Weixin host must be trusted');
  return url.origin;
}
export function weixinClientVersion(version: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new ChannelError('INVALID_CONFIG', 'Invalid Weixin client version');
  const parts = version.split('.').map(Number);
  if (parts.some(part => part < 0 || part > 255)) throw new ChannelError('INVALID_CONFIG', 'Invalid Weixin client version');
  return String(parts[0]! * 65536 + parts[1]! * 256 + parts[2]!);
}
export function checkWeixinResult(value: { ret?: number; errcode?: number }): void {
  if (value.ret === -14 || value.errcode === -14) throw new ChannelError('WEIXIN_SESSION_EXPIRED', 'Weixin session expired; reconnect required', true);
  if ((value.ret !== undefined && (!Number.isInteger(value.ret) || value.ret !== 0)) || (value.errcode !== undefined && (!Number.isInteger(value.errcode) || value.errcode !== 0))) throw new ChannelError('WEIXIN_REJECTED', 'Weixin request rejected');
}
export class WeixinProtocol {
  private readonly fetcher: typeof fetch;
  private readonly version: string;
  constructor(private readonly config: WeixinProtocolConfig, private readonly options: WeixinOptions = {}) {
    this.fetcher = options.fetch ?? fetch;
    this.version = weixinClientVersion(config.clientVersion);
    if (!config.appId.trim() || /[^\x21-\x7e]/.test(config.appId)) throw new ChannelError('INVALID_CONFIG', 'Invalid Weixin app ID');
  }
  async request<T>(baseUrl: string, endpoint: string, params: { method?: 'GET' | 'POST'; body?: unknown; token?: string; signal?: AbortSignal; timeoutMs?: number; metadata?: boolean } = {}): Promise<T> {
    const base = trustedWeixinBaseUrl(baseUrl, this.options.trustedHosts);
    const method = params.method ?? 'POST';
    const headers: Record<string, string> = { 'iLink-App-Id': this.config.appId, 'iLink-App-ClientVersion': this.version };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json'; headers.AuthorizationType = 'ilink_bot_token';
      headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64');
      if (params.token) headers.Authorization = `Bearer ${params.token}`;
    }
    const body = params.metadata ? { ...(params.body as Record<string, unknown>), base_info: { channel_version: this.config.clientVersion, bot_agent: 'Anywhere/0.1.0' } } : params.body;
    const timeoutMs = params.timeoutMs ?? this.options.timeoutMs ?? 15_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) throw new ChannelError('INVALID_CONFIG', 'Invalid Weixin timeout');
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(params.signal ? [params.signal] : [])]);
    let response: Response; let raw: string;
    try {
      response = await this.fetcher(new URL(endpoint, `${base}/`), { method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined, signal, redirect: 'error' });
      raw = await response.text();
    } catch { throw new ChannelError('WEIXIN_UNAVAILABLE', 'Weixin unavailable'); }
    if (!response.ok) throw new ChannelError(`WEIXIN_HTTP_${response.status}`, 'Weixin HTTP unavailable', response.status === 401);
    try {
      const value = parseWeixinApiJson<T>(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid response');
      return value;
    } catch (error) { throw error instanceof ChannelError ? error : new ChannelError('INVALID_RESPONSE', 'Invalid Weixin response'); }
  }
}
