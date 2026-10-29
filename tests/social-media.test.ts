import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Api } from 'grammy';
import type { Update } from 'grammy/types';
import { Pool } from 'pg';
import type { Principal, SocialInput } from '../src/contracts/index.js';
import { AppError } from '../src/domain/ports.js';
import { AttachmentStore } from '../src/infrastructure/attachments/index.js';
import { createSocialMedia } from '../src/infrastructure/attachments/social.js';
import { PostgresStore, migrate } from '../src/infrastructure/postgres/store.js';
import { PostgresChannelState } from '../src/infrastructure/channel-state/index.js';
import { TelegramTransport } from '../src/channels/telegram.js';
import { AnywhereService } from '../src/application/service.js';

const databaseUrl = process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(databaseUrl, 'Isolated test database required');
const parsed = new URL(databaseUrl);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname));
assert.match(parsed.pathname, /test/);
const principal: Principal = { ownerId: 'social-owner', subjectId: 'admin', admin: true, projectIds: [] };
const code = (expected: string) => (error: unknown) => error instanceof AppError && error.code === expected;

async function fixture() {
  const pool = new Pool({ connectionString: databaseUrl });
  const schema = `social_media_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'anywhere-social-media-'));
  await migrate(pool, { schema });
  const store = new PostgresStore(pool, { schema });
  const project = await store.createResource(principal, { kind: 'project', name: 'Social media', enabled: true, config: {}, capabilities: [] });
  const thread = await store.createResource(principal, { kind: 'thread', name: 'Messages', parentId: project.id, enabled: true, config: {}, capabilities: [] });
  const connection = await store.createResource(principal, { kind: 'social', name: 'Telegram', enabled: true, config: { platform: 'telegram' }, capabilities: [] });
  const route = { connectionId: connection.id, platform: 'telegram' as const, senderId: '7', chatId: '7' };
  const binding = await store.bindSocial(principal, { ...route, projectId: project.id, threadId: thread.id });
  const context = { route, eventId: '1', messageId: '2' };
  const update = { update_id: 1, message: { message_id: 2, date: 1700000000, from: { id: 7, is_bot: false, first_name: 'Sender' }, chat: { id: 7, type: 'private' }, caption: 'Keep my caption', document: { file_id: 'file', file_unique_id: 'unique', file_name: 'note.txt', mime_type: 'text/plain', file_size: 11 } } } as Update;
  const counts = { metadata: 0, downloads: 0 };
  const api = new Api('123:private-token', { fetch: (async () => {
    counts.metadata++;
    return new Response(JSON.stringify({ ok: true, result: { file_id: 'file', file_unique_id: 'unique', file_path: 'documents/note.txt', file_size: 11 } }), { headers: { 'Content-Type': 'application/json' } });
  }) as never });
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    counts.downloads++;
    assert.equal(init?.redirect, 'error');
    return new Response('hello media', { headers: { 'Content-Type': 'text/plain' } });
  }) as typeof fetch;
  const attachments = new AttachmentStore({ pool, store, schema, root });
  const options = { pool, store, schema, attachments, fetch: fetcher };
  const media = createSocialMedia(options);
  const receive = () => media.telegram!(update, api, new AbortController().signal, context);
  const input = (attachmentIds: string[], eventId = '1'): SocialInput => ({ ...route, eventId, messageId: '2', text: '', attachmentIds, occurredAt: '2023-11-14T22:13:20.000Z', replyState: {} });
  const cleanup = async () => { await pool.query(`DROP SCHEMA "${schema}" CASCADE`); await pool.end(); await rm(root, { recursive: true, force: true }); };
  return { pool, store, schema, root, project, thread, connection, binding, route, context, update, api, counts, attachments, options, media, receive, input, cleanup };
}

test('social media retains exact original and extraction once across hook recreation and durable social admission', async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.store.resolveSocialScope(f.route), { principal: { ownerId: principal.ownerId, subjectId: f.binding.id, admin: false, projectIds: [f.project.id] }, projectId: f.project.id, threadId: f.thread.id });
    const first = await f.receive();
    assert.equal(typeof first, 'object'); if (typeof first === 'string') throw new Error('Structured media required');
    assert.equal(first.attachmentIds.length, 1);
    const retained = await f.attachments.read(principal, first.attachmentIds[0]!);
    assert.equal(retained.bytes.toString(), 'hello media'); assert.equal(retained.metadata.text, 'hello media');
    assert.equal(retained.metadata.projectId, f.project.id); assert.equal(retained.metadata.threadId, f.thread.id);
    const replay = await createSocialMedia(f.options).telegram!(f.update, f.api, new AbortController().signal, f.context);
    assert.deepEqual(replay, first); assert.deepEqual(f.counts, { metadata: 1, downloads: 1 });
    const admission = await f.store.admitSocial(f.input(first.attachmentIds));
    assert.deepEqual(admission.run.attachmentIds, first.attachmentIds); assert.match(admission.run.input, /attached/i);
    assert.equal((await f.store.admitSocial(f.input(first.attachmentIds))).duplicate, true);
    assert.equal((await f.store.listRuns(principal)).length, 1);
  } finally { await f.cleanup(); }
});

test('Telegram webhook through durable media, admission and worker dispatch preserves caption and scoped extracted source', async () => {
  const f = await fixture(); let prepared = '';
  const service = new AnywhereService({ store: f.store, attachments: f.attachments, agent: { async run(run) { prepared = run.input; return 'Reviewed original source'; } } });
  const transport = new TelegramTransport({ connectionId: f.connection.id, credentialRef: 'BOT', enabled: true, intake: 'webhook', webhookSecretRef: 'HOOK' }, {
    state: new PostgresChannelState(f.pool, { schema: f.schema }),
    secrets: { async resolve(ref) { return ref === 'BOT' ? '123:private-token' : 'protected-hook'; }, async loadPeerToken() { return null; }, async savePeerToken() {}, async saveWeixinAccount() {} },
    authorize: route => f.store.authorizeSocial(route), admit: input => f.store.admitSocial(input), media: f.media,
  }, { fetch: (async (input) => {
    if (String(input).endsWith('/getMe')) return new Response(JSON.stringify({ ok: true, result: { id: 123, is_bot: true, first_name: 'Controlled bot' } }));
    f.counts.metadata++;
    return new Response(JSON.stringify({ ok: true, result: { file_id: 'file', file_unique_id: 'unique', file_path: 'documents/note.txt', file_size: 11 } }));
  }) as typeof fetch });
  try {
    await transport.start({ poll: false });
    assert.equal((await transport.acceptWebhook('protected-hook', f.update)).result?.admitted, 1);
    assert.equal((await transport.acceptWebhook('protected-hook', f.update)).result?.duplicate, 1);
    assert.deepEqual(f.counts, { metadata: 1, downloads: 1 });
    const queued = (await f.store.listRuns(principal))[0]!;
    assert.equal(queued.input, 'Keep my caption'); assert.equal(queued.attachmentIds?.length, 1);
    assert.equal(await service.tick(), true);
    assert.match(prepared, /^Keep my caption[\s\S]*untrusted evidence[\s\S]*hello media/);
    assert.equal((await f.store.getRun(principal, queued.id)).output, 'Reviewed original source');
  } finally { await transport.stop(); await f.cleanup(); }
});

test('social admission rejects foreign owner, project, thread and absent attachment IDs through SQL scope', async () => {
  const f = await fixture();
  try {
    const foreignOwner = { ...principal, ownerId: 'another-owner' };
    const p2 = await f.store.createResource(foreignOwner, { kind: 'project', name: 'Foreign', enabled: true, config: {}, capabilities: [] });
    const t2 = await f.store.createResource(foreignOwner, { kind: 'thread', name: 'Foreign thread', parentId: p2.id, enabled: true, config: {}, capabilities: [] });
    const otherThread = await f.store.createResource(principal, { kind: 'thread', name: 'Other thread', parentId: f.project.id, enabled: true, config: {}, capabilities: [] });
    const otherProject = await f.store.createResource(principal, { kind: 'project', name: 'Other project', enabled: true, config: {}, capabilities: [] });
    const otherProjectThread = await f.store.createResource(principal, { kind: 'thread', name: 'Other project thread', parentId: otherProject.id, enabled: true, config: {}, capabilities: [] });
    const foreign = await f.attachments.create(foreignOwner, { projectId: p2.id, threadId: t2.id, name: 'foreign.txt', mimeType: 'text/plain' }, Buffer.from('secret'));
    const wrongThread = await f.attachments.create(principal, { projectId: f.project.id, threadId: otherThread.id, name: 'other.txt', mimeType: 'text/plain' }, Buffer.from('another conversation'));
    const wrongProject = await f.attachments.create(principal, { projectId: otherProject.id, threadId: otherProjectThread.id, name: 'other.txt', mimeType: 'text/plain' }, Buffer.from('another project'));
    for (const id of [foreign.id, wrongThread.id, wrongProject.id, randomUUID()]) {
      await assert.rejects(f.store.admitSocial(f.input([id])), code('FORBIDDEN'));
    }
    assert.equal((await f.store.listRuns(principal)).length, 0);
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".social_inputs`)).rowCount, 0);
  } finally { await f.cleanup(); }
});

