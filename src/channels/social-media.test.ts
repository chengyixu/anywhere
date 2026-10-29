import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dependencies } from './test-support.test.js';
import { TelegramTransport } from './telegram.js';
import { WeixinTransport } from './weixin.js';

const identity = { ok: true, result: { id: 123, is_bot: true, first_name: 'Bot' } };
const update = { update_id: 1, message: { message_id: 2, date: 1700000000, from: { id: 7, is_bot: false, first_name: 'Sender' }, chat: { id: 7, type: 'private' }, caption: 'my note', document: { file_id: 'file', file_unique_id: 'unique', file_name: 'note.txt', mime_type: 'text/plain' } } };
const telegramConfig = { connectionId: 'tg', enabled: true, intake: 'webhook' as const, credentialRef: 'BOT_TOKEN', webhookSecretRef: 'WEBHOOK_SECRET' };
const fetcher = (async () => new Response(JSON.stringify(identity), { headers: { 'content-type': 'application/json' } })) as typeof fetch;

test('Telegram structured media preserves attachment IDs and passes the approved event route', async () => {
  const deps = dependencies(); const attachmentId = randomUUID(); let received: unknown;
  deps.media = { telegram: async (...args) => { received = args[3]; return { text: 'Original file retained.', attachmentIds: [attachmentId] }; } };
  const transport = new TelegramTransport(telegramConfig, deps, { fetch: fetcher });
  try {
    await transport.start({ poll: false });
    assert.equal((await transport.acceptWebhook('protected-hook', update)).status, 200);
    assert.deepEqual(deps.inputs[0]?.attachmentIds, [attachmentId]);
    assert.equal(deps.inputs[0]?.text, 'my note\nOriginal file retained.');
    assert.deepEqual(received, { route: { connectionId: 'tg', platform: 'telegram', senderId: '7', chatId: '7' }, eventId: '1', messageId: '2' });
  } finally { await transport.stop(); }
});

test('Telegram unsupported media includes an explicit omission in the caption', async () => {
  const deps = dependencies(); const transport = new TelegramTransport(telegramConfig, deps, { fetch: fetcher });
  try {
    await transport.start({ poll: false }); await transport.acceptWebhook('protected-hook', update);
    assert.match(deps.inputs[0]!.text, /my note\n.*media.*omitted/i);
  } finally { await transport.stop(); }
});

test('Telegram rechecks sender after media processing before admission', async () => {
  const deps = dependencies(); let allowed = true;
  deps.authorize = async () => allowed;
  deps.media = { telegram: async () => { allowed = false; return 'extracted'; } };
  const transport = new TelegramTransport(telegramConfig, deps, { fetch: fetcher });
  try {
    await transport.start({ poll: false }); const outcome = await transport.acceptWebhook('protected-hook', update);
    assert.equal(outcome.result?.denied, 1); assert.equal(deps.inputs.length, 0);
  } finally { await transport.stop(); }
});

test('Weixin labels provider voice text and truthfully reports unavailable original media', async () => {
  const deps = dependencies();
  const message = { message_id: '1', from_user_id: 'peer', to_user_id: 'bot', message_type: 1, message_state: 2, create_time_ms: 1700000000000, item_list: [{ type: 3, voice_item: { text: 'recognized words', media: { full_url: 'https://untrusted.example/audio' } } }] };
  const transport = new WeixinTransport({ connectionId: 'wx', enabled: true, credentialRef: 'WX_TOKEN', accountId: 'bot', baseUrl: 'https://ilinkai.weixin.qq.com', appId: 'test', clientVersion: '2.4.10' }, deps, { fetch: (async () => new Response(JSON.stringify({ ret: 0, msgs: [message] }))) as typeof fetch });
  try {
    await transport.start({ poll: false }); await transport.pollOnce();
    assert.match(deps.inputs[0]!.text, /provider.*transcript[\s\S]*recognized words/i);
    assert.match(deps.inputs[0]!.text, /original.*not retained/i);
    assert.deepEqual(deps.inputs[0]?.attachmentIds, undefined);
  } finally { await transport.stop(); }
});
