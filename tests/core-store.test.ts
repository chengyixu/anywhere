import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { ArchiveExchange, Principal, Resource, ResourceInput, RunInput, SessionBinding } from '../src/contracts/index.js';
import { AppError, type IngestCandidate } from '../src/domain/ports.js';

// This suite deliberately fails if a local isolated database was not supplied.
const databaseUrl = process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(databaseUrl, 'ANYWHERE_TEST_DATABASE_URL is required; integration tests never silently skip');
const parsed = new URL(databaseUrl);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname), 'Core tests require an isolated local PostgreSQL');
assert.match(parsed.pathname, /test/, 'Core tests require a test database');
const pool = new Pool({ connectionString: databaseUrl });
const schema = `core_test_${randomUUID().replaceAll('-', '')}`;
const core = await import('../src/infrastructure/postgres/store.js').catch(() => null);
const migration = await import('../src/infrastructure/postgres/migrations.js').catch(() => null);
let store: import('../src/domain/ports.js').Store & { bootstrapToken(principal: Principal, hash: string, label: string): Promise<string> };
const admin: Principal = { ownerId: 'owner-a', subjectId: 'admin-a', admin: true };
const outsider: Principal = { ownerId: 'owner-b', subjectId: 'admin-b', admin: true };
let thread: Resource;
let source: Resource;
let restricted: Principal;
const input = (kind: ResourceInput['kind'], name: string, extra: Partial<ResourceInput> = {}): ResourceInput => ({ kind, name, enabled: true, config: {}, capabilities: [], ...extra });
const error = (code: string) => (e: unknown) => e instanceof AppError && e.code === code;

before(async () => {
  if (!core || !migration) return;
  await migration.migrate(pool, { schema });
  store = new core.PostgresStore(pool, { schema });
  thread = await store.createResource(admin, input('thread', 'Phone ideas'));
  source = await store.createResource(admin, input('source', 'Native Pi', { capabilities: ['context.capture', 'runtime.prompt', 'terminal.attach'], config: { nativeTargetId: 'w1:p1' } }));
  restricted = { ownerId: admin.ownerId, subjectId: source.id, admin: false };
});
after(async () => { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await pool.end(); });

test('core persistence is implemented at the canonical Store boundary', () => {
  assert.ok(core?.PostgresStore, 'PostgresStore must be implemented');
  assert.ok(migration?.migrate, 'migrate(pool) must be implemented');
});

test('tokens require explicit bootstrap, retain scopes, and revoke immediately', async () => {
  assert.ok(store, 'Store implementation is required');
  assert.equal(await store.authenticate('absent'), null);
  const hash = 'a'.repeat(64);
  const id = await store.bootstrapToken(restricted, hash, 'native token');
  const granted = await store.authenticate(hash);
  assert.deepEqual(granted, {...restricted,grantId:id});
  await assert.rejects(store.issueToken(restricted, 'b'.repeat(64), 'escalation'), error('FORBIDDEN'));
  assert.ok(Array.isArray(await store.recentContext(granted!, 1)));
  await store.revokeToken(admin, id);
  assert.equal(await store.authenticate(hash), null);
  await assert.rejects(store.recentContext(granted!, 1), error('FORBIDDEN'));
});

test('resources hide other owners, enforce parent consistency, reject secret config and grant a subject only its own tree', async () => {
  assert.ok(store, 'Store implementation is required');
  await assert.rejects(store.getResource(outsider, thread.id), error('NOT_FOUND'));
  await assert.rejects(store.createResource(admin, input('thread', 'child of a thread', { parentId: thread.id })), error('INVALID_PARENT'));
  const foreign = await store.createResource(outsider, input('device', 'Other owner'));
  await assert.rejects(store.createResource(admin, input('source', 'cross owner', { parentId: foreign.id })), error('NOT_FOUND'));
  await assert.rejects(store.createResource(admin, input('social', 'secret', { config: { nested: { botToken: 'must-not-persist' } } })), error('SECRET_CONFIG'));
  const workspace = await store.createResource(admin, input('workspace', 'Pi workspace', { parentId: source.id, config: { sourceId: source.id } }));
  assert.equal((await store.getResource(restricted, source.id)).name, 'Native Pi');
  assert.equal((await store.getResource(restricted, workspace.id)).id, workspace.id);
  await assert.rejects(store.getResource(restricted, thread.id), error('FORBIDDEN'), 'A source grant does not reach conversation threads');
  const visible = await store.listResources(restricted);
  assert.deepEqual(visible.map(r => r.id).sort(), [source.id, workspace.id].sort());
  assert.ok(visible.every(r => r.ownerId === admin.ownerId));
  assert.equal((await store.listResources(admin, 'thread')).some(r => r.id === thread.id), true);
});