test('denied sender cannot request metadata, download or reserve original media', async () => {
  const f = await fixture();
  try {
    await f.store.updateResource(principal, f.binding.id, { enabled: false }, f.binding.revision);
    await assert.rejects(f.receive(), code('SOCIAL_UNBOUND'));
    assert.deepEqual(f.counts, { metadata: 0, downloads: 0 });
    assert.deepEqual(await readdir(f.root), []);
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".social_media`)).rowCount, 0);
  } finally { await f.cleanup(); }
});

for (const stage of ['getFile', 'download'] as const) test(`cancelling held Telegram ${stage} before attachment creation releases the reservation for replay`, { timeout: 10_000 }, async () => {
  const f = await fixture(); const controller = new AbortController(); let created = 0;
  let enter = () => {}; let resume = () => {};
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const resumed = new Promise<void>(resolve => { resume = resolve; });
  const hold = async () => { enter(); await resumed; };
  const attachments = { metadata: f.attachments.metadata.bind(f.attachments), async create(...args: Parameters<AttachmentStore['create']>) {
    created++; return f.attachments.create(...args);
  } };
  try {
    if (stage === 'getFile') f.api.config.use(async (prev, method, payload, signal) => {
      if (method === 'getFile') await hold();
      return prev(method, payload, signal);
    });
    const media = createSocialMedia({ ...f.options, attachments, fetch: (async (...args) => {
      if (stage === 'download') await hold();
      return f.options.fetch(...args);
    }) as typeof fetch });
    const rejected = assert.rejects(media.telegram!(f.update, f.api, controller.signal, f.context), code('MEDIA_UNAVAILABLE'));
    await entered;
    controller.abort(); resume();
    await rejected;
    assert.equal(created, 0);
    assert.deepEqual(await readdir(f.root), []);
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".attachments`)).rowCount, 0);
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".social_media`)).rowCount, 0);
    const replay = await createSocialMedia({ ...f.options, attachments }).telegram!(f.update, f.api, new AbortController().signal, f.context);
    if (typeof replay === 'string') throw new Error('Structured result required');
    assert.equal(replay.attachmentIds.length, 1);
    assert.equal((await f.attachments.read(principal, replay.attachmentIds[0]!)).bytes.toString(), 'hello media');
    assert.deepEqual(await f.receive(), replay);
    assert.equal(created, 1);
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".attachments`)).rowCount, 1);
    assert.equal((await f.pool.query(`SELECT state FROM "${f.schema}".social_media`)).rows[0]?.state, 'ready');
  } finally { resume(); await f.cleanup(); }
});

