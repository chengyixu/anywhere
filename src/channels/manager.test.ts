import { test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import type { Resource } from '../contracts/index.js';
import { ChannelManager, TelegramTransport, WeixinTransport, WeixinQrLogin, parseWeixinApiJson, channelConfigFromResource } from './index.js';
import { dependencies, localServer } from './test-support.test.js';
import { ChannelError } from './types.js';
const identity = { ok: true, result: { id: 123, is_bot: true, first_name: 'Bot' } };
const tg = { connectionId: 'tg', platform: 'telegram' as const, enabled: true, credentialRef: 'BOT_TOKEN' };
const wx = { connectionId: 'wx', enabled: true, outboundEnabled: true, credentialRef: 'WX_TOKEN', accountId: 'bot', baseUrl: 'https://ilinkai.weixin.qq.com', appId: 'bot', clientVersion: '2.4.10' };
function resource(enabled = true, config: Record<string, unknown> = { platform: 'telegram', credentialRef: 'BOT_TOKEN' }): Resource {
  return { id: 'tg', ownerId: 'owner', kind: 'social', name: 'Social', enabled, config, capabilities: [], revision: 1, createdAt: '2026-10-14T00:00:00Z', updatedAt: '2026-10-14T00:00:00Z' };
}
const update = (id = 1, text = 'hello') => ({ update_id: id, message: { message_id: id, date: 1700000000, from: { id: 7, is_bot: false, first_name: 'User' }, chat: { id: 7, type: 'private' }, text } });
const message = { message_id: '1', from_user_id: 'peer', to_user_id: 'bot', create_time_ms: 1700000000000, message_type: 1, message_state: 2, context_token: 'private', item_list: [{ type: 1, text_item: { text: 'hello' } }] };

for (const platform of ['telegram','wechat'] as const) test(`${platform} acknowledges an already-admitted event from a previous binding without exposing its run`, async () => {
  const deps=dependencies();deps.admit=async()=>{throw Object.assign(new Error('Previously admitted under another binding'),{code:'SOCIAL_EVENT_REBOUND'});};
  const server=await localServer(req=>platform==='telegram'?req.path.endsWith('getMe')?identity:{ok:true,result:[update()]}:{msgs:[message],get_updates_buf:'next'});
  const transport=platform==='telegram'?new TelegramTransport(tg,deps,{apiRoot:server.root}):new WeixinTransport(wx,deps,{fetch:server.fetch});
  try{await transport.start({poll:false});const result=await transport.pollOnce();assert.equal(result.duplicate,1);assert.equal(result.admitted,0);assert.equal(deps.inputs.length,0);assert.equal(deps.state.checkpoints.get(platform==='telegram'?'telegram:123':'wechat:bot')?.cursor,platform==='telegram'?'2':'next');}
  finally{await transport.stop();await server.close();}
});

test('manager defaults outbound off, never resolves disabled secrets, stops removed and disabled accounts', async () => {
  const deps = dependencies(); const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: [] });
  const manager = new ChannelManager(deps, { telegram: { apiRoot: server.root } });
  try {
    let reads = 0; const resolve = deps.secrets.resolve.bind(deps.secrets); deps.secrets.resolve = async ref => { reads++; return resolve(ref); };
    await manager.reconcile([resource(false)], { poll: false }); assert.equal(reads, 0); assert.equal(server.requests.length, 0);
    await manager.reconcile([resource()], { poll: false }); assert.equal(manager.status()[0]?.state, 'ready'); assert.equal(reads, 1);
    const binding = { ...resource(), id: 'binding', config: { connectionId: 'tg', senderId: '7', chatId: '7', threadId: 'thread' } };
    await manager.reconcile([resource(), binding], { poll: false }); assert.equal(reads, 1, 'unchanged ready config does not restart; conversation bindings are not receivers');
    assert.equal((await manager.send('tg', { deliveryId: 'd', senderId: '7', chatId: '7', text: 'reply' })).code, 'CHANNEL_DISABLED');
    assert.equal(server.requests.length, 1);
    await manager.reconcile([resource(false)], { poll: false }); assert.equal(manager.status()[0]?.state, 'disabled'); assert.equal(deps.state.leases.size, 0);
    await manager.reconcile([], { poll: false }); assert.deepEqual(manager.status(), []);
    assert.equal((await manager.send('missing', { deliveryId: 'd', senderId: '7', chatId: '7', text: 'reply' })).code, 'CHANNEL_DISABLED');
    assert.equal(channelConfigFromResource(resource()).outboundEnabled, false);
    assert.equal(channelConfigFromResource(resource(true, { platform: 'telegram', credentialRef: 'BOT_TOKEN', removed: true })).enabled, false);
    assert.throws(() => channelConfigFromResource(resource(true, { platform: 'telegram', credentialRef: 'BOT_TOKEN', outboundEnabled: 'true' })), /boolean/);
  } finally { await manager.stop(); await server.close(); }
});