test('resource revision compare-and-swap permits one concurrent writer', async () => {
  assert.ok(store, 'Store implementation is required');
  const r = await store.createResource(admin, input('device', 'Original'));
  const attempts = await Promise.allSettled([
    store.updateResource(admin, r.id, { name: 'First' }, 1),
    store.updateResource(admin, r.id, { name: 'Second' }, 1),
  ]);
  assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
  const loser = attempts.find(x => x.status === 'rejected');
  assert.ok(loser?.status === 'rejected' && error('REVISION_CONFLICT')(loser.reason));
  assert.equal((await store.getResource(admin, r.id)).revision, 2);
});

async function ingest(principal: Principal, sessionId: string, extra: Partial<IngestCandidate> = {}): Promise<SessionBinding> {
  await store.ingestSessions(principal, [{ agent: 'pi', id: sessionId, signature: 'v1', ...extra }]);
  const binding = (await store.listBindings(principal)).find(b => b.gatewaySessionId === sessionId);
  assert.ok(binding, 'Ingestion binds every listed session');
  return binding;
}

test('session ingestion gives each gateway session a thread and one binding, and re-reads only changed signatures', async () => {
  assert.ok(store, 'Store implementation is required');
  const candidate: IngestCandidate = { agent: 'pi', id: 'ingest-session', title: 'Planning chat', cwd: '/work/plan', signature: 'v1' };
  const first = await store.ingestSessions(admin, [candidate]);
  assert.equal(first.length, 1);
  const binding = first[0]!.binding;
  assert.equal(first[0]!.signature, 'v1');
  assert.equal(binding.ownerId, admin.ownerId);
  assert.equal(binding.agent, 'pi');
  assert.equal(binding.gatewaySessionId, candidate.id);
  assert.equal(binding.nativeSessionId, candidate.id);
  const created = await store.getResource(admin, binding.threadId);
  assert.equal(created.kind, 'thread');
  assert.equal(created.name, 'Planning chat');
  assert.equal(created.parentId, undefined);
  assert.deepEqual(created.config, { magpie: { agent: 'pi', sessionId: candidate.id, cwd: '/work/plan' } });
  const again = await store.ingestSessions(admin, [candidate]);
  assert.equal(again[0]?.binding.id, binding.id, 'Binding is idempotent per session');
  assert.equal((await store.listBindings(admin)).filter(b => b.gatewaySessionId === candidate.id).length, 1);
  await store.markSynced(admin, binding.id, 'v1');
  assert.deepEqual(await store.ingestSessions(admin, [candidate]), [], 'An unchanged signature needs no re-read');
  const changed = await store.ingestSessions(admin, [{ ...candidate, signature: 'v2' }]);
  assert.deepEqual(changed.map(x => [x.binding.id, x.signature]), [[binding.id, 'v2']]);
  assert.equal((await store.listResources(admin, 'thread')).filter(r => r.id === binding.threadId).length, 1, 'Re-ingestion never duplicates the thread');
  const untitled = await ingest(admin, 'untitled-session');
  assert.equal((await store.getResource(admin, untitled.threadId)).name, 'pi untitled-session');
  assert.notEqual(untitled.threadId, binding.threadId);
});

