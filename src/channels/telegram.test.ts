import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dependencies, localServer } from './test-support.test.js';
import { TelegramTransport, chunkTelegramText } from './telegram.js';
import { ChannelError, type TelegramConfig } from './types.js';

const config: TelegramConfig = { connectionId: 'tg', enabled: true, outboundEnabled: true, credentialRef: 'BOT_TOKEN' };
const update = (id: number, sender = 7, text = 'hello') => ({ update_id: id, message: { message_id: id + 100, date: 1700000000, from: { id: sender, is_bot: false, first_name: 'Sender' }, chat: { id: sender, type: 'private', first_name: 'Sender' }, text } });
const identity = { ok: true, result: { id: 123, is_bot: true, first_name: 'Bot', username: 'test_bot' } };

test('Telegram holds its offset until intake commits and replay creates one input', async () => {
  const deps = dependencies(); let fail = true;
  const admit = deps.admit; deps.admit = async input => { if (fail) throw new Error('database unavailable'); return admit(input); };
  const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: [update(10)] });
  try {
    const transport = new TelegramTransport(config, deps, { apiRoot: server.root }); await transport.start({ poll: false });
    await assert.rejects(transport.pollOnce(), /intake unavailable/i);
    assert.equal(deps.state.checkpoints.get('telegram:123')?.cursor, undefined);
    fail = false; await transport.pollOnce(); await transport.pollOnce();
    assert.equal(deps.inputs.length, 1); assert.equal(deps.inputs[0]?.messageId, '110');
    assert.equal(deps.state.checkpoints.get('telegram:123')?.cursor, '11');
    const polls = server.requests.filter(r => r.path.endsWith('getUpdates'));
    assert.equal(polls[1]?.body.offset, undefined); assert.equal(polls[2]?.body.offset, 11);
    await transport.stop();
  } finally { await server.close(); }
});

test('Telegram denies unbound sender before media retrieval and admission', async () => {
  const deps = dependencies(); let mediaReads = 0;
  deps.media = { telegram: async () => { mediaReads++; return 'private media'; } };
  const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: [{ ...update(1, 9), message: { ...update(1, 9).message, text: undefined, document: { file_id: 'secret-file', file_unique_id: 'file', file_name: 'x.txt' } } }] });
  try {
    const transport = new TelegramTransport(config, deps, { apiRoot: server.root });
    await transport.start({ poll: false }); await transport.pollOnce();
    assert.equal(mediaReads, 0); assert.equal(deps.inputs.length, 0); assert.equal(deps.state.checkpoints.get('telegram:123')?.cursor, '2'); await transport.stop();
  } finally { await server.close(); }
});

test('Telegram preserves caption, attachment references and durable media identity', async () => {
  const deps = dependencies(); const attachmentId = 'private-attachment'; let context: unknown;
  deps.media = { telegram: async (_update, _api, _signal, value) => { context = value; return { text: 'Original file retained.', attachmentIds: [attachmentId] }; } };
  const media = { ...update(8), message: { ...update(8).message, text: undefined, caption: 'Review this', photo: [{ file_id: 'photo', file_unique_id: 'unique', width: 20, height: 10 }] } };
  const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: [media] });
  const transport = new TelegramTransport(config, deps, { apiRoot: server.root });
  try {
    await transport.start({ poll: false }); await transport.pollOnce();
    assert.deepEqual(deps.inputs[0]?.attachmentIds, [attachmentId]);
    assert.equal(deps.inputs[0]?.text, 'Review this\nOriginal file retained.');
    assert.deepEqual(context, { route: { connectionId: 'tg', platform: 'telegram', senderId: '7', chatId: '7' }, eventId: '8', messageId: '108' });
  } finally { await transport.stop(); await server.close(); }
});