for (const platform of ['telegram', 'wechat'] as const) {
  const connection = platform === 'telegram' ? resource() : { ...resource(), id: 'wx', config: { platform, credentialRef: wx.credentialRef, accountId: wx.accountId, baseUrl: wx.baseUrl, appId: wx.appId, clientVersion: wx.clientVersion } };
  const accountKey = platform === 'telegram' ? 'telegram:123' : 'wechat:bot';
  const credentialRef = platform === 'telegram' ? 'BOT_TOKEN' : 'WX_TOKEN';
  for (const failure of ['credential', 'lease'] as const) test(`manager retries unchanged inactive ${platform} after transient ${failure} startup failure`, async () => {
    const deps = dependencies(); const token = deps.secrets.refs.get(credentialRef)!;
    if (failure === 'credential') deps.secrets.refs.delete(credentialRef);
    else await deps.state.acquireLease(accountKey, 'other-receiver', 120_000);
    const server = await localServer(req => platform === 'telegram' ? req.path.endsWith('getMe') ? identity : { ok: true, result: [update()] } : { ret: 0, msgs: [message], get_updates_buf: 'next' });
    const manager = new ChannelManager(deps, { telegram: { apiRoot: server.root }, weixin: { fetch: server.fetch } });
    try {
      await manager.reconcile([connection], { poll: false });
      assert.equal(manager.status()[0]?.state, 'degraded');
      assert.equal(manager.status()[0]?.code, failure === 'credential' ? 'CREDENTIAL_UNAVAILABLE' : 'ACCOUNT_LEASE_HELD');
      if (failure === 'credential') deps.secrets.refs.set(credentialRef, token);
      else await deps.state.releaseLease(accountKey, 'other-receiver');
      await manager.reconcile([connection], { poll: false });
      assert.equal(manager.status()[0]?.state, 'ready');
      assert.equal((await manager.pollOnce(connection.id)).admitted, 1);
      assert.equal(deps.inputs[0]?.text, 'hello'); assert.equal(deps.inputs[0]?.platform, platform);
      assert.equal(deps.state.checkpoints.get(accountKey)?.cursor, platform === 'telegram' ? '2' : 'next');
      const holder = deps.state.leases.get(accountKey)?.holder; const requests = server.requests.length;
      await manager.reconcile([connection], { poll: false });
      assert.equal(deps.state.leases.get(accountKey)?.holder, holder, 'active ready receiver keeps ownership');
      assert.equal(server.requests.length, requests);
    } finally { await manager.stop(); await server.close(); }
  });

  test(`manager preserves unchanged actively polling degraded ${platform} until it recovers`, async () => {
    const deps = dependencies(); const admit = deps.admit;
    let failed!: () => void; let committed!: () => void;
    const failedAdmission = new Promise<void>(resolve => { failed = resolve; });
    const recovery = new Promise<void>(resolve => { committed = resolve; });
    deps.admit = async () => { failed(); throw new Error('intake temporarily unavailable'); };
    const commit = deps.state.commitCheckpoint.bind(deps.state);
    deps.state.commitCheckpoint = async (...args) => { await commit(...args); committed(); };
    const server = await localServer(req => platform === 'telegram' ? req.path.endsWith('getMe') ? identity : { ok: true, result: [update()] } : { ret: 0, msgs: [message], get_updates_buf: 'next' });
    const manager = new ChannelManager(deps, { telegram: { apiRoot: server.root }, weixin: { fetch: server.fetch } });
    try {
      await manager.reconcile([connection]); await failedAdmission;
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(manager.status()[0]?.state, 'degraded'); assert.equal(manager.status()[0]?.code, 'INTAKE_UNAVAILABLE');
      const holder = deps.state.leases.get(accountKey)?.holder;
      await manager.reconcile([connection]);
      assert.equal(deps.state.leases.get(accountKey)?.holder, holder, 'active degraded receiver is not restarted');
      assert.equal(manager.status()[0]?.state, 'degraded');
      deps.admit = admit; await recovery;
      assert.equal(deps.inputs[0]?.text, 'hello');
      assert.equal(deps.state.checkpoints.get(accountKey)?.cursor, platform === 'telegram' ? '2' : 'next');
    } finally { await manager.stop(); await server.close(); }
  });

  test(`manager keeps unchanged ${platform} identity mismatch gated on reconnect`, async () => {
    const deps = dependencies(); deps.state.identities.set(connection.id, 'previous-account');
    const server = await localServer(() => identity);
    const manager = new ChannelManager(deps, { telegram: { apiRoot: server.root }, weixin: { fetch: server.fetch } });
    try {
      await manager.reconcile([connection], { poll: false });
      assert.equal(manager.status()[0]?.state, 'reconnect_required'); assert.equal(manager.status()[0]?.code, 'ACCOUNT_IDENTITY_CHANGED');
      const requests = server.requests.length;
      await manager.reconcile([connection], { poll: false });
      assert.equal(server.requests.length, requests); assert.equal(deps.state.leases.size, 0);
      await assert.rejects(manager.pollOnce(connection.id), error => error instanceof ChannelError && error.code === 'CHANNEL_DISABLED');
      assert.equal(deps.inputs.length, 0);
    } finally { await manager.stop(); await server.close(); }
  });
}

