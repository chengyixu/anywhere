import type { Api } from 'grammy';
import type { Update } from 'grammy/types';
import type { SocialInput } from '../contracts/index.js';
import type { SocialAdmission } from '../domain/ports.js';
import type { WeixinMessage } from './weixin-protocol.js';

export type SocialRoute = Pick<SocialInput, 'connectionId' | 'platform' | 'senderId' | 'chatId' | 'topicId' | 'topicKind'>;
export interface PollCheckpoint { cursor: string; lastEventAt?: number; }
/** Implement atomically in durable storage. Keys are platform + confirmed account
 * identity, not connection labels. A checkpoint write must fence a stale holder. */
export interface ChannelStateStore {
  confirmIdentity(connectionId: string, accountId: string): Promise<boolean>;
  acquireLease(key: string, holder: string, ttlMs: number): Promise<boolean>;
  /** Renew only an unexpired lease owned by holder; never reacquire after loss. */
  renewLease(key: string, holder: string, ttlMs: number): Promise<boolean>;
  releaseLease(key: string, holder: string): Promise<void>;
  loadCheckpoint(key: string): Promise<PollCheckpoint | null>;
  commitCheckpoint(key: string, holder: string, checkpoint: PollCheckpoint): Promise<void>;
}
export interface WeixinAccount { accountId: string; token: string; baseUrl: string; scannerId?: string; }
/** Protected server-side storage only. Never serialize returned secrets into
 * Resource.config, run.replyState, status, logs, or API responses. */
export interface ChannelSecretStore {
  resolve(credentialRef: string): Promise<string | null>;
  loadPeerToken(accountKey: string, peerId: string): Promise<string | null>;
  savePeerToken(accountKey: string, peerId: string, token: string): Promise<void>;
  saveWeixinAccount(credentialRef: string, account: WeixinAccount): Promise<void>;
}
export interface SocialMediaContext { route: SocialRoute; eventId: string; messageId: string; }
export type SocialMediaResult = string | { text?: string; attachmentIds: string[] };
export interface ChannelDependencies {
  state: ChannelStateStore;
  secrets: ChannelSecretStore;
  /** Binding/project/source grants before retrieving media or accepting input.
   * Admission must repeat this check in the durable transaction. */
  authorize(route: SocialRoute): Promise<boolean>;
  admit(input: SocialInput): Promise<SocialAdmission>;
  /** Original media is retained privately under the current conversation grant.
   * Legacy text-only hooks remain valid; structured results join canonical runs. */
  media?: {
    telegram?(update: Update, api: Api, signal: AbortSignal, context: SocialMediaContext): Promise<SocialMediaResult>;
    weixin?(message: WeixinMessage, signal: AbortSignal, context: SocialMediaContext): Promise<SocialMediaResult>;
  };
}
export interface ConnectionConfig { connectionId: string; credentialRef: string; enabled: boolean; outboundEnabled?: boolean; }
export interface TelegramConfig extends ConnectionConfig { intake?: 'polling' | 'webhook'; webhookSecretRef?: string; }
export interface WeixinConfig extends ConnectionConfig { accountId: string; baseUrl: string; appId: string; clientVersion: string; }
export type ChannelConfig = (TelegramConfig & { platform: 'telegram' }) | (WeixinConfig & { platform: 'wechat' });
export interface TelegramOptions { apiRoot?: string; fetch?: typeof fetch; pollTimeoutSeconds?: number; }
export interface WeixinOptions { fetch?: typeof fetch; trustedHosts?: readonly string[]; timeoutMs?: number; }
export interface ChannelStatus {
  connectionId: string; platform: SocialInput['platform'];
  state: 'disabled' | 'connecting' | 'ready' | 'degraded' | 'reconnect_required';
  capabilities: string[]; accountId?: string; lastEventAt?: number; code?: string;
}
export interface PollResult { admitted: number; duplicate: number; denied: number; unsupported: number; }
export interface SendRequest {
  deliveryId: string; senderId: string; chatId: string; text: string;
  topicId?: string; topicKind?: string;
}
export interface SendOutcome {
  state: 'accepted' | 'failed' | 'unknown'; externalIds: string[];
  code?: string; retryAfterSeconds?: number;
}
export interface ChannelTransport {
  readonly connectionId: string;
  start(options?: { poll?: boolean }): Promise<void>;
  stop(): Promise<void>;
  pollOnce(): Promise<PollResult>;
  send(request: SendRequest): Promise<SendOutcome>;
  status(): ChannelStatus;
  /** Receiver remains active through recoverable poll failures; status alone
   * does not distinguish live degraded receivers from failed starts. */
  isActive(): boolean;
}
export class ChannelError extends Error {
  constructor(public readonly code: string, message: string, public readonly reconnect = false, public readonly retryAfterSeconds?: number) { super(message); this.name = 'ChannelError'; }
}
