import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Principal, Resource } from '../contracts/index.js';
import { AppError, type Store } from '../domain/ports.js';
import { TerminalBroker, type TerminalCaller, type TerminalStore } from './terminals.js';
import { TERMINAL_LIMITS, TerminalFrameSchema, TerminalInputSchema, TerminalOpenInputSchema } from '../contracts/terminal.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const owner: Principal = { ownerId: 'owner', subjectId: 'phone', admin: true, grantId: 'viewer-grant' };
const connector: Principal = { ...owner, subjectId: 'source', admin: false, grantId: 'source-grant' };
function resource(id: string, kind: Resource['kind'], extra: Partial<Resource> = {}): Resource {
  return { id, kind, ownerId: 'owner', name: id, enabled: true, config: {}, capabilities: [], revision: 1, createdAt: '2026-10-16T00:00:00.000Z', updatedAt: '2026-10-16T00:00:00.000Z', ...extra };
}
class MemoryTerminalStore implements TerminalStore {
  tokens = new Map<string, Principal>([[hash('viewer'), structuredClone(owner)], [hash('connector'), structuredClone(connector)]]);
  resources = new Map<string, Resource>([
    ['thread', resource('thread', 'thread')],
    ['device', resource('device', 'device')],
    ['source', resource('source', 'source', { parentId: 'device', capabilities: ['terminal.observe', 'terminal.control'] })],
    ['target', resource('target', 'workspace', { config: { sourceId: 'source', nativeTargetId: 'native' } })],
  ]);
  async authenticate(tokenHash: string) { return structuredClone(this.tokens.get(tokenHash) ?? null); }
  async getResource(p: Principal, id: string) {
    const r = this.resources.get(id);
    if (!r || r.ownerId !== p.ownerId || r.config.removed) throw new AppError('NOT_FOUND', 'Resource not found', 404);
    return structuredClone(r);
  }
}
// The real port contract, rather than an untyped mock, is the test boundary.
const port: Pick<Store, 'authenticate' | 'getResource'> = new MemoryTerminalStore();
void port;
const openInput = (requestId = 'request', mode: 'observe' | 'control' = 'observe') => TerminalOpenInputSchema.parse({ requestId, threadId: 'thread', targetId: 'target', mode });
const frame = (seq: number, full = seq === 1, bytes = Buffer.from(`screen ${seq}`).toString('base64')) => ({ seq, full, encoding: 'ansi' as const, width: 100, height: 30, bytes });
const errorCode = (code: string) => (error: unknown) => error instanceof AppError && error.code === code;
function setup() {
  const store = new MemoryTerminalStore(); let now = 0;
  const broker = new TerminalBroker(store, { now: () => now });
  const viewer: TerminalCaller = { principal: owner, tokenHash: hash('viewer') };
  const source: TerminalCaller = { principal: connector, tokenHash: hash('connector') };
  return { store, broker, viewer, source, advance: (ms: number) => { now += ms; } };
}
async function active(mode: 'observe' | 'control' = 'control') {
  const fixture = setup(); const session = await fixture.broker.open(fixture.viewer, openInput('request', mode));
  const task = await fixture.broker.claim(fixture.source, 'source'); assert.ok(task);
  await fixture.broker.exchange(fixture.source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [frame(1)] });
  return { ...fixture, session, task };
}

