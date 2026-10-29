import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SocialInput } from '../contracts/index.js';
import type { ChannelDependencies, ChannelStateStore, PollCheckpoint, WeixinAccount } from './types.js';

async function implementation() {
  const loaded = await import('./index.js').catch(() => null);
  assert.ok(loaded?.TelegramTransport && loaded.WeixinTransport && loaded.WeixinQrLogin, 'Functional Telegram and Weixin transports must be exported');
  return loaded;
}

async function endpoint(handler: (path: string, body: any, response: ServerResponse, request: IncomingMessage) => void | Promise<void>) {
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    await handler(request.url ?? '/', raw ? JSON.parse(raw) : undefined, response, request);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
function json(response: ServerResponse, value: unknown) { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); }

// Real in-memory implementations of the injected durable transport ports. Their
// atomic lease/checkpoint contract matches the production database boundary.
class State implements ChannelStateStore {
  identities = new Map<string, string>();
  checkpoints = new Map<string, PollCheckpoint>();
  leases = new Map<string, { holder: string; until: number }>();
  async confirmIdentity(connectionId: string, accountId: string) {
    const known = this.identities.get(connectionId);
    if (known && known !== accountId) return false;
    this.identities.set(connectionId, accountId); return true;
  }
  async acquireLease(key: string, holder: string, ttlMs: number) {
    const lease = this.leases.get(key);
    if (lease && lease.holder !== holder && lease.until > Date.now()) return false;
    this.leases.set(key, { holder, until: Date.now() + ttlMs }); return true;
  }
  async renewLease(key: string, holder: string, ttlMs: number) {
    const lease = this.leases.get(key);
    if (!lease || lease.holder !== holder || lease.until <= Date.now()) return false;
    lease.until = Date.now() + ttlMs; return true;
  }
  async releaseLease(key: string, holder: string) { if (this.leases.get(key)?.holder === holder) this.leases.delete(key); }
  async loadCheckpoint(key: string) { return this.checkpoints.get(key) ?? null; }
  async commitCheckpoint(key: string, holder: string, checkpoint: PollCheckpoint) {
    const lease = this.leases.get(key);
    assert.ok(lease && lease.holder === holder && lease.until > Date.now(), 'checkpoint writes require a current lease');
    this.checkpoints.set(key, structuredClone(checkpoint));
  }
}
function dependencies(state = new State()) {
  const admitted: SocialInput[] = [];
  const peers = new Map<string, string>();
  const accounts = new Map<string, WeixinAccount>();
  const deps: ChannelDependencies = {
    state,
    secrets: {
      resolve: async () => 'test-secret',
      loadPeerToken: async (key, peer) => peers.get(`${key}/${peer}`) ?? null,
      savePeerToken: async (key, peer, token) => { peers.set(`${key}/${peer}`, token); },
      saveWeixinAccount: async (ref, account) => { accounts.set(ref, account); },
    },
    authorize: async () => true,
    admit: async input => { admitted.push(input); return { duplicate: false, run: { id: 'r' } } as any; },
  };
  return { deps, state, admitted, peers, accounts };
}
const telegramConfig = { connectionId: 'tg-connection', credentialRef: 'BOT_TOKEN', enabled: true, outboundEnabled: true };
const weixinConfig = { connectionId: 'wx-connection', credentialRef: 'WEIXIN_TOKEN', enabled: true, outboundEnabled: true, accountId: 'bot-account', baseUrl: 'https://ilinkai.weixin.qq.com', appId: 'test-app', clientVersion: '2.4.10' };
function update(id: number, text = 'Remember the phone idea', sender = 7) {
  return { update_id: id, message: { message_id: 8, date: 1700000000, chat: { id: 7, type: 'private' }, from: { id: sender, is_bot: false, first_name: 'Sender' }, text } };
}
function weixinMessage(id = '18446744073709551615') {
  return { message_id: id, from_user_id: 'peer', to_user_id: 'bot-account', message_type: 1, message_state: 2, create_time_ms: 1700000000000, context_token: 'peer-secret', item_list: [{ type: 1, text_item: { text: 'phone idea' } }] };
}
function ilinkFetch(origin: string): typeof fetch {
  return (input, init) => {
    const url = new URL(String(input));
    return fetch(`${origin}${url.pathname}${url.search}`, init);
  };
}