test('disabling a malformed resource still stops the existing account receiver', async () => {
  const deps = dependencies(); const server = await localServer(() => identity);
  const manager = new ChannelManager(deps, { telegram: { apiRoot: server.root } });
  try {
    await manager.reconcile([resource()], { poll: false }); assert.equal(deps.state.leases.size, 1);
    await manager.reconcile([resource(false, {})], { poll: false });
    assert.equal(deps.state.leases.size, 0); assert.equal(manager.status()[0]?.state, 'disabled');
    assert.equal(manager.status()[0]?.platform, 'telegram');
  } finally { await manager.stop(); await server.close(); }
});

test('mixed resources isolate incomplete disabled and invalid enabled accounts from healthy receivers', async () => {
  const deps = dependencies(); const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: [update()] });
  const manager = new ChannelManager(deps, { telegram: { apiRoot: server.root }, weixin: { fetch: server.fetch } });
  const draft = { ...resource(false, { platform: 'wechat', credentialRef: 'WX_TOKEN', appId: wx.appId, clientVersion: wx.clientVersion }), id: 'draft' };
  const invalid = { ...draft, id: 'invalid', enabled: true, config: { ...draft.config, credentialRef: 'private-reference' } };
  const binding = { ...resource(), id: 'binding', config: { connectionId: 'tg', senderId: '7', chatId: '7', threadId: 'thread' } };
  try {
    let reads = 0; const resolve = deps.secrets.resolve.bind(deps.secrets); deps.secrets.resolve = async ref => { reads++; return resolve(ref); };
    assert.throws(() => channelConfigFromResource(draft), error => error instanceof ChannelError && error.code === 'INVALID_CONFIG');
    await manager.reconcile([draft, invalid, binding, resource()], { poll: false });
    assert.deepEqual(manager.status().find(status => status.connectionId === draft.id), { connectionId: 'draft', platform: 'wechat', state: 'disabled', capabilities: [] });
    assert.deepEqual(manager.status().find(status => status.connectionId === invalid.id), { connectionId: 'invalid', platform: 'wechat', state: 'degraded', capabilities: [], code: 'INVALID_CONFIG' });
    assert.equal(manager.status().find(status => status.connectionId === 'tg')?.state, 'ready'); assert.equal(manager.status().length, 3);
    assert.equal(reads, 1); assert.equal((await manager.pollOnce('tg')).admitted, 1);
    assert.equal((await manager.send(draft.id, { deliveryId: 'draft-send', senderId: 'peer', chatId: 'peer', text: 'hello' })).code, 'CHANNEL_DISABLED');
    assert.ok(!JSON.stringify(manager.status()).includes('private-reference'));
    const holder = deps.state.leases.get('telegram:123')?.holder;
    await manager.reconcile([invalid, resource(), draft], { poll: false });
    assert.equal(deps.state.leases.get('telegram:123')?.holder, holder); assert.equal(reads, 1);
    await manager.disable(invalid.id); assert.equal(manager.status().find(status => status.connectionId === invalid.id)?.state, 'disabled');
    assert.equal(manager.status().find(status => status.connectionId === invalid.id)?.code, undefined);
    await manager.remove(invalid.id); assert.equal(manager.status().some(status => status.connectionId === invalid.id), false);
    await manager.reconcile([resource()], { poll: false }); assert.deepEqual(manager.status().map(status => status.connectionId), ['tg']);
  } finally { await manager.stop(); await server.close(); }
});