test('session ingestion and binding listings are administrator and owner scoped', async () => {
  assert.ok(store, 'Store implementation is required');
  await assert.rejects(store.ingestSessions(restricted, [{ agent: 'pi', id: 'non-admin', signature: 'v1' }]), error('FORBIDDEN'));
  await assert.rejects(store.markSynced(restricted, 'any', 'v1'), error('FORBIDDEN'));
  await assert.rejects(store.listBindings(restricted), error('FORBIDDEN'));
  assert.deepEqual(await store.ingestSessions(admin, []), []);
  const foreign = await ingest(outsider, 'outsider-session');
  assert.equal(foreign.ownerId, outsider.ownerId);
  assert.ok((await store.listBindings(admin)).every(b => b.ownerId === admin.ownerId));
  assert.ok((await store.listBindings(outsider)).every(b => b.ownerId === outsider.ownerId));
  await assert.rejects(store.getResource(admin, foreign.threadId), error('NOT_FOUND'));
});

async function projectEvidence() {
  const binding = await ingest(admin, 'evidence-session');
  const exchange: ArchiveExchange = { archiveId: 'archive-turn-1', agent: 'pi', sessionId: binding.gatewaySessionId, occurredAt: '2026-10-14T10:00:00.000Z', input: [], output: [], cut: false, metadata: { provider: 'archive' } };
  return { binding, exchange, parts: [{ role: 'user' as const, text: 'Phone idea: enforce portfolio risk budget', ordinal: 0 }, { role: 'assistant' as const, text: 'Keep the risk budget at the owner boundary.', ordinal: 1 }] };
}

test('archive projection deduplicates archive+part, preserves evidence, and detects collisions', async () => {
  assert.ok(store, 'Store implementation is required');
  const evidence = await projectEvidence();
  assert.equal(await store.projectExchange(evidence), 2);
  assert.equal(await store.projectExchange(evidence), 0);
  await assert.rejects(store.projectExchange({ ...evidence, parts: [{ ...evidence.parts[0]!, text: 'changed evidence' }] }), error('ARCHIVE_CONFLICT'));
  await assert.rejects(store.projectExchange({ ...evidence, binding: { ...evidence.binding, threadId: 'another-thread' } }), error('INVALID_ARCHIVE_BINDING'));
  await assert.rejects(store.projectExchange({ ...evidence, exchange: { ...evidence.exchange, sessionId: 'another-session' } }), error('INVALID_ARCHIVE_BINDING'));
  const page = await store.listContext(restricted, 0, 10);
  assert.equal(page.items[0]?.text, 'Phone idea: enforce portfolio risk budget');
  assert.equal(page.items[0]?.archiveId, 'archive-turn-1');
  assert.equal(page.items[0]?.nativeSessionId, 'evidence-session');
  assert.equal(page.items[0]?.threadId, evidence.binding.threadId);
  assert.equal(page.items.length, 2);
  await assert.rejects(store.fetchContext(outsider, page.items[0]!.id, 2), error('NOT_FOUND'));
  assert.deepEqual((await store.fetchContext(restricted, page.items[0]!.id, 1)).map(item => item.id), page.items.map(item => item.id), 'Memory is readable by any valid grant of the owner');
  assert.equal((await store.listContext(outsider, 0, 10)).items.some(item => item.ownerId === admin.ownerId), false);
});

test('recent context is owner-wide and never crosses owners', async () => {
  assert.ok(store, 'Store implementation is required');
  const evidence = await projectEvidence();
  await store.projectExchange(evidence);
  const fresh = await store.recentContext(admin,10);
  assert.ok(fresh.some(item => item.ownerId === admin.ownerId && item.threadId === evidence.binding.threadId));
  assert.deepEqual((await store.recentContext(restricted,10)).map(item => item.id), fresh.map(item => item.id), 'A non-admin grant of the owner sees the same owner-wide memory');
  const otherBinding = await ingest(outsider, 'other-owner-recent');
  await store.projectExchange({binding:otherBinding,exchange:{archiveId:'other-owner-recent',agent:'pi',sessionId:otherBinding.gatewaySessionId,occurredAt:'2026-10-16T00:00:00Z',input:[],output:[],cut:false,metadata:{}},parts:[{role:'user',text:'Private other owner recent',ordinal:0}]});
  assert.ok((await store.recentContext(outsider,10)).some(item=>item.ownerId===outsider.ownerId));
  assert.ok((await store.recentContext(outsider,10)).every(item=>item.ownerId===outsider.ownerId));
  assert.ok((await store.recentContext(admin,10)).every(item=>item.ownerId===admin.ownerId));
});