test('Telegram does not acknowledge failed intake; replay uses durable admission and committed offset', async () => {
  const { TelegramTransport } = await implementation();
  const data = dependencies(); let fail = true; const offsets: unknown[] = [];
  data.deps.admit = async input => { if (fail) throw new Error('database unavailable'); data.admitted.push(input); return { duplicate: data.admitted.length > 1, run: { id: 'r' } } as any; };
  const external = await endpoint((path, body, response) => {
    if (path.endsWith('/getMe')) return json(response, { ok: true, result: { id: 42, is_bot: true, first_name: 'Bot' } });
    offsets.push(body.offset); json(response, { ok: true, result: body.offset === 101 ? [] : [update(100), update(100)] });
  });
  const channel = new TelegramTransport(telegramConfig, data.deps, { apiRoot: external.origin });
  try {
    await channel.start({ poll: false });
    await assert.rejects(channel.pollOnce(), /intake/i);
    assert.equal(data.state.checkpoints.get('telegram:42')?.cursor, undefined);
    fail = false;
    await channel.pollOnce(); await channel.pollOnce();
    assert.deepEqual(offsets, [undefined, undefined, 101]);
    assert.equal(data.admitted.length, 1);
    assert.equal(data.admitted[0]?.eventId, '100');
    assert.equal(data.state.checkpoints.get('telegram:42')?.cursor, '101');
  } finally { await channel.stop(); await external.close(); }
});

test('Telegram checks sender grants before media retrieval and preserves topic identity', async () => {
  const { TelegramTransport } = await implementation(); const data = dependencies(); let mediaReads = 0;
  data.deps.authorize = async route => route.senderId === '7';
  data.deps.media = { telegram: async () => { mediaReads++; return 'extracted'; } };
  const media = { ...update(1), message: { ...update(1).message, text: undefined, photo: [{ file_id: 'image', file_unique_id: 'unique', width: 1, height: 1 }] } };
  const denied = { ...media, update_id: 2, message: { ...media.message, from: { id: 9, is_bot: false, first_name: 'Other' } } };
  const topic = { ...update(3), message: { ...update(3).message, message_thread_id: 19, is_topic_message: true } };
  const external = await endpoint((path, _body, response) => json(response, { ok: true, result: path.endsWith('/getMe') ? { id: 42, is_bot: true, first_name: 'Bot' } : [media, denied, topic] }));
  const channel = new TelegramTransport(telegramConfig, data.deps, { apiRoot: external.origin });
  try {
    await channel.start({ poll: false }); const result = await channel.pollOnce();
    assert.equal(mediaReads, 1); assert.equal(result.denied, 1);
    assert.equal(data.admitted.length, 2); assert.equal(data.admitted[1]?.topicId, '19');
    assert.equal(data.admitted[1]?.topicKind, 'message_thread');
  } finally { await channel.stop(); await external.close(); }
});

test('Telegram admits a random lower update ID after a week of inactivity', async () => {
  const { TelegramTransport } = await implementation(); const data = dependencies();
  data.state.checkpoints.set('telegram:42', { cursor: '9001', lastEventAt: Date.now() - 8 * 86400000 });
  let offset: unknown = 1;
  const external = await endpoint((path, body, response) => {
    if (path.endsWith('/getMe')) return json(response, { ok: true, result: { id: 42, is_bot: true, first_name: 'Bot' } });
    offset = body.offset; json(response, { ok: true, result: [update(20)] });
  });
  const channel = new TelegramTransport(telegramConfig, data.deps, { apiRoot: external.origin });
  try { await channel.start({ poll: false }); await channel.pollOnce(); assert.equal(offset, undefined); assert.equal(data.admitted[0]?.eventId, '20'); assert.equal(data.state.checkpoints.get('telegram:42')?.cursor, '21'); }
  finally { await channel.stop(); await external.close(); }
});

test('Telegram has one poller lease per bot and rejects identity change on credential rotation', async () => {
  const { TelegramTransport } = await implementation(); const data = dependencies(); let botId = 42;
  const external = await endpoint((_path, _body, response) => json(response, { ok: true, result: { id: botId, is_bot: true, first_name: 'Bot' } }));
  const first = new TelegramTransport(telegramConfig, data.deps, { apiRoot: external.origin });
  const second = new TelegramTransport({ ...telegramConfig, connectionId: 'second' }, data.deps, { apiRoot: external.origin });
  try {
    await first.start({ poll: false }); await assert.rejects(second.start({ poll: false }), /lease/i);
    await first.stop(); botId = 43;
    await assert.rejects(first.start({ poll: false }), /identity/i);
    assert.equal(first.status().state, 'reconnect_required');
  } finally { await first.stop(); await second.stop(); await external.close(); }
});