for (const platform of ['telegram', 'wechat'] as const) test(`invalid enabled ${platform} stops its old receiver, keeps healthy peers and recovers after repair`, async () => {
  const deps = dependencies(); const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ret: 0, msgs: [message], get_updates_buf: 'next' });
  const manager = new ChannelManager(deps, { telegram: { apiRoot: server.root }, weixin: { fetch: server.fetch } });
  const wechat = { ...resource(true, { platform: 'wechat', credentialRef: wx.credentialRef, accountId: wx.accountId, baseUrl: wx.baseUrl, appId: wx.appId, clientVersion: wx.clientVersion, outboundEnabled: true }), id: 'wx' };
  const telegram = resource(true, { platform: 'telegram', credentialRef: 'BOT_TOKEN', outboundEnabled: true, intake: 'webhook', webhookSecretRef: 'BOT_TOKEN' });
  const connection = platform === 'telegram' ? telegram : wechat;
  const peer = platform === 'telegram' ? wechat : telegram;
  const accountKey = platform === 'telegram' ? 'telegram:123' : 'wechat:bot';
  const peerKey = platform === 'telegram' ? 'wechat:bot' : 'telegram:123';
  const invalidConfig = { ...connection.config }; delete invalidConfig[platform === 'telegram' ? 'webhookSecretRef' : 'accountId'];
  try {
    await manager.reconcile([connection, peer], { poll: false }); assert.equal(deps.state.leases.size, 2);
    const peerHolder = deps.state.leases.get(peerKey)?.holder;
    await manager.reconcile([{ ...connection, config: invalidConfig }, peer], { poll: false });
    assert.equal(deps.state.leases.has(accountKey), false); assert.equal(deps.state.leases.get(peerKey)?.holder, peerHolder);
    assert.deepEqual(manager.status().find(status => status.connectionId === connection.id), { connectionId: connection.id, platform, state: 'degraded', capabilities: [], code: 'INVALID_CONFIG' });
    await assert.rejects(manager.pollOnce(connection.id), error => error instanceof ChannelError && error.code === 'CHANNEL_DISABLED');
    assert.equal((await manager.send(connection.id, { deliveryId: 'd', senderId: '7', chatId: '7', text: 'reply' })).code, 'CHANNEL_DISABLED');
    assert.equal((await manager.acceptTelegramWebhook(connection.id, 'token', update())).status, 503);
    const requests = server.requests.length;
    await manager.reconcile([{ ...connection, config: invalidConfig }, peer], { poll: false }); assert.equal(server.requests.length, requests);
    await manager.reconcile([connection, peer], { poll: false });
    assert.equal(manager.status().find(status => status.connectionId === connection.id)?.state, 'ready'); assert.equal(deps.state.leases.size, 2);
    await manager.reconcile([{ ...connection, config: { platform, removed: true } }, peer], { poll: false });
    assert.equal(manager.status().find(status => status.connectionId === connection.id)?.state, 'disabled'); assert.equal(deps.state.leases.has(accountKey), false);
    await manager.reconcile([connection, peer], { poll: false }); assert.equal(deps.state.leases.size, 2);
    await manager.reconcile([peer], { poll: false }); assert.equal(manager.status().some(status => status.connectionId === connection.id), false); assert.equal(deps.state.leases.has(accountKey), false);
    assert.equal(deps.state.leases.get(peerKey)?.holder, peerHolder);
  } finally { await manager.stop(); await server.close(); }
});

