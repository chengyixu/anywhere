import test from 'node:test';
import assert from 'node:assert/strict';
import { AnywhereService } from './service.js';
import type { ArchiveExchange, HistoryInventory, HistorySession, Principal, SessionBinding } from '../contracts/index.js';
import type { ArchiveReader, HistoryReader, IngestCandidate, ProjectionInput, Store } from '../domain/ports.js';

const stamp = '2026-10-29T00:00:00.000Z';
const owner: Principal = { ownerId: 'owner', subjectId: 'owner', admin: true };
const session = (id: string, overrides: Partial<HistorySession> = {}): HistorySession => ({ agent: 'pi', id, key: `pi:${id}`, source: 'gateway', updatedAt: stamp, retainedTextBytes: 10, ...overrides });
const inventory = (sessions: HistorySession[]): HistoryInventory => ({ sessions, limit: 5000, possiblyTruncated: false });
const binding = (id: string): SessionBinding => ({ id: `binding-${id}`, ownerId: 'owner', threadId: `thread-${id}`, agent: 'pi', nativeSessionId: id, gatewaySessionId: id, createdAt: stamp });
const exchange = (sessionId: string): ArchiveExchange => ({ archiveId: `archive-${sessionId}`, agent: 'pi', sessionId, occurredAt: stamp, input: [{ role: 'user', text: `question ${sessionId}` }], output: [{ role: 'assistant', text: `answer ${sessionId}` }, { role: 'assistant', text: '' }], cut: false, metadata: {} });

interface Options {
  owners?: Principal[];
  magpieOwnerId?: string;
  list?: () => Promise<unknown>;
  /** Bindings the store reports as changed, derived from the candidates it receives. */
  changed?: (candidates: IngestCandidate[]) => Array<{ binding: SessionBinding; signature: string }>;
  read?: (binding: SessionBinding) => Promise<ArchiveExchange[]>;
  configured?: { archive?: boolean; history?: boolean };
}
function fixture(options: Options = {}) {
  const events: string[] = [];
  const ingested: Array<{ principal: Principal; candidates: IngestCandidate[] }> = [];
  const projected: ProjectionInput[] = [];
  const synced: Array<{ principal: Principal; bindingId: string; signature: string }> = [];
  const reads: string[] = [];
  const store = {
    async ownerPrincipals() { return options.owners ?? [owner]; },
    async ingestSessions(principal: Principal, candidates: IngestCandidate[]) {
      events.push('ingest'); ingested.push({ principal, candidates });
      return options.changed ? options.changed(candidates) : [];
    },
    async projectExchange(input: ProjectionInput) { events.push(`project:${input.binding.id}`); projected.push(input); return input.parts.length; },
    async markSynced(principal: Principal, bindingId: string, signature: string) { events.push(`sync:${bindingId}`); synced.push({ principal, bindingId, signature }); },
  } satisfies Partial<Store>;
  const history: HistoryReader = { async list() { events.push('list'); return (options.list ? options.list() : inventory([])) as Promise<HistoryInventory>; } };
  const archive: ArchiveReader = { async read(value) { events.push(`read:${value.id}`); reads.push(value.id); return options.read ? options.read(value) : [exchange(value.nativeSessionId)]; } };
  const service = new AnywhereService({
    store: store as unknown as Store,
    ...(options.configured?.history === false ? {} : { history }),
    ...(options.configured?.archive === false ? {} : { archive }),
    ...(options.magpieOwnerId ? { magpieOwnerId: options.magpieOwnerId } : {}),
  });
  return { service, events, ingested, projected, synced, reads };
}

test('refreshArchives passes only unbound gateway inventory sessions to ingestSessions', async () => {
  const f = fixture({ list: async () => inventory([
    session('gateway-one', { title: 'Planning', cwd: '/work/one', updatedAt: '2026-10-29T01:00:00.000Z', retainedTextBytes: 42 }),
    session('native-one', { source: 'native' }),
    session('unknown-one', { source: 'unknown' }),
    session('gateway-two', { agent: 'claude', key: 'claude:gateway-two', updatedAt: undefined, retainedTextBytes: 7 }),
  ]) });
  const result = await f.service.refreshArchives();
  assert.equal(result.imported, 0); assert.deepEqual(result.errors, []);
  assert.equal(f.ingested.length, 1);
  assert.deepEqual(f.ingested[0]?.principal, owner);
  assert.deepEqual(f.ingested[0]?.candidates, [
    { agent: 'pi', id: 'gateway-one', title: 'Planning', cwd: '/work/one', signature: '2026-10-29T01:00:00.000Z:42' },
    { agent: 'claude', id: 'gateway-two', signature: ':7' },
  ]);
  assert.deepEqual(f.reads, [], 'nothing reported as changed means nothing is read again');
});

test('a session whose inventory entry shows neither time nor size is re-read through a time-bucketed signature', async () => {
  const f = fixture({ list: async () => inventory([session('bare', { updatedAt: undefined, retainedTextBytes: undefined })]) });
  await f.service.refreshArchives();
  assert.match(f.ingested[0]!.candidates[0]!.signature, /^unversioned:\d+$/);
});