test('Telegram chunks without splitting surrogate pairs and distinguishes 429 from unknown send', async () => {
  const { TelegramTransport } = await implementation(); const data = dependencies(); const texts: string[] = []; let behavior = 'ok';
  const external = await endpoint((path, body, response) => {
    if (path.endsWith('/getMe')) return json(response, { ok: true, result: { id: 42, is_bot: true, first_name: 'Bot' } });
    texts.push(body.text);
    if (behavior === '429') return json(response, { ok: false, error_code: 429, description: 'rate limited', parameters: { retry_after: 3 } });
    if (behavior === 'unknown') { response.destroy(); return; }
    json(response, { ok: true, result: { message_id: texts.length, date: 1700000000, chat: { id: 7, type: 'private' }, text: body.text } });
  });
  const channel = new TelegramTransport(telegramConfig, data.deps, { apiRoot: external.origin });
  try {
    await channel.start({ poll: false });
    const content = 'a'.repeat(4095) + '😀' + 'tail';
    assert.equal((await channel.send({ deliveryId: 'd', senderId: '7', chatId: '7', text: content })).state, 'accepted');
    assert.deepEqual(texts, ['a'.repeat(4095), '😀tail']);
    behavior = '429'; const rate = await channel.send({ deliveryId: 'd2', senderId: '7', chatId: '7', text: 'hello' });
    assert.equal(rate.state, 'failed'); assert.equal(rate.retryAfterSeconds, 3);
    behavior = 'unknown'; const uncertain = await channel.send({ deliveryId: 'd3', senderId: '7', chatId: '7', text: 'hello' });
    assert.equal(uncertain.state, 'unknown'); assert.equal(texts.length, 4);
    await channel.stop(); assert.equal((await channel.send({ deliveryId: 'd4', senderId: '7', chatId: '7', text: 'hello' })).code, 'CHANNEL_DISABLED');
  } finally { await channel.stop(); await external.close(); }
});

test('Telegram webhook verifies secret and returns success only after intake commit', async () => {
  const { TelegramTransport } = await implementation(); const data = dependencies(); let fail = true;
  data.deps.admit = async input => { if (fail) throw new Error('DB failed'); data.admitted.push(input); return { duplicate: false, run: { id: 'r' } } as any; };
  const external = await endpoint((_path, _body, response) => json(response, { ok: true, result: { id: 42, is_bot: true, first_name: 'Bot' } }));
  const channel = new TelegramTransport({ ...telegramConfig, intake: 'webhook', webhookSecretRef: 'WEBHOOK_SECRET' }, data.deps, { apiRoot: external.origin });
  try {
    await channel.start({ poll: false });
    assert.equal((await channel.acceptWebhook('wrong', update(5))).status, 401);
    assert.equal((await channel.acceptWebhook('test-secret', update(5))).status, 503);
    fail = false; assert.equal((await channel.acceptWebhook('test-secret', update(5))).status, 200);
    assert.equal(data.admitted.length, 1);
  } finally { await channel.stop(); await external.close(); }
});

test('Weixin parses uint64 IDs losslessly without altering strings and rejects fractional IDs', async () => {
  const { parseWeixinApiJson } = await implementation();
  assert.deepEqual(parseWeixinApiJson('{"message_id":18446744073709551615,"item":{"msg_id":9007199254740993},"text":"\\\"message_id\\\":123"}'), { message_id: '18446744073709551615', item: { msg_id: '9007199254740993' }, text: '"message_id":123' });
  assert.throws(() => parseWeixinApiJson('{"message_id":1.5}'), /identifier/i);
  assert.throws(() => parseWeixinApiJson('{"message_id":18446744073709551616}'), /identifier/i);
});