test('stop aborts an active Telegram long poll and an active send before releasing ownership', async () => {
  const deps = dependencies(); let pollStarted!: () => void; let sendStarted!: () => void;
  const polling = new Promise<void>(resolve => { pollStarted = resolve; });
  const sending = new Promise<void>(resolve => { sendStarted = resolve; });
  const server = await localServer(async req => {
    if (req.path.endsWith('getMe')) return identity;
    if (req.path.endsWith('getUpdates')) pollStarted(); else sendStarted();
    return new Promise(() => undefined);
  });
  const transport = new TelegramTransport({ ...tg, outboundEnabled: true }, deps, { apiRoot: server.root });
  try {
    await transport.start({ poll: false });
    const poll = transport.pollOnce(); const rejectedPoll = assert.rejects(poll, /unavailable/);
    const send = transport.send({ deliveryId: 'd', senderId: '7', chatId: '7', text: 'reply' });
    await Promise.all([polling, sending]); await transport.stop();
    await rejectedPoll; assert.equal((await send).state, 'unknown'); assert.equal(deps.state.leases.size, 0);
    assert.equal(transport.status().state, 'disabled');
  } finally { await transport.stop(); await server.close(); }
});

test('a receiver cannot reacquire an expired lease or admit after losing it', async () => {
  const deps = dependencies(); const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: [update()] });
  const transport = new TelegramTransport(tg, deps, { apiRoot: server.root });
  try {
    await transport.start({ poll: false }); deps.state.leases.get('telegram:123')!.expires = Date.now() - 1;
    await assert.rejects(transport.pollOnce(), /lease lost/i); assert.equal(transport.status().state, 'degraded');
    assert.equal(deps.inputs.length, 0); assert.equal(server.requests.length, 1);
  } finally { await transport.stop(); await server.close(); }
});

test('checkpoint failure replays durable admission, then successfully commits the offset', async () => {
  const deps = dependencies(); let fail = true; const commit = deps.state.commitCheckpoint.bind(deps.state);
  deps.state.commitCheckpoint = async (...args) => { if (fail) throw new Error('state unavailable'); await commit(...args); };
  const server = await localServer(req => req.path.endsWith('getMe') ? identity : { ok: true, result: [update()] });
  const transport = new TelegramTransport(tg, deps, { apiRoot: server.root });
  try {
    await transport.start({ poll: false }); await assert.rejects(transport.pollOnce(), /checkpoint/); assert.equal(deps.inputs.length, 1);
    assert.equal(deps.state.checkpoints.size, 0); fail = false;
    assert.equal((await transport.pollOnce()).duplicate, 1); assert.equal(deps.inputs.length, 1); assert.equal(deps.state.checkpoints.get('telegram:123')?.cursor, '2');
  } finally { await transport.stop(); await server.close(); }
});