test('lexical and exact vector searches scope before ranking and preserve model dimensions', async () => {
  assert.ok(store, 'Store implementation is required');
  const hits = await store.searchLexical(restricted, 'portfolio risk budget', 10);
  assert.equal(hits[0]?.item.text, 'Phone idea: enforce portfolio risk budget');
  assert.equal((await store.searchLexical(outsider, 'portfolio risk', 10)).length, 0);
  assert.ok((await store.pendingEmbeddings(10)).some(x => x.id === hits[0]!.item.id));
  await store.saveEmbedding(hits[0]!.item.id, 'gemma-revision-a', [1, 0, 0]);
  const evidence = await store.listContext(restricted, 0, 10);
  const other = evidence.items.find(item => item.id !== hits[0]!.item.id)!;
  await store.saveEmbedding(other.id, 'gemma-revision-b', [1, 0]);
  const vectorHits = await store.searchVector(restricted, [1, 0, 0], 'gemma-revision-a', 10);
  assert.equal(vectorHits.length, 1);
  assert.equal(vectorHits[0]?.item.id, hits[0]?.item.id);
  assert.ok(vectorHits[0]!.score > 0.99);
  assert.equal((await store.searchVector(restricted, [1, 0], 'gemma-revision-a', 10)).length, 0);
  assert.equal((await store.searchVector(outsider, [1, 0, 0], 'gemma-revision-a', 10)).length, 0);
  await assert.rejects(store.saveEmbedding(hits[0]!.item.id, 'gemma', [Number.NaN]), error('INVALID_VECTOR'));
});

test('a disabled thread hides its evidence from every memory read until it is enabled again', async () => {
  assert.ok(store, 'Store implementation is required');
  const binding = await ingest(admin, 'hidden-session');
  const exchange = (archiveId: string, text: string): Parameters<typeof store.projectExchange>[0] => ({ binding, exchange: { archiveId, agent: 'pi', sessionId: binding.gatewaySessionId, occurredAt: '2026-10-15T09:00:00.000Z', input: [], output: [], cut: false, metadata: {} }, parts: [{ role: 'user', text, ordinal: 0 }] });
  assert.equal(await store.projectExchange(exchange('hidden-1', 'zebrafinch hidden-thread probe')), 1);
  const [visible] = await store.searchLexical(restricted, 'zebrafinch', 5);
  assert.ok(visible, 'Evidence is visible while its thread is enabled');
  const disabled = await store.updateResource(admin, binding.threadId, { enabled: false }, (await store.getResource(admin, binding.threadId)).revision);
  assert.deepEqual(await store.searchLexical(restricted, 'zebrafinch', 5), []);
  assert.ok(!(await store.listContext(restricted, 0, 100)).items.some(item => item.threadId === binding.threadId));
  assert.ok(!(await store.recentContext(restricted, 50)).some(item => item.threadId === binding.threadId));
  await assert.rejects(store.fetchContext(restricted, visible.item.id, 0), error('RESOURCE_DISABLED'));
  await assert.rejects(store.projectExchange(exchange('hidden-2', 'new evidence')), error('RESOURCE_DISABLED'));
  await store.updateResource(admin, binding.threadId, { enabled: true }, disabled.revision);
  assert.equal((await store.searchLexical(restricted, 'zebrafinch', 5))[0]?.item.id, visible.item.id);
  assert.equal(await store.projectExchange(exchange('hidden-2', 'new evidence')), 1);
});

test('catchup only advances with explicit per-consumer acknowledgement', async () => {
  assert.ok(store, 'Store implementation is required');
  const page = await store.listContext(restricted, await store.getCursor(restricted, 'desktop'), 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.items.length, 1);
  assert.equal(await store.getCursor(restricted, 'desktop'), 0);
  assert.equal(await store.ackCursor(restricted, 'desktop', page.cursor), page.cursor);
  assert.equal(await store.getCursor(restricted, 'phone'), 0);
  assert.equal(await store.getCursor(admin, 'desktop'), 0, 'Cursors belong to their subject');
  assert.equal(await store.ackCursor(restricted, 'desktop', 0), page.cursor);
  await assert.rejects(store.ackCursor(restricted, 'desktop', page.cursor + 1000), error('INVALID_CURSOR'));
  await assert.rejects(store.ackCursor(outsider, 'desktop', page.cursor), error('INVALID_CURSOR'), 'Another owner cannot acknowledge this owner\'s sequence');
});