test('only bindings returned by ingestSessions are re-read, projected, and then marked synced with their signature', async () => {
  const changed = [{ binding: binding('b'), signature: 'sig-b' }, { binding: binding('d'), signature: 'sig-d' }];
  const f = fixture({
    list: async () => inventory(['a', 'b', 'c', 'd'].map(id => session(id))),
    changed: () => changed,
  });
  const result = await f.service.refreshArchives();
  assert.deepEqual(f.reads, ['binding-b', 'binding-d']);
  assert.deepEqual(f.synced.map(({ bindingId, signature }) => [bindingId, signature]), [['binding-b', 'sig-b'], ['binding-d', 'sig-d']]);
  assert.deepEqual(f.synced.map(value => value.principal), [owner, owner]);
  assert.deepEqual(f.events, ['list', 'ingest', 'read:binding-b', 'project:binding-b', 'sync:binding-b', 'read:binding-d', 'project:binding-d', 'sync:binding-d'], 'a binding is marked synced only after its text was projected');
  assert.deepEqual(f.projected[0]?.parts, [{ role: 'user', text: 'question b', ordinal: 0 }, { role: 'assistant', text: 'answer b', ordinal: 1 }], 'empty parts are dropped');
  assert.equal(result.imported, 4); assert.deepEqual(result.errors, []);
});

test('at most 20 bindings are re-read per call; the rest stay unsynced for the next tick', async () => {
  const all = Array.from({ length: 25 }, (_, index) => ({ binding: binding(`s${index}`), signature: `sig-${index}` }));
  const f = fixture({ list: async () => inventory(all.map(value => session(value.binding.nativeSessionId))), changed: () => all });
  await f.service.refreshArchives();
  assert.equal(f.reads.length, 20);
  assert.deepEqual(f.reads, all.slice(0, 20).map(value => value.binding.id));
  assert.deepEqual(f.synced.map(value => value.bindingId), all.slice(0, 20).map(value => value.binding.id));
  assert.equal(f.ingested[0]?.candidates.length, 25, 'every session is still ingested; only the re-reads are bounded');
});

test('a failed re-read is reported, is not marked synced, and does not stop the remaining bindings', async () => {
  const changed = [{ binding: binding('bad'), signature: 'sig-bad' }, { binding: binding('good'), signature: 'sig-good' }];
  const f = fixture({
    list: async () => inventory([session('bad'), session('good')]), changed: () => changed,
    read: async value => { if (value.nativeSessionId === 'bad') throw new Error('private-archive-detail'); return [exchange(value.nativeSessionId)]; },
  });
  const result = await f.service.refreshArchives();
  assert.deepEqual(f.synced.map(value => value.bindingId), ['binding-good']);
  assert.equal(result.errors.length, 1); assert.match(result.errors[0]!, /^binding-bad: /);
  assert.doesNotMatch(result.errors[0]!, /private-archive-detail/);
});

test('an unavailable or invalid inventory is reported in errors and nothing is ingested or read', async () => {
  for (const list of [
    async () => { throw new Error('private-admin-key connection refused'); },
    async () => ({ sessions: 'nope' }),
  ]) {
    const f = fixture({ list });
    const result = await f.service.refreshArchives();
    assert.equal(result.imported, 0); assert.equal(result.errors.length, 1);
    assert.match(result.errors[0]!, /Magpie inventory unavailable/);
    assert.doesNotMatch(result.errors[0]!, /private-admin-key/);
    assert.deepEqual(f.ingested, []); assert.deepEqual(f.reads, []); assert.deepEqual(f.synced, []);
  }
});

test('no owner or an ambiguous owner is reported as an error and nothing is ingested', async () => {
  const second: Principal = { ownerId: 'second-owner', subjectId: 'second-owner', admin: true };
  for (const owners of [[], [owner, second]]) {
    const f = fixture({ owners, list: async () => inventory([session('s')]) });
    const result = await f.service.refreshArchives();
    assert.equal(result.imported, 0);
    assert.deepEqual(result.errors, ['Magpie gateway sessions need exactly one configured owner']);
    assert.deepEqual(f.events, [], 'neither the inventory nor the store is touched without an owner');
  }
});

test('a configured Magpie owner disambiguates several owners, and a lone owner needs no configuration', async () => {
  const second: Principal = { ownerId: 'second-owner', subjectId: 'second-owner', admin: true };
  const chosen = fixture({ owners: [owner, second], magpieOwnerId: 'second-owner', list: async () => inventory([session('s')]) });
  assert.deepEqual((await chosen.service.refreshArchives()).errors, []);
  assert.deepEqual(chosen.ingested[0]?.principal, second);
  const lone = fixture({ owners: [second], list: async () => inventory([session('s')]) });
  assert.deepEqual((await lone.service.refreshArchives()).errors, []);
  assert.deepEqual(lone.ingested[0]?.principal, second);
  const unknown = fixture({ owners: [owner, second], magpieOwnerId: 'missing-owner', list: async () => inventory([session('s')]) });
  assert.equal((await unknown.service.refreshArchives()).errors.length, 1, 'an unknown configured owner among several is ambiguous, not a guess');
});

test('without a configured archive or history reader refreshArchives is inert', async () => {
  for (const configured of [{ archive: false }, { history: false }]) {
    const f = fixture({ configured });
    assert.deepEqual(await f.service.refreshArchives(), { imported: 0, errors: [] });
    assert.deepEqual(f.events, []);
  }
});