test('Weixin preserves opaque and protobuf-default string item identifiers while validating numeric uint64 tokens',async()=>{
 const {parseWeixinApiJson}=await implementation();
 assert.deepEqual(parseWeixinApiJson('{"message_id":"opaque-message-1","item":{"msg_id":"","ref":{"svr_id":"opaque-ref"}},"text":"private"}'),{message_id:'opaque-message-1',item:{msg_id:'',ref:{svr_id:'opaque-ref'}},text:'private'});
 assert.throws(()=>parseWeixinApiJson('{"message_id":1.5}'),/identifier/);
 assert.throws(()=>parseWeixinApiJson('{"message_id":"9007199254740993.5"}'),/identifier/);
});

test('Weixin commits cursor after admission and stores peer token only for approved sender', async () => {
  const { WeixinTransport } = await implementation(); const data = dependencies(); const cursors: string[] = []; let fail = true;
  data.deps.authorize = async route => route.senderId === 'peer';
  data.deps.admit = async input => { if (fail) throw new Error('DB failed'); data.admitted.push(input); return { duplicate: data.admitted.length > 1, run: { id: 'r' } } as any; };
  const denied = { ...weixinMessage('2'), from_user_id: 'other', context_token: 'must-not-persist' };
  const external = await endpoint((_path, body, response) => { cursors.push(body.get_updates_buf); response.end(`{"ret":0,"msgs":[${JSON.stringify(weixinMessage()).replace('"18446744073709551615"', '18446744073709551615')},${JSON.stringify(denied)}],"get_updates_buf":"next"}`); });
  const channel = new WeixinTransport(weixinConfig, data.deps, { fetch: ilinkFetch(external.origin) });
  try {
    await channel.start({ poll: false }); await assert.rejects(channel.pollOnce(), /intake/i);
    assert.equal(data.state.checkpoints.size, 0); fail = false;
    await channel.pollOnce(); await channel.pollOnce();
    assert.deepEqual(cursors, ['', '', 'next']);
    assert.equal(data.admitted[0]?.eventId, '18446744073709551615');
    assert.deepEqual(data.admitted[0]?.replyState, { accountId: 'bot-account' });
    assert.equal(data.peers.get('wechat:bot-account/peer'), 'peer-secret');
    assert.equal(data.peers.has('wechat:bot-account/other'), false);
  } finally { await channel.stop(); await external.close(); }
});

test('Weixin refuses groups, unauthorized media, and reports session expiry as reconnect required', async () => {
  const { WeixinTransport } = await implementation(); const data = dependencies(); let expired = false; let reads = 0;
  data.deps.authorize = async () => false;
  data.deps.media = { weixin: async () => { reads++; return 'extracted'; } };
  const external = await endpoint((_path, _body, response) => json(response, expired ? { ret: -14, errcode: -14, errmsg: 'expired' } : { ret: 0, msgs: [{ ...weixinMessage('1'), group_id: 'group' }, { ...weixinMessage('2'), item_list: [{ type: 2, image_item: { media: { full_url: 'https://example.com/private' } } }] }], get_updates_buf: 'next' }));
  const channel = new WeixinTransport(weixinConfig, data.deps, { fetch: ilinkFetch(external.origin) });
  try {
    await channel.start({ poll: false }); const result = await channel.pollOnce(); assert.equal(result.unsupported, 1); assert.equal(result.denied, 1); assert.equal(reads, 0);
    expired = true; await assert.rejects(channel.pollOnce(), /reconnect/i); assert.equal(channel.status().state, 'reconnect_required');
  } finally { await channel.stop(); await external.close(); }
});

test('Weixin voice text is labeled provider transcript and unavailable original is explicit', async () => {
  const { WeixinTransport } = await implementation(); const data = dependencies();
  const external = await endpoint((_path, _body, response) => json(response, { ret: 0, msgs: [{ ...weixinMessage('5'), item_list: [{ type: 1, text_item: { text: 'Listen' } }, { type: 3, voice_item: { text: 'A voice note', media: { full_url: 'https://attacker.example/audio' } } }] }], get_updates_buf: 'next' }));
  const channel = new WeixinTransport(weixinConfig, data.deps, { fetch: ilinkFetch(external.origin) });
  try { await channel.start({ poll: false }); await channel.pollOnce(); assert.match(data.admitted[0]?.text ?? '', /Listen\n.*[Pp]rovider.*transcript.*\nA voice note/); assert.match(data.admitted[0]?.text ?? '', /[Mm]edia omitted.*[Oo]riginal.*not retained/); }
  finally { await channel.stop(); await external.close(); }
});