test('Telegram direct message topics route separately and revoked senders cause no outbound request', async () => {
  const deps = dependencies(); const routed = { ...update(), message: { ...update().message, direct_messages_topic: { topic_id: 22 } } };
  const server = await localServer(req => req.path.endsWith('getMe') ? identity : req.path.endsWith('getUpdates') ? { ok: true, result: [routed] } : { ok: true, result: { message_id: 55 } });
  const transport = new TelegramTransport({ ...tg, outboundEnabled: true }, deps, { apiRoot: server.root });
  try {
    await transport.start({ poll: false }); await transport.pollOnce();
    assert.equal(deps.inputs[0]?.topicKind, 'direct_messages_topic'); assert.equal(deps.inputs[0]?.topicId, '22');
    const request = { deliveryId: 'd', senderId: '7', chatId: '7', topicId: '22', topicKind: 'direct_messages_topic', text: 'reply' };
    assert.equal((await transport.send(request)).state, 'accepted');
    assert.equal(server.requests.find(req => req.path.endsWith('sendMessage'))?.body.direct_messages_topic_id, 22);
    deps.authorize = async () => false; assert.equal((await transport.send(request)).code, 'SENDER_DENIED');
    assert.equal(server.requests.filter(req => req.path.endsWith('sendMessage')).length, 1);
  } finally { await transport.stop(); await server.close(); }
});

test('Telegram partial send records accepted IDs and stops on unknown outcome', async () => {
  const deps = dependencies(); let sends = 0;
  const server = await localServer(req => {
    if (req.path.endsWith('getMe')) return identity;
    return ++sends === 1 ? { ok: true, result: { message_id: 50 } } : 'disconnect';
  });
  const transport = new TelegramTransport({ ...tg, outboundEnabled: true }, deps, { apiRoot: server.root });
  try {
    await transport.start({ poll: false }); const outcome = await transport.send({ deliveryId: 'd', senderId: '7', chatId: '7', text: 'a'.repeat(9000) });
    assert.equal(outcome.state, 'unknown'); assert.deepEqual(outcome.externalIds, ['50']); assert.equal(sends, 2);
  } finally { await transport.stop(); await server.close(); }
});

test('enabled transports automatically long poll and commit canonical input without a separate agent', async () => {
  for (const platform of ['telegram', 'wechat'] as const) {
    const deps = dependencies(); let committed!: () => void;
    const commitReady = new Promise<void>(resolve => { committed = resolve; });
    const commit = deps.state.commitCheckpoint.bind(deps.state);
    deps.state.commitCheckpoint = async (...args) => { await commit(...args); committed(); };
    const server = await localServer(req => platform === 'telegram' ? req.path.endsWith('getMe') ? identity : { ok: true, result: [update()] } : { ret: 0, msgs: [message], get_updates_buf: 'next' });
    const transport = platform === 'telegram' ? new TelegramTransport(tg, deps, { apiRoot: server.root }) : new WeixinTransport(wx, deps, { fetch: server.fetch });
    try {
      await transport.start(); await commitReady;
      assert.equal(deps.inputs[0]?.text, 'hello'); assert.equal(deps.inputs[0]?.platform, platform);
      assert.equal(deps.state.checkpoints.get(platform === 'telegram' ? 'telegram:123' : 'wechat:bot')?.cursor, platform === 'telegram' ? '2' : 'next');
    } finally { await transport.stop(); await server.close(); }
  }
});

test('Weixin accepts successful polls without ret and commits only after admission',async()=>{
 const deps=dependencies();let empty=false;
 const server=await localServer(()=>empty?{msgs:[],get_updates_buf:'empty',sync_buf:'compat'}:{msgs:[message],get_updates_buf:'received'});
 const transport=new WeixinTransport(wx,deps,{fetch:server.fetch});
 try{await transport.start({poll:false});const result=await transport.pollOnce();assert.equal(result.admitted,1);assert.equal(deps.inputs[0]?.text,'hello');assert.equal(deps.state.checkpoints.get('wechat:bot')?.cursor,'received');empty=true;await transport.pollOnce();assert.equal(deps.state.checkpoints.get('wechat:bot')?.cursor,'empty');assert.equal(transport.status().state,'ready');}
 finally{await transport.stop();await server.close();}
});