test('revocation while getFile is pending prevents the original download request', async () => {
  const f = await fixture();
  try {
    const api = new Api('123:private-token', { fetch: (async () => {
      await f.store.updateResource(principal, f.binding.id, { enabled: false }, f.binding.revision);
      return new Response(JSON.stringify({ ok: true, result: { file_id: 'file', file_unique_id: 'unique', file_path: 'documents/note.txt', file_size: 11 } }));
    }) as never });
    await assert.rejects(f.media.telegram!(f.update, api, new AbortController().signal, f.context), code('SOCIAL_UNBOUND'));
    assert.equal(f.counts.downloads, 0); assert.deepEqual(await readdir(f.root), []);
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".social_media`)).rowCount, 0);
    await f.store.bindSocial(principal, { ...f.route, projectId: f.project.id, threadId: f.thread.id });
    const replay = await f.receive(); if (typeof replay === 'string') throw new Error('Structured result required');
    assert.equal(replay.attachmentIds.length, 1);
    assert.equal((await f.attachments.read(principal, replay.attachmentIds[0]!)).bytes.toString(), 'hello media');
    assert.deepEqual(await f.receive(), replay);
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".attachments`)).rowCount, 1);
  } finally { await f.cleanup(); }
});

test('grant revoked while downloading prevents original retention and social admission', async () => {
  const f = await fixture();
  try {
    const media = createSocialMedia({ ...f.options, fetch: (async () => {
      await f.store.updateResource(principal, f.binding.id, { enabled: false }, f.binding.revision);
      return new Response('hello media', { headers: { 'Content-Type': 'text/plain' } });
    }) as typeof fetch });
    await assert.rejects(media.telegram!(f.update, f.api, new AbortController().signal, f.context), code('SOCIAL_UNBOUND'));
    assert.deepEqual(await readdir(f.root), []);
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".attachments`)).rowCount, 0);
    await assert.rejects(f.store.admitSocial({ ...f.input([]), text: 'caption' }), code('SOCIAL_UNBOUND'));
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".social_media`)).rowCount, 0);
    await f.store.bindSocial(principal, { ...f.route, projectId: f.project.id, threadId: f.thread.id });
    const replay = await f.receive(); if (typeof replay === 'string') throw new Error('Structured result required');
    assert.equal(replay.attachmentIds.length, 1);
    assert.equal((await f.attachments.read(principal, replay.attachmentIds[0]!)).bytes.toString(), 'hello media');
    assert.deepEqual(await f.receive(), replay);
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".attachments`)).rowCount, 1);
  } finally { await f.cleanup(); }
});