test('terminal contracts default geometry, reject unsafe frame sequences, invalid base64, takeover and mixed input', () => {
  assert.equal(openInput().cols, 100); assert.equal(openInput().rows, 30);
  assert.equal(TerminalOpenInputSchema.safeParse({ ...openInput(), takeover: true }).success, false);
  for (const seq of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(TerminalFrameSchema.safeParse(frame(seq)).success, false);
  assert.equal(TerminalFrameSchema.safeParse(frame(1, true, 'not base64')).success, false);
  assert.equal(TerminalFrameSchema.safeParse(frame(1, true, Buffer.alloc(256 * 1024 + 1).toString('base64'))).success, false);
  assert.equal(TerminalFrameSchema.safeParse(frame(1, true, Buffer.alloc(256 * 1024).toString('base64'))).success, true);
  assert.equal(TerminalInputSchema.safeParse({ commandId: 'c', text: 'x', cols: 80, rows: 24 }).success, false);
  assert.equal(TerminalInputSchema.safeParse({ commandId: 'c', text: 'x'.repeat(8193) }).success, false);
});

test('open is idempotent for its creator, detects conflicts and claims its lease only once', async () => {
  const { broker, viewer, source } = setup(); const session = await broker.open(viewer, openInput());
  assert.equal(session.state, 'opening'); assert.equal((await broker.open(viewer, openInput())).id, session.id);
  await assert.rejects(broker.open(viewer, { ...openInput(), cols: 90 }), errorCode('TERMINAL_REQUEST_CONFLICT'));
  const [one, two] = await Promise.all([broker.claim(source, 'source'), broker.claim(source, 'source')]);
  assert.ok(one); assert.equal(two, null); assert.equal(one.nativeTargetId, 'native'); assert.equal(one.after, 0);
  assert.ok(one.lease.length >= 32); assert.equal('lease' in session, false);
});

test('unrelated same-owner caller denial cannot mutate the creator terminal',async()=>{
 const {store,broker,viewer,session}=await active();const foreign={...owner,subjectId:'other',admin:false,grantId:'other-grant'};store.tokens.set(hash('other'),foreign);const other={principal:foreign,tokenHash:hash('other')};
 for(const invoke of [()=>broker.read(other,session.id),()=>broker.input(other,session.id,{commandId:'bad',text:'x'}),()=>broker.close(other,session.id)]){await assert.rejects(invoke());assert.equal((await broker.read(viewer,session.id)).session.state,'active');}
});

test('closed terminal with evicted first frame never returns reconstructively incomplete deltas',async()=>{
 const {broker,viewer,source,session,task}=await active('observe');const bytes=Buffer.alloc(256*1024,65).toString('base64');
 for(let seq=2;seq<=9;seq++)await broker.exchange(source,'source',session.id,{lease:task.lease,afterCommand:0,frames:[frame(seq,false,bytes)]});await broker.close(viewer,session.id);
 await assert.rejects(broker.read(viewer,session.id,0),errorCode('TERMINAL_FRAME_LAG'));
});

test('first full frame activates the screen stream and read pages preserve cursor order', async () => {
  const { broker, viewer, session, source, task } = await active('observe');
  const page = await broker.read(viewer, session.id, 0); assert.equal(page.session.state, 'active'); assert.deepEqual(page.frames, [frame(1)]);
  await broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [frame(2), frame(3)] });
  assert.deepEqual((await broker.read(viewer, session.id, 1)).frames.map(f => f.seq), [2, 3]);
  assert.deepEqual((await broker.read(viewer, session.id, 3)).frames, []);
});

test('only creator subject can read or write; admin may release without acquiring control', async () => {
  const { store, broker, viewer, source, session, task } = await active();
  const admin = { ...owner, subjectId: 'other-phone', admin: true, grantId: 'admin-grant' };
  store.tokens.set(hash('admin'), admin); const other = { principal: admin, tokenHash: hash('admin') };
  await assert.rejects(broker.input(other, session.id, { commandId: 'steal', text: 'x' }), errorCode('TERMINAL_OWNER_REQUIRED'));
  await assert.rejects(broker.read(other, session.id), errorCode('TERMINAL_OWNER_REQUIRED'));
  assert.equal((await broker.read(viewer, session.id)).session.state, 'active');
  assert.equal((await broker.close(other, session.id)).state, 'closed');
  assert.deepEqual(await broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [] }), { commands: [], closed: true });
});

