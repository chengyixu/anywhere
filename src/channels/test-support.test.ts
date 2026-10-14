import { createServer, type IncomingMessage } from 'node:http';
import type { ChannelDependencies, ChannelSecretStore, ChannelStateStore, PollCheckpoint, WeixinAccount } from './types.js';
import type { SocialInput, Run } from '../contracts/index.js';

export class MemoryChannelState implements ChannelStateStore {
  identities = new Map<string, string>();
  checkpoints = new Map<string, PollCheckpoint>();
  leases = new Map<string, { holder: string; expires: number }>();
  async confirmIdentity(connectionId: string, accountId: string) {
    const known = this.identities.get(connectionId);
    if (known && known !== accountId) return false;
    this.identities.set(connectionId, accountId); return true;
  }
  async acquireLease(key: string, holder: string, ttlMs: number) {
    const existing = this.leases.get(key);
    if (existing && existing.expires > Date.now() && existing.holder !== holder) return false;
    this.leases.set(key, { holder, expires: Date.now() + ttlMs }); return true;
  }
  async renewLease(key: string, holder: string, ttlMs: number) {
    const existing = this.leases.get(key);
    if (!existing || existing.holder !== holder || existing.expires <= Date.now()) return false;
    existing.expires = Date.now() + ttlMs; return true;
  }
  async releaseLease(key: string, holder: string) {
    if (this.leases.get(key)?.holder === holder) this.leases.delete(key);
  }
  async loadCheckpoint(key: string) { return this.checkpoints.get(key) ?? null; }
  async commitCheckpoint(key: string, holder: string, value: PollCheckpoint) {
    const lease = this.leases.get(key);
    if (!lease || lease.holder !== holder || lease.expires <= Date.now()) throw new Error('Lease lost');
    this.checkpoints.set(key, structuredClone(value));
  }
}
export class MemoryChannelSecrets implements ChannelSecretStore {
  refs = new Map([['BOT_TOKEN', '123:protected-token'], ['WX_TOKEN', 'protected-weixin-token'], ['WEBHOOK_SECRET', 'protected-hook']]);
  peers = new Map<string, string>();
  accounts = new Map<string, WeixinAccount>();
  async resolve(ref: string) { return this.refs.get(ref) ?? this.accounts.get(ref)?.token ?? null; }
  async loadPeerToken(key: string, peer: string) { return this.peers.get(`${key}/${peer}`) ?? null; }
  async savePeerToken(key: string, peer: string, token: string) { this.peers.set(`${key}/${peer}`, token); }
  async saveWeixinAccount(ref: string, account: WeixinAccount) { this.accounts.set(ref, structuredClone(account)); }
}
export function dependencies(): ChannelDependencies & { state: MemoryChannelState; secrets: MemoryChannelSecrets; inputs: SocialInput[] } {
  const inputs: SocialInput[] = [];
  return {
    state: new MemoryChannelState(), secrets: new MemoryChannelSecrets(), inputs,
    authorize: async route => route.senderId === '7' || route.senderId === 'peer',
    admit: async input => {
      const duplicate = inputs.some(v => v.connectionId === input.connectionId && v.eventId === input.eventId);
      if (!duplicate) inputs.push(input);
      const run: Run = { id: 'run', ownerId: 'owner', projectId: 'project', threadId: 'thread', requestId: input.eventId, input: input.text, output: '', mode: 'discuss', state: 'queued', createdAt: input.occurredAt, updatedAt: input.occurredAt };
      return { run, duplicate };
    },
  };
}
export interface RecordedRequest { path: string; method: string; headers: IncomingMessage['headers']; body: Record<string, unknown>; }
export async function localServer(handler: (req: RecordedRequest) => unknown | Promise<unknown>) {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    const buffers: Buffer[] = []; for await (const chunk of req) buffers.push(Buffer.from(chunk));
    const raw = Buffer.concat(buffers).toString();
    const record = { path: req.url!, method: req.method!, headers: req.headers, body: raw ? JSON.parse(raw) : {} };
    requests.push(record);
    try {
      const result = await handler(record);
      if (result === 'disconnect') { req.socket.destroy(); return; }
      res.setHeader('Content-Type', 'application/json');
      res.end(typeof result === 'string' ? result : JSON.stringify(result));
    } catch { res.statusCode = 500; res.end('{}'); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('Missing test address');
  const root = `http://127.0.0.1:${addr.port}`;
  return { root, requests, fetch: ((url: string | URL | Request, init?: RequestInit) => fetch(`${root}${new URL(String(url)).pathname}${new URL(String(url)).search}`, init)) as typeof fetch,
    close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(e => e ? reject(e) : resolve()); }),
  };
}