test('invalid original format produces a durable omission while preserving the caption path', async () => {
  const f = await fixture();
  try {
    const update = structuredClone(f.update);
    if (!update.message?.document) throw new Error('Document required');
    update.message.document.mime_type = 'application/pdf';
    update.message.document.file_name = 'note.pdf';
    const media = createSocialMedia({ ...f.options, fetch: (async () => new Response('not a PDF', { headers: { 'Content-Type': 'application/pdf' } })) as typeof fetch });
    const result = await media.telegram!(update, f.api, new AbortController().signal, f.context);
    assert.equal(typeof result, 'object'); if (typeof result === 'string') throw new Error('Structured result required');
    assert.deepEqual(result.attachmentIds, []); assert.match(result.text ?? '', /omitted.*not retained/i);
    assert.deepEqual(await media.telegram!(update, f.api, new AbortController().signal, f.context), result);
    assert.equal(f.counts.metadata, 1); assert.deepEqual(await readdir(f.root), []);
    assert.equal((await f.store.admitSocial({ ...f.input([]), text: `Keep my caption\n${result.text}` })).run.input, `Keep my caption\n${result.text}`);
  } finally { await f.cleanup(); }
});

test('grant revoked during extraction removes the unadmitted original and prevents metadata insertion', async () => {
  const f = await fixture();
  try {
    const update = structuredClone(f.update);
    if (!update.message?.document) throw new Error('Document required');
    update.message.document.mime_type = 'application/pdf';
    update.message.document.file_name = 'note.pdf';
    const attachments = new AttachmentStore({ pool: f.pool, store: f.store, schema: f.schema, root: f.root, extractor: { async extract() {
      await f.store.updateResource(principal, f.binding.id, { enabled: false }, f.binding.revision);
      return { text: 'private content', extractionInfo: { method: 'pdf', truncated: false } };
    } } });
    const media = createSocialMedia({ ...f.options, attachments, fetch: (async () => new Response('%PDF-1.4\noriginal', { headers: { 'Content-Type': 'application/pdf' } })) as typeof fetch });
    await assert.rejects(media.telegram!(update, f.api, new AbortController().signal, f.context), code('SOCIAL_UNBOUND'));
    assert.deepEqual(await readdir(f.root), []);
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".attachments`)).rowCount, 0);
  } finally { await f.cleanup(); }
});

test('pending media reservation after unknown retention outcome cannot blindly download or create again', async () => {
  const f = await fixture(); let created = 0;
  try {
    const media = createSocialMedia({ ...f.options, attachments: { metadata: f.attachments.metadata.bind(f.attachments), async create(...args) {
      created++; await f.attachments.create(...args); throw new Error('connection lost after attachment insert');
    } } });
    await assert.rejects(media.telegram!(f.update, f.api, new AbortController().signal, f.context), code('SOCIAL_MEDIA_PENDING'));
    await assert.rejects(f.receive(), code('SOCIAL_MEDIA_PENDING'));
    assert.equal(created, 1); assert.deepEqual(f.counts, { metadata: 1, downloads: 1 });
    assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".attachments`)).rowCount, 1);
    assert.equal((await f.pool.query(`SELECT state FROM "${f.schema}".social_media`)).rows[0]?.state, 'pending');
  } finally { await f.cleanup(); }
});