test('Telegram unsupported media preserves caption with explicit omitted-media notice', async () => {
  const deps = dependencies();
  const media = { ...update(8), message: { ...update(8).message, text: undefined, caption: 'Review this', sticker: { file_id: 's', file_unique_id: 'u', type: 'regular', width: 10, height: 10, is_animated: false, is_video: false } } };
  const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: [media] });
  const transport = new TelegramTransport(config, deps, { apiRoot: server.root });
  try { await transport.start({ poll: false }); await transport.pollOnce(); assert.match(deps.inputs[0]?.text ?? '', /Review this\n.*[Mm]edia omitted/); }
  finally { await transport.stop(); await server.close(); }
});

test('Telegram rechecks sender grant after media extraction before admission', async () => {
  const deps = dependencies(); let approved = true;
  deps.authorize = async () => approved;
  deps.media = { telegram: async () => { approved = false; return 'private media'; } };
  const media = { ...update(8), message: { ...update(8).message, text: undefined, photo: [{ file_id: 'photo', file_unique_id: 'u', width: 10, height: 10 }] } };
  const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: [media] });
  const transport = new TelegramTransport(config, deps, { apiRoot: server.root });
  try { await transport.start({ poll: false }); assert.equal((await transport.pollOnce()).denied, 1); assert.equal(deps.inputs.length, 0); }
  finally { await transport.stop(); await server.close(); }
});

test('Telegram accepts a lower randomized update after a week of idle time', async () => {
  const deps = dependencies();
  deps.state.checkpoints.set('telegram:123', { cursor: '900', lastEventAt: Date.now() - 8 * 86400000 });
  const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: [update(2)] });
  try {
    const transport = new TelegramTransport(config, deps, { apiRoot: server.root }); await transport.start({ poll: false }); await transport.pollOnce();
    assert.equal(server.requests.find(r => r.path.endsWith('getUpdates'))?.body.offset, undefined);
    assert.equal(deps.inputs.length, 1); assert.equal(deps.state.checkpoints.get('telegram:123')?.cursor, '3');
    await transport.stop();
  } finally { await server.close(); }
});

test('Telegram account lease blocks second poller and identity cannot silently rotate', async () => {
  const deps = dependencies(); const server = await localServer(() => identity);
  try {
    const first = new TelegramTransport(config, deps, { apiRoot: server.root }); await first.start({ poll: false });
    const second = new TelegramTransport({ ...config, connectionId: 'other' }, deps, { apiRoot: server.root });
    await assert.rejects(second.start({ poll: false }), /lease/i); await first.stop();
    deps.state.identities.set('tg', 'telegram:999');
    const rotated = new TelegramTransport(config, deps, { apiRoot: server.root }); await assert.rejects(rotated.start({ poll: false }), /identity/i);
    assert.equal(rotated.status().state, 'reconnect_required'); await second.stop(); await rotated.stop();
  } finally { await server.close(); }
});

test('Telegram reports 429 as known rejection and disconnected send as unknown without retry', async () => {
  const deps = dependencies(); let sends = 0;
  const server = await localServer(req => {
    if (req.path.endsWith('getMe')) return identity;
    sends++; return sends === 1 ? { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 8 } } : 'disconnect';
  });
  try {
    const transport = new TelegramTransport(config, deps, { apiRoot: server.root }); await transport.start({ poll: false });
    const request = { chatId: '7', senderId: '7', text: 'reply', deliveryId: 'd' };
    const known = await transport.send(request); assert.equal(known.state, 'failed'); assert.equal(known.retryAfterSeconds, 8);
    const uncertain = await transport.send(request); assert.equal(uncertain.state, 'unknown'); assert.equal(sends, 2);
    await transport.stop();
  } finally { await server.close(); }
});

test('Telegram chunks preserve text and surrogate pairs, and returns every accepted message ID', async () => {
  const text = 'a'.repeat(4095) + '😀' + 'b'.repeat(12); const chunks = chunkTelegramText(text);
  assert.equal(chunks.join(''), text); assert.ok(chunks.every(c => c.length <= 4096)); assert.ok(!chunks[0]?.endsWith('\ud83d'));
  const deps = dependencies(); let id = 200;
  const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: { message_id: id++ } });
  try {
    const transport = new TelegramTransport(config, deps, { apiRoot: server.root }); await transport.start({ poll: false });
    const outcome = await transport.send({ chatId: '7', senderId: '7', text, deliveryId: 'd' });
    assert.deepEqual(outcome, { state: 'accepted', externalIds: ['200', '201'] });
    assert.equal(server.requests.filter(r => r.path.endsWith('sendMessage')).map(r => r.body.text).join(''), text); await transport.stop();
  } finally { await server.close(); }
});