test('observation cannot enqueue keyboard input or resize; control is unique even through target aliases', async () => {
  const { store, broker, viewer, session } = await active('observe');
  await assert.rejects(broker.input(viewer, session.id, { commandId: 'write', text: 'x' }), errorCode('TERMINAL_CONTROL_REQUIRED'));
  await assert.rejects(broker.input(viewer, session.id, { commandId: 'resize', cols: 80, rows: 24 }), errorCode('TERMINAL_CONTROL_REQUIRED'));
  const control = await broker.open(viewer, openInput('control', 'control'));
  store.resources.set('alias', resource('alias', 'workspace', { config: { sourceId: 'source', nativeTargetId: 'native' } }));
  const alias = { ...openInput('alias', 'control'), targetId: 'alias' };
  const concurrent = await Promise.allSettled([broker.open(viewer, alias), broker.open(viewer, openInput('other-control', 'control'))]);
  assert.ok(concurrent.every(r => r.status === 'rejected' && errorCode('TERMINAL_CONTROL_BUSY')(r.reason)));
  await broker.close(viewer, control.id); assert.equal((await broker.open(viewer, alias)).state, 'opening');
});

test('queued input and resize are consumed once, and an unacknowledged exchange retry ends unknown', async () => {
  const { broker, viewer, source, session, task } = await active();
  await broker.input(viewer, session.id, { commandId: 'key', text: 'echo hello\r' });
  await broker.input(viewer, session.id, { commandId: 'size', cols: 80, rows: 24 });
  const delivered = await broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [] });
  assert.deepEqual(delivered.commands, [{ seq: 1, type: 'input', text: 'echo hello\r' }, { seq: 2, type: 'resize', cols: 80, rows: 24 }]);
  await assert.rejects(broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [] }), errorCode('TERMINAL_COMMAND_UNCERTAIN'));
  const page = await broker.read(viewer, session.id); assert.equal(page.session.state, 'unknown'); assert.equal(page.session.error, 'TERMINAL_COMMAND_UNCERTAIN');
  assert.equal((await broker.claim(source, 'source')), null);
});

test('acknowledged commands do not reappear; a duplicate input command identity cannot replay', async () => {
  const { broker, viewer, source, session, task } = await active();
  await broker.input(viewer, session.id, { commandId: 'key', text: 'x' });
  await broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [] });
  assert.deepEqual((await broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 1, frames: [] })).commands, []);
  await assert.rejects(broker.input(viewer, session.id, { commandId: 'key', text: 'x' }), errorCode('TERMINAL_COMMAND_UNCERTAIN'));
});

test('the creator token is reauthenticated during every source exchange and cannot be replaced by a new grant', async () => {
  for (const replacement of [null, { ...owner, grantId: 'replacement-grant' }, { ...owner, admin: false }]) {
    const { store, broker, viewer, source, session, task } = await active();
    if (replacement) store.tokens.set(viewer.tokenHash, replacement); else store.tokens.delete(viewer.tokenHash);
    await assert.rejects(broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [] }));
    store.tokens.set(viewer.tokenHash, owner);
    assert.equal((await broker.read(viewer, session.id)).session.state, 'unknown');
  }
});

test('viewer requests use the live administrator grant and token grant identity, never the supplied stale principal', async () => {
  const { store, broker, viewer, session } = await active();
  store.tokens.set(viewer.tokenHash, { ...owner, admin: false });
  await assert.rejects(broker.read(viewer, session.id), errorCode('FORBIDDEN'));
  store.tokens.set(viewer.tokenHash, owner);
  assert.equal((await broker.read(viewer, session.id)).session.state, 'unknown');
  store.tokens.set(viewer.tokenHash, { ...owner, grantId: 'changed' });
  await assert.rejects(broker.open(viewer, openInput('new')), errorCode('UNAUTHORIZED'));
});

test('connector source identity and owner are mandatory without any project grant; admin is not a source impersonation capability', async () => {
  const { store, broker, viewer } = setup(); await broker.open(viewer, openInput());
  for (const p of [{ ...connector, subjectId: 'phone', admin: true }, { ...connector, ownerId: 'another' }]) {
    store.tokens.set(hash('bad'), p); const caller = { principal: p, tokenHash: hash('bad') };
    await assert.rejects(broker.claim(caller, 'source'));
  }
  assert.equal((await broker.claim({ principal: connector, tokenHash: hash('connector') }, 'source'))?.session.sourceId, 'source');
});