const runInput = (requestId: string, extra: Partial<RunInput> = {}): RunInput => ({ threadId: thread.id, input: 'Recall my phone idea', requestId, mode: 'discuss', ...extra });

test('durable request IDs deduplicate concurrently and reject changed payloads', async () => {
  assert.ok(store, 'Store implementation is required');
  const requests = await Promise.all(Array.from({ length: 5 }, () => store.createRun(admin, runInput('same-request'))));
  assert.equal(new Set(requests.map(x => x.run.id)).size, 1);
  assert.equal(requests.filter(x => !x.duplicate).length, 1);
  await assert.rejects(store.createRun(admin, runInput('same-request', { input: 'Execute different work' })), error('REQUEST_CONFLICT'));
  await assert.rejects(store.getRun(outsider, requests[0]!.run.id), error('NOT_FOUND'));
  await assert.rejects(store.getRun(restricted, requests[0]!.run.id), error('FORBIDDEN'), 'A source grant has no access to the thread');
  await assert.rejects(store.createRun(restricted, runInput('source-request')), error('FORBIDDEN'));
  await store.updateRun(requests[0]!.run.id,'completed','deduplicated request verified');
});

test('worker claims serialize each thread, allow other threads, and never repeat unknown runs', async () => {
  assert.ok(store, 'Store implementation is required');
  const t2 = await store.createResource(admin, input('thread', 'parallel'));
  await store.createRun(admin, runInput('queued-second'));
  await store.createRun(admin, runInput('parallel-thread', { threadId: t2.id }));
  const claims = await Promise.all(Array.from({ length: 4 }, () => store.claimRun()));
  const active = claims.filter(x => x !== null);
  assert.equal(active.length, 2);
  assert.equal(new Set(active.map(x => x.threadId)).size, 2);
  assert.equal(await store.recoverRuns(), 2);
  assert.equal((await store.getRun(admin, active[0]!.id)).state, 'unknown');
  assert.equal(await store.claimRun(),null,'unknown runs are not repeated');
  await store.createRun(admin,runInput('explicit-after-unknown'));
  const next = await store.claimRun();
  assert.ok(next);
  assert.notEqual(next.id, active[0]!.id);
  assert.equal((await store.getRun(admin,next.id)).state,'running');
  await store.updateRun(next.id,'failed','','isolated test cleanup');
});

test('native runtime claims enforce source identity and authorized target, recovery retains unknown outcome', async () => {
  assert.ok(store, 'Store implementation is required');
  const runtime = await store.createRun(admin, runInput('runtime-request', { mode: 'work', targetId: source.id }));
  const claimed = await store.claimRun();
  assert.equal(claimed?.id, runtime.run.id);
  await store.enqueueRuntime(claimed!);
  await assert.rejects(store.claimRuntime({ ...restricted, subjectId: 'wrong-source' }, source.id), error('FORBIDDEN'));
  const task = await store.claimRuntime(restricted, source.id);
  assert.ok(task);
  assert.equal(task.targetId, source.id);
  assert.equal(await store.claimRuntime(restricted, source.id), null);
  await assert.rejects(store.completeRuntime(outsider, source.id, task.id, { state: 'completed', output: 'spoofed' }), error('FORBIDDEN'));
  const done = await store.completeRuntime(restricted, source.id, task.id, { state: 'completed', output: 'native answer' });
  assert.equal(done.output, 'native answer');
  assert.equal(done.state, 'completed');
  assert.equal((await store.completeRuntime(restricted, source.id, task.id, { state: 'completed', output: 'native answer' })).id, done.id);
  await assert.rejects(store.completeRuntime(restricted, source.id, task.id, { state: 'completed', output: 'changed result' }), error('RUNTIME_RESULT_CONFLICT'));
});