for (const admissionFails of [false, true]) test(`Telegram stop holds ownership until pending webhook admission ${admissionFails ? 'fails' : 'commits'}`, async () => {
  const deps = dependencies(); let admitStarted!: () => void; let releaseAdmission!: () => void;
  const admitting = new Promise<void>(resolve => { admitStarted = resolve; });
  const admissionGate = new Promise<void>(resolve => { releaseAdmission = resolve; });
  const admit = deps.admit;
  deps.admit = async input => { admitStarted(); await admissionGate; if (admissionFails) throw new Error('commit failed'); return admit(input); };
  // Inject only the upstream HTTP boundary; this test opens no server and never polls or sends.
  const requests: string[] = [];
  const fetcher = (async url => {
    const path = new URL(String(url)).pathname; requests.push(path);
    assert.ok(path.endsWith('/getMe'), 'no polling or outbound API calls');
    return new Response(JSON.stringify(identity), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const transport = new TelegramTransport({ ...config, intake: 'webhook', webhookSecretRef: 'WEBHOOK_SECRET' }, deps, { fetch: fetcher });
  const poller = new TelegramTransport({ ...config, connectionId: 'replacement' }, deps, { fetch: fetcher });
  let webhook: ReturnType<TelegramTransport['acceptWebhook']> | undefined; let stopping: Promise<void> | undefined;
  try {
    await transport.start({ poll: false });
    webhook = transport.acceptWebhook('protected-hook', update(1)); await admitting;
    let stopped = false; stopping = transport.stop().then(() => { stopped = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(stopped, false, 'stop waits for durable admission');
    assert.deepEqual(await transport.acceptWebhook('protected-hook', update(2)), { status: 503, code: 'CHANNEL_DISABLED' });
    await assert.rejects(poller.start({ poll: false }), error => error instanceof ChannelError && error.code === 'ACCOUNT_LEASE_HELD');
    await assert.rejects(transport.start({ poll: false }), error => error instanceof ChannelError && error.code === 'CHANNEL_ALREADY_STARTED');
    assert.equal(requests.length, 2); assert.equal(deps.inputs.length, 0);
    releaseAdmission();
    const outcome = await webhook; await stopping;
    if (admissionFails) assert.deepEqual(outcome, { status: 503, code: 'INTAKE_UNAVAILABLE' });
    else assert.deepEqual(outcome, { status: 200, result: { admitted: 1, duplicate: 0, denied: 0, unsupported: 0 } });
    assert.equal(deps.inputs.length, admissionFails ? 0 : 1); assert.equal(deps.state.checkpoints.size, 0);
    assert.equal(transport.status().state, 'disabled'); assert.equal(deps.state.leases.size, 0);
    await poller.start({ poll: false }); assert.equal(poller.status().state, 'ready');
    assert.equal(requests.length, 3);
  } finally {
    releaseAdmission(); await webhook; await stopping; await transport.stop(); await poller.stop();
  }
});

test('Telegram webhook validates secret and acknowledges only committed admission', async () => {
  const deps = dependencies(); const server = await localServer(() => identity);
  try {
    const transport = new TelegramTransport({ ...config, intake: 'webhook', webhookSecretRef: 'WEBHOOK_SECRET' }, deps, { apiRoot: server.root }); await transport.start({ poll: false });
    assert.equal((await transport.acceptWebhook('wrong', update(1))).status, 401); assert.equal(deps.inputs.length, 0);
    deps.admit = async () => { throw new Error('commit failed'); };
    assert.equal((await transport.acceptWebhook('protected-hook', update(1))).status, 503);
    assert.equal(server.requests.filter(r => r.path.endsWith('sendMessage')).length, 0); await transport.stop();
  } finally { await server.close(); }
});