test('only administrator principals may open terminals; a non-admin grant is denied before any resource is read', async () => {
  const { store, broker } = setup(); const member = { ...owner, subjectId: 'member', admin: false, grantId: 'member-grant' };
  store.tokens.set(hash('member'), member);
  await assert.rejects(broker.open({ principal: member, tokenHash: hash('member') }, openInput()), errorCode('FORBIDDEN'));
});

test('a lease is pinned to the claiming credential and cannot transfer to another source token', async () => {
  const { store, broker, viewer, source, session, task } = await active();
  const otherP = { ...connector, grantId: 'other-grant' }; store.tokens.set(hash('other-source'), otherP);
  await assert.rejects(broker.exchange({ principal: otherP, tokenHash: hash('other-source') }, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [] }), errorCode('TERMINAL_LEASE_INVALID'));
  await assert.rejects(broker.exchange(source, 'source', session.id, { lease: 'wrong-lease'.repeat(4), afterCommand: 0, frames: [] }), errorCode('TERMINAL_LEASE_INVALID'));
  assert.equal((await broker.read(viewer, session.id)).session.state, 'active');
  store.tokens.delete(source.tokenHash);
  await assert.rejects(broker.read(viewer, session.id));
  store.tokens.set(source.tokenHash, connector);
  assert.equal((await broker.read(viewer, session.id)).session.state, 'unknown');
});

test('all current ancestors are checked on read, input and exchange; missing, disabled and cyclic ancestry fails closed', async () => {
  for (const path of ['read', 'input', 'exchange'] as const) {
    for (const mutation of ['missing', 'disabled', 'cycle'] as const) {
      const { store, broker, viewer, source, session, task } = await active();
      if (mutation === 'missing') store.resources.delete('device');
      if (mutation === 'disabled') store.resources.get('device')!.enabled = false;
      if (mutation === 'cycle') store.resources.get('device')!.parentId = 'source';
      const action = path === 'read' ? broker.read(viewer, session.id) : path === 'input' ? broker.input(viewer, session.id, { commandId: 'c', text: 'x' }) : broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [] });
      await assert.rejects(action);
      store.resources.set('device', resource('device', 'device'));
      assert.equal((await broker.read(viewer, session.id)).session.state, 'unknown');
    }
  }
});

test('target mapping and terminal capability changes invalidate an existing lease', async () => {
  for (const mutate of [(r: Resource) => { r.config.nativeTargetId = 'other'; }, (r: Resource) => { r.config.sourceId = 'other'; }]) {
    const { store, broker, source, session, task } = await active(); mutate(store.resources.get('target')!);
    await assert.rejects(broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [] }));
  }
  const { store, broker, viewer } = setup(); store.resources.get('source')!.capabilities = ['terminal.attach'];
  await assert.rejects(broker.open(viewer, openInput()), errorCode('TERMINAL_CAPABILITY_UNAVAILABLE'));
});

test('a missing initial full screen, frame gaps and repeated sequences close unknown without accepting partial batches', async () => {
  for (const frames of [[frame(1, false)], [frame(2, true)], [frame(1), frame(3)], [frame(1), frame(1)]]) {
    const { broker, viewer, source } = setup(); const session = await broker.open(viewer, openInput()); const task = await broker.claim(source, 'source'); assert.ok(task);
    await assert.rejects(broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames }), errorCode('TERMINAL_FRAME_GAP'));
    const page = await broker.read(viewer, session.id); assert.equal(page.session.state, 'unknown'); assert.deepEqual(page.frames, []);
  }
});

test('frame ring overflow closes a lagging viewer and old snapshots are never substituted', async () => {
  const { broker, viewer, source, session, task } = await active('observe');
  for (let seq = 2; seq <= 256; seq++) await broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [frame(seq)] });
  await assert.rejects(broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [frame(257)] }), errorCode('TERMINAL_FRAME_LAG'));
  assert.equal((await broker.read(viewer, session.id)).session.error, 'TERMINAL_FRAME_LAG');
});