test('Weixin accepts successful sends without ret while preserving explicit failures',async()=>{
 const deps=dependencies();deps.secrets.peers.set('wechat:bot/peer','private-context');let failure=false;
 const server=await localServer(()=>failure?{ret:1}:{message_id:'42'});const transport=new WeixinTransport({...wx,outboundEnabled:true},deps,{fetch:server.fetch});
 try{await transport.start({poll:false});assert.equal((await transport.send({deliveryId:'without-ret',senderId:'peer',chatId:'peer',text:'test'})).state,'accepted');failure=true;assert.equal((await transport.send({deliveryId:'rejected',senderId:'peer',chatId:'peer',text:'test'})).state,'failed');}
 finally{await transport.stop();await server.close();}
});

test('Weixin stop aborts a held long poll and releases its account lease', async () => {
  const deps = dependencies(); let arrived!: () => void;
  const requestReady = new Promise<void>(resolve => { arrived = resolve; });
  const server = await localServer(() => { arrived(); return new Promise(() => undefined); });
  const transport = new WeixinTransport(wx, deps, { fetch: server.fetch });
  try {
    await transport.start({ poll: false }); const poll = assert.rejects(transport.pollOnce(), /unavailable/);
    await requestReady; await transport.stop(); await poll;
    assert.equal(transport.status().state, 'disabled'); assert.equal(deps.state.leases.size, 0); assert.equal(deps.state.checkpoints.size, 0);
  } finally { await transport.stop(); await server.close(); }
});

test('Weixin secret failure leaves cursor unacknowledged, with no token in the input', async () => {
  const deps = dependencies(); let fail = true; const save = deps.secrets.savePeerToken.bind(deps.secrets);
  deps.secrets.savePeerToken = async (...args) => { if (fail) throw new Error('secret storage failed'); await save(...args); };
  const server = await localServer(() => ({ ret: 0, msgs: [message], get_updates_buf: 'next' }));
  const transport = new WeixinTransport(wx, deps, { fetch: server.fetch });
  try {
    await transport.start({ poll: false }); await assert.rejects(transport.pollOnce(), /credential storage unavailable/);
    assert.equal(deps.inputs.length, 0); assert.equal(deps.state.checkpoints.size, 0); fail = false;
    await transport.pollOnce(); assert.equal(deps.state.checkpoints.get('wechat:bot')?.cursor, 'next');
    assert.deepEqual(deps.inputs[0]?.replyState, { accountId: 'bot' }); assert.ok(!JSON.stringify(deps.inputs[0]).includes('private'));
  } finally { await transport.stop(); await server.close(); }
});

test('Weixin reports media honestly, rejects wrong recipient and refuses revoked sender sends', async () => {
  const deps = dependencies(); const voice = { ...message, item_list: [{ type: 3, voice_item: { text: 'upstream transcript' } }] };
  const server = await localServer(() => ({ ret: 0, msgs: [voice, { ...message, message_id: '2', to_user_id: 'other' }], get_updates_buf: 'next' }));
  const transport = new WeixinTransport(wx, deps, { fetch: server.fetch });
  try {
    await transport.start({ poll: false }); const result = await transport.pollOnce(); assert.equal(result.unsupported, 2); assert.equal(deps.inputs.length, 1);assert.match(deps.inputs[0]!.text,/provider voice transcript/);assert.match(deps.inputs[0]!.text,/original file not retained/);
    assert.deepEqual(transport.status().capabilities, ['text.receive', 'text.send']);
    deps.authorize = async () => false; deps.secrets.peers.set('wechat:bot/peer', 'private');
    assert.equal((await transport.send({ deliveryId: 'd', senderId: 'peer', chatId: 'peer', text: 'reply' })).code, 'SENDER_DENIED');
    assert.equal(server.requests.length, 1);
  } finally { await transport.stop(); await server.close(); }
});