test('Weixin sends with account/peer token and stable intent ID, retains ambiguous outcome', async () => {
  const { WeixinTransport } = await implementation(); const data = dependencies(); let uncertain = false; const messages: any[] = [];
  data.peers.set('wechat:bot-account/peer', 'private-reply-token');
  const external = await endpoint((_path, body, response, request) => {
    assert.equal(request.headers.authorization, 'Bearer test-secret'); messages.push(body.msg);
    if (uncertain) { response.destroy(); return; }
    response.end('{"ret":0,"message_id":18446744073709551615}');
  });
  const channel = new WeixinTransport(weixinConfig, data.deps, { fetch: ilinkFetch(external.origin) });
  try {
    await channel.start({ poll: false }); const request = { deliveryId: 'delivery-1', senderId: 'peer', chatId: 'peer', text: 'output' };
    const accepted = await channel.send(request); assert.equal(accepted.state, 'accepted'); assert.deepEqual(accepted.externalIds, ['18446744073709551615']);
    assert.equal(messages[0]?.context_token, 'private-reply-token'); assert.equal(messages[0]?.client_id, 'delivery-1:0');
    uncertain = true; assert.equal((await channel.send({ ...request, deliveryId: 'delivery-2' })).state, 'unknown'); assert.equal(messages.length, 2);
    assert.equal((await channel.send({ ...request, senderId: 'other', chatId: 'other' })).code, 'REPLY_TOKEN_UNAVAILABLE');
  } finally { await channel.stop(); await external.close(); }
});

test('Weixin QR uses POST login, carries verification state, rejects untrusted redirect, and persists secrets privately', async () => {
  const { WeixinQrLogin } = await implementation(); const data = dependencies(); let status = 'need_verifycode'; const requests: Array<{path: string; body: any; method: string | undefined}> = [];
  const external = await endpoint((path, body, response, request) => {
    requests.push({ path, body, method: request.method });
    if (path.includes('get_bot_qrcode')) return json(response, { qrcode: 'qr-secret', qrcode_img_content: 'https://weixin.qq.com/qr' });
    if (status === 'scaned_but_redirect') return json(response, { status, redirect_host: 'attacker.example' });
    if (status === 'confirmed') return json(response, { status, bot_token: 'account-secret', ilink_bot_id: 'bot-account', ilink_user_id: 'scanner', baseurl: 'https://ilinkai.weixin.qq.com' });
    json(response, { status });
  });
  const login = new WeixinQrLogin({ credentialRef: 'WX', appId: 'test-app', clientVersion: '2.4.10' }, data.deps.secrets, { fetch: ilinkFetch(external.origin) });
  try {
    const begin = await login.begin(); assert.equal(begin.status, 'wait'); assert.equal(requests[0]?.method, 'POST'); assert.deepEqual(requests[0]?.body.local_token_list, []);
    assert.equal((await login.poll()).status, 'need_verifycode');
    status = 'scaned'; await login.poll('1234'); assert.ok(requests[2]?.path.includes('verify_code=1234'));
    status = 'scaned_but_redirect'; await assert.rejects(login.poll(), /trusted/i);
    status = 'confirmed'; const confirmed = await login.poll(); assert.equal(confirmed.status, 'confirmed'); assert.equal((confirmed as any).bot_token, undefined);
    assert.equal(data.accounts.get('WX')?.token, 'account-secret'); assert.equal(data.accounts.get('WX')?.accountId, 'bot-account');
    assert.equal(data.peers.size, 0, 'QR account login grants no sender access');
  } finally { await external.close(); }
});

test('Weixin QR preserves network failure instead of reporting an invented waiting state', async () => {
  const { WeixinQrLogin } = await implementation(); const data = dependencies();
  const external = await endpoint((path, _body, response) => { if (path.includes('get_bot_qrcode')) json(response, { qrcode: 'q', qrcode_img_content: 'https://weixin.qq.com/qr' }); else { response.statusCode = 503; response.end('upstream failed'); } });
  const login = new WeixinQrLogin({ credentialRef: 'WX', appId: 'test-app', clientVersion: '2.4.10' }, data.deps.secrets, { fetch: ilinkFetch(external.origin) });
  try { await login.begin(); await assert.rejects(login.poll(), /unavailable/i); } finally { await external.close(); }
});