test('native social work claims revalidate disabled and rebound conversation grants', async () => {
  const connection = await store.createResource(admin,input('social','Native social authorization',{config:{platform:'wechat',credentialRef:'WX_NATIVE'}}));
  let binding = await store.bindSocial(admin,{connectionId:connection.id,senderId:'native-sender',chatId:'native-chat',threadId:thread.id,execution:{mode:'work',targetId:source.id}});
  const admitted=await store.admitSocial({connectionId:connection.id,platform:'wechat',eventId:'native-revocation',messageId:'native-revocation',senderId:'native-sender',chatId:'native-chat',text:'Explicit native task',occurredAt:'2026-10-16T00:00:00Z',replyState:{}});
  const claimed=await store.claimRun();assert.equal(claimed?.id,admitted.run.id);await store.enqueueRuntime(claimed!);
  binding=await store.updateResource(admin,binding.id,{enabled:false},binding.revision);
  await assert.rejects(store.claimRuntime(restricted,source.id),error('FORBIDDEN'));
  const otherThread=await store.createResource(admin,input('thread','Different social scope'));
  binding=await store.bindSocial(admin,{connectionId:connection.id,senderId:'native-sender',chatId:'native-chat',threadId:otherThread.id});
  await assert.rejects(store.authorizeRun(admitted.run.id),error('FORBIDDEN'));
  await assert.rejects(store.claimRuntime(restricted,source.id),error('FORBIDDEN'));
  await store.updateResource(admin,binding.id,{enabled:false},binding.revision);
  await assert.rejects(store.updateRun(admitted.run.id,'cancelled',''), e => error('NATIVE_CANCEL_UNAVAILABLE')(e) && (e as AppError).status === 409);
  await store.updateRun(admitted.run.id,'failed','','The native task was never claimed after its grant was revoked');
});

test('social execution edits validate targets, preserve route identity and never replay old events as work', async () => {
  const connection = await store.createResource(admin, input('social', 'WeChat work', { config: { platform: 'wechat', credentialRef: 'WX_WORK' } }));
  const bound = await store.bindSocial(admin, { connectionId: connection.id, senderId: 'work-sender', chatId: 'work-chat', threadId: thread.id });
  const event = { connectionId: connection.id, platform: 'wechat' as const, eventId: 'discuss-before-switch', messageId: 'message-before-switch', senderId: 'work-sender', chatId: 'work-chat', text: 'An explicit native task', occurredAt: '2026-10-16T12:00:00.000Z', replyState: {} };
  const first = await store.admitSocial(event);
  assert.equal(first.run.mode, 'discuss');
  await assert.rejects(store.updateResource(admin, bound.id, { config: { ...bound.config, execution: { mode: 'discuss', targetId: source.id } } }, bound.revision), error('INVALID_SOCIAL_EXECUTION'));
  await assert.rejects(store.updateResource(admin, bound.id, { config: { ...bound.config, threadId: 'another-thread' } }, bound.revision), error('BINDING_CONFLICT'));
  const switched = await store.updateResource(admin, bound.id, { config: { ...bound.config, execution: { mode: 'work', targetId: source.id } } }, bound.revision);
  await assert.rejects(store.updateResource(admin, bound.id, { config: bound.config }, bound.revision), error('REVISION_CONFLICT'));
  const replay = await store.admitSocial(event);
  assert.equal(replay.run.id, first.run.id); assert.equal(replay.run.mode, 'discuss'); assert.equal(replay.duplicate, true);
  const work = await store.admitSocial({ ...event, eventId: 'work-after-switch', messageId: 'work-after-switch' });
  assert.equal(work.run.mode, 'work'); assert.equal(work.run.targetId, source.id);
  const disabled = await store.updateResource(admin, source.id, { enabled: false }, (await store.getResource(admin, source.id)).revision);
  await assert.rejects(store.admitSocial({ ...event, eventId: 'disabled-work', messageId: 'disabled-work' }), error('RESOURCE_DISABLED'));
  assert.equal((await store.admitSocial(event)).run.id, first.run.id);
  await store.updateResource(admin, source.id, { enabled: true }, disabled.revision);
  await store.updateResource(admin, switched.id, { enabled: false }, switched.revision);
  await store.updateRun(first.run.id, 'cancelled', ''); await store.updateRun(work.run.id, 'cancelled', '');
});