test('Weixin ret-only send is accepted without a fabricated external ID, and metadata matches protocol', async () => {
  const deps = dependencies(); deps.secrets.peers.set('wechat:bot/peer', 'private');
  const server = await localServer(() => ({ ret: 0 })); const transport = new WeixinTransport(wx, deps, { fetch: server.fetch });
  try {
    await transport.start({ poll: false }); assert.deepEqual(await transport.send({ deliveryId: 'd', senderId: 'peer', chatId: 'peer', text: 'reply' }), { state: 'accepted', externalIds: [] });
    const request = server.requests[0]!; assert.equal(request.headers['ilink-app-clientversion'], String(2 * 65536 + 4 * 256 + 10));
    assert.equal(request.headers.authorizationtype, 'ilink_bot_token'); assert.match(Buffer.from(String(request.headers['x-wechat-uin']), 'base64').toString(), /^\d+$/);
    assert.deepEqual(request.body.base_info, { channel_version: '2.4.10', bot_agent: 'Anywhere/0.1.0' });
  } finally { await transport.stop(); await server.close(); }
});

test('Weixin QR follows only explicitly trusted hosts and keeps verification through transient failure', async () => {
  const deps = dependencies(); let polls = 0; const urls: string[] = [];
  const server = await localServer(req => {
    if (req.path.includes('get_bot_qrcode')) return { qrcode: 'nonce', qrcode_img_content: 'display' };
    polls++;
    if (polls === 1) return { status: 'need_verifycode' };
    if (polls === 2) return 'disconnect';
    if (polls === 3) return { status: 'scaned_but_redirect', redirect_host: 'region.weixin.qq.com' };
    return { status: 'scaned' };
  });
  const login = new WeixinQrLogin({ credentialRef: 'WX', appId: 'bot', clientVersion: '2.4.10' }, deps.secrets, { trustedHosts: ['region.weixin.qq.com'], fetch: ((url, init) => { urls.push(String(url)); return server.fetch(url, init); }) as typeof fetch });
  try {
    await login.begin(); await login.poll(); await assert.rejects(login.poll('1234'), /unavailable/); await login.poll(); await login.poll();
    assert.ok(urls[3]?.includes('verify_code=1234')); assert.ok(urls[4]?.startsWith('https://region.weixin.qq.com/')); assert.ok(urls[4]?.includes('verify_code=1234'));
    assert.equal(deps.secrets.peers.size, 0);
  } finally { login.cancel(); await server.close(); }
});

test('Weixin HTTP redirects never forward pairing material to another destination', async () => {
  const deps = dependencies(); const destination = await localServer(() => { throw new Error('must not receive redirected request'); });
  const redirect = createServer((_request, response) => { response.writeHead(302, { Location: `${destination.root}/stolen` }); response.end(); });
  await new Promise<void>(resolve => redirect.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(redirect.address() as AddressInfo).port}`;
  const login = new WeixinQrLogin({ credentialRef: 'WX', appId: 'bot', clientVersion: '2.4.10' }, deps.secrets, { fetch: ((url, init) => fetch(`${origin}${new URL(String(url)).pathname}`, init)) as typeof fetch });
  try { await assert.rejects(login.begin(), /unavailable/); assert.equal(destination.requests.length, 0); }
  finally { login.cancel(); redirect.closeAllConnections(); await new Promise<void>(resolve => redirect.close(() => resolve())); await destination.close(); }
});

test('Weixin rejects credential redirect destinations and invalid uint64 encodings without altering text', async () => {
  const deps = dependencies(); const transport = new WeixinTransport({ ...wx, baseUrl: 'https://ilinkai.weixin.qq.com.attacker.example' }, deps);
  await assert.rejects(transport.start({ poll: false }), /trusted/); await transport.stop();
  for (const id of ['-1', '1e3', '1.0', '18446744073709551616']) assert.throws(() => parseWeixinApiJson(`{"message_id":${id}}`), /identifier/);
  assert.throws(() => parseWeixinApiJson('{"message_id":"9007199254740993.5"}'), /identifier/);
  assert.deepEqual(parseWeixinApiJson('{"message_id":0,"text":"a\\\"message_id\\\":123"}'), { message_id: '0', text: 'a"message_id":123' });
});