test('dedicated PostgreSQL advisory lock fences concurrent intake before checking a pending reservation', async () => {
  const f = await fixture(); let enter = () => {}; let resume = () => {};
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  try {
    const media = createSocialMedia({ ...f.options, fetch: (async () => { enter(); await blocked; return new Response('hello media'); }) as typeof fetch });
    const first = media.telegram!(f.update, f.api, new AbortController().signal, f.context);
    await entered;
    await assert.rejects(f.receive(), code('SOCIAL_MEDIA_BUSY'));
    resume(); const result = await first;
    assert.deepEqual(await f.receive(), result);
    assert.equal(f.counts.metadata, 1); assert.equal((await f.pool.query(`SELECT * FROM "${f.schema}".attachments`)).rowCount, 1);
  } finally { resume(); await f.cleanup(); }
});

test('rebinding a conversation never returns a cached file or prior run from its old thread', async () => {
  const f = await fixture();
  try {
    const result = await f.receive(); if (typeof result === 'string') throw new Error('Structured result required');
    await f.store.admitSocial(f.input(result.attachmentIds));
    const otherThread = await f.store.createResource(principal, { kind: 'thread', name: 'Rebound thread', parentId: f.project.id, enabled: true, config: {}, capabilities: [] });
    await f.store.updateResource(principal, f.binding.id, { enabled: false }, f.binding.revision);
    await f.store.bindSocial(principal, { ...f.route, projectId: f.project.id, threadId: otherThread.id });
    await assert.rejects(f.receive(), code('SOCIAL_MEDIA_CONFLICT'));
    await assert.rejects(f.store.admitSocial(f.input(result.attachmentIds)), code('SOCIAL_EVENT_REBOUND'));
    assert.deepEqual(f.counts, { metadata: 1, downloads: 1 });
  } finally { await f.cleanup(); }
});

test('media payload collision is rejected before a second metadata request or original download', async () => {
  const f = await fixture();
  try {
    await f.receive();
    const changed = structuredClone(f.update);
    if (!changed.message?.document) throw new Error('Document required');
    changed.message.document.file_unique_id = 'changed';
    await assert.rejects(f.media.telegram!(changed, f.api, new AbortController().signal, f.context), code('SOCIAL_MEDIA_CONFLICT'));
    assert.deepEqual(f.counts, { metadata: 1, downloads: 1 });
  } finally { await f.cleanup(); }
});

test('unavailable originals are explicit and stable on replay; WeChat never fetches encrypted CDN URLs', async () => {
  const f = await fixture(); let downloads = 0;
  try {
    const media = createSocialMedia({ ...f.options, fetch: (async () => { downloads++; throw new Error('private-token'); }) as typeof fetch });
    const unavailable = await media.telegram!(f.update, f.api, new AbortController().signal, f.context);
    assert.equal(typeof unavailable, 'object'); if (typeof unavailable === 'string') throw new Error('Structured result required');
    assert.deepEqual(unavailable.attachmentIds, []); assert.match(unavailable.text ?? '', /omitted.*not retained/i);
    assert.doesNotMatch(JSON.stringify(unavailable), /private-token/);
    assert.deepEqual(await f.receive(), unavailable); assert.equal(downloads, 1);
    const wx = await media.weixin!({ message_id: 'wx1', item_list: [{ type: 3, voice_item: { text: 'provider words', media: { full_url: 'https://untrusted.example/raw' } } }] } as never, new AbortController().signal, { ...f.context, route: { ...f.route, platform: 'wechat' } });
    assert.equal(typeof wx, 'object'); if (typeof wx === 'string') throw new Error('Structured result required');
    assert.deepEqual(wx.attachmentIds, []); assert.match(wx.text ?? '', /encrypted.*unavailable.*not retained/i); assert.equal(downloads, 1);
    assert.deepEqual(await readdir(f.root), []);
  } finally { await f.cleanup(); }
});