test('social sender grants admit once, persist one reply intent, and respect disabled bindings/connections', async () => {
  assert.ok(store, 'Store implementation is required');
  const connection = await store.createResource(admin, input('social', 'Telegram', { config: { platform: 'telegram', credentialRef: 'BOT_TOKEN' } }));
  const binding = await store.bindSocial(admin, { connectionId: connection.id, senderId: 'sender-1', chatId: 'chat-1', threadId: thread.id });
  const social = { connectionId: connection.id, platform: 'telegram' as const, eventId: 'event-1', messageId: 'message-1', senderId: 'sender-1', chatId: 'chat-1', text: 'Phone thought through Telegram', occurredAt: '2026-10-14T12:00:00.000Z', replyState: { message_thread_id: 'topic-route' } };
  await assert.rejects(store.admitSocial({ ...social, senderId: 'unbound' }), error('SOCIAL_UNBOUND'));
  const scope = await store.resolveSocialScope(social);
  assert.deepEqual(scope, { principal: { ownerId: admin.ownerId, subjectId: binding.id, admin: false }, threadId: thread.id });
  assert.equal((await store.getResource(scope.principal, thread.id)).id, thread.id);
  assert.deepEqual((await store.listResources(scope.principal)).map(r => r.id).sort(), [thread.id, binding.id].sort(), 'A conversation route reaches only itself and its own thread');
  const foreignThread = await store.createResource(admin, input('thread', 'Not this conversation'));
  await assert.rejects(store.getResource(scope.principal, foreignThread.id), error('FORBIDDEN'));
  await assert.rejects(store.createRun(scope.principal, runInput('route-foreign-thread', { threadId: foreignThread.id })), error('FORBIDDEN'));
  assert.ok((await store.listContext(scope.principal, 0, 100)).items.length > 0, 'Memory reads are owner-wide for a valid route principal');
  await assert.rejects(store.resolveSocialScope({ ...social, senderId: 'unbound' }), error('SOCIAL_UNBOUND'));
  const admissions = await Promise.all([store.admitSocial(social), store.admitSocial(social)]);
  assert.equal(admissions[0]!.run.id, admissions[1]!.run.id);
  assert.equal(admissions.filter(x => !x.duplicate).length, 1);
  const claimed = await store.claimRun();
  assert.equal(claimed?.id, admissions[0]!.run.id);
  await store.updateRun(claimed!.id, 'completed', 'A durable social response');
  const deliveries = await store.pendingDeliveries();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]?.run.output, 'A durable social response');
  assert.deepEqual(deliveries[0]?.replyState, { senderId: 'sender-1', message_thread_id: 'topic-route' });
  assert.equal((await store.pendingDeliveries()).length, 0, 'Claimed sends cannot be blindly repeated');
  await store.finishDelivery(deliveries[0]!.id, 'unknown', undefined, 'acknowledgement lost');
  assert.equal((await store.pendingDeliveries()).length, 0);
  const failed = await store.admitSocial({ ...social, eventId: 'native-failed', messageId: 'native-failed' });
  await store.updateRun(failed.run.id, 'failed', '', 'Native agent is busy');
  const failures = await store.pendingDeliveries();
  assert.equal(failures.length, 1); assert.equal(failures[0]?.run.id, failed.run.id); assert.equal(failures[0]?.run.state, 'failed');
  await store.finishDelivery(failures[0]!.id, 'accepted');
  assert.equal((await store.pendingDeliveries()).length, 0);
  await store.updateResource(admin, binding.id, { enabled: false }, binding.revision);
  await assert.rejects(store.admitSocial({ ...social, eventId: 'event-2' }), error('SOCIAL_UNBOUND'));
  await assert.rejects(store.resolveSocialScope(social), error('SOCIAL_UNBOUND'));
  await store.updateResource(admin, connection.id, { enabled: false }, connection.revision);
  await assert.rejects(store.admitSocial({ ...social, eventId: 'event-3' }), error('SOCIAL_DISABLED'));
});