test('frame byte bounds are enforced even before the count bound, and page results are bounded', async () => {
  const { broker, viewer, source, session, task } = await active('observe');
  const bytes = Buffer.alloc(256 * 1024, 65).toString('base64');
  for (let seq = 2; seq <= 8; seq++) await broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [frame(seq, false, bytes)] });
  const page = await broker.read(viewer, session.id); assert.ok(page.frames.length < 8); assert.equal(page.hasMore, true);
  await broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [frame(9, false, bytes)] });
  await assert.rejects(broker.read(viewer, session.id, 0), errorCode('TERMINAL_FRAME_LAG'));
});

test('pending command count and UTF-8 bytes are bounded and overflow releases control unknown', async () => {
  for (const byteBound of [false, true]) {
    const { broker, viewer, session } = await active();
    const text = byteBound ? '界'.repeat(8192) : 'x'; const count = byteBound ? 2 : 64;
    for (let i = 0; i < count; i++) await broker.input(viewer, session.id, { commandId: `c${i}`, text });
    await assert.rejects(broker.input(viewer, session.id, { commandId: 'overflow', text }), errorCode('TERMINAL_INPUT_OVERFLOW'));
    assert.equal((await broker.read(viewer, session.id)).session.state, 'unknown');
  }
});

test('connector error is sanitized, closes unknown, and a clean release closes normally', async () => {
  const fixture = await active(); const { broker, viewer, source, session, task } = fixture;
  assert.deepEqual(await broker.exchange(source, 'source', session.id, { lease: task.lease, afterCommand: 0, frames: [], error: 'secret bearer something' }), { commands: [], closed: true });
  const ended = (await broker.read(viewer, session.id)).session; assert.equal(ended.state, 'unknown'); assert.equal(ended.error, 'TERMINAL_CONNECTOR_FAILED');
  const second = await active();
  await second.broker.exchange(second.source, 'source', second.session.id, { lease: second.task.lease, afterCommand: 0, frames: [], closed: true });
  assert.equal((await second.broker.read(second.viewer, second.session.id)).session.state, 'closed');
});

test('session limit, heartbeat loss, viewer idle, hard TTL and restart are explicit bounded lifecycle outcomes', async () => {
  const { broker, viewer, source, advance } = setup();
  const first = await broker.open(viewer, openInput('0'));
  for (let i = 1; i < 20; i++) await broker.open(viewer, openInput(String(i)));
  await assert.rejects(broker.open(viewer, openInput('overflow')), errorCode('TERMINAL_SESSION_LIMIT'));
  await broker.close(viewer, first.id); await broker.open(viewer, openInput('replacement'));
  const task = await broker.claim(source, 'source'); assert.ok(task);
  advance(TERMINAL_LIMITS.heartbeatMs); broker.sweep();
  assert.equal((await broker.read(viewer, task.session.id)).session.error, 'TERMINAL_HEARTBEAT_LOST');
  const idle = await broker.open(viewer, openInput('idle')); advance(TERMINAL_LIMITS.idleMs); broker.sweep();
  assert.equal((await broker.read(viewer, idle.id)).session.error, 'TERMINAL_VIEWER_IDLE');
  const ttl = setup(); const long = await ttl.broker.open(ttl.viewer, openInput());
  for (let elapsed = 0; elapsed < TERMINAL_LIMITS.ttlMs; elapsed += 10_000) { ttl.advance(10_000); if (elapsed + 10_000 < TERMINAL_LIMITS.ttlMs) await ttl.broker.read(ttl.viewer, long.id); }
  assert.equal((await ttl.broker.read(ttl.viewer, long.id)).session.error, 'TERMINAL_EXPIRED');
  ttl.broker.stop(); await assert.rejects(ttl.broker.open(ttl.viewer, openInput('stopped')), errorCode('TERMINAL_STOPPED'));
  await assert.rejects(new TerminalBroker(ttl.store).read(ttl.viewer, long.id), errorCode('NOT_FOUND'));
});
