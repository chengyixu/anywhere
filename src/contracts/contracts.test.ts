import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

test('resource input rejects unknown kind and blank names before storage', async () => {
  const c = await import('./index.js');
  assert.equal(c.ResourceInputSchema.safeParse({ kind: 'secret', name: 'x' }).success, false);
  assert.equal(c.ResourceInputSchema.safeParse({ kind: 'project', name: 'EVE' }).success, false, 'projects no longer exist');
  assert.equal(c.ResourceInputSchema.safeParse({ kind: 'thread', name: '  ' }).success, false);
  assert.deepEqual(c.ResourceInputSchema.parse({ kind: 'thread', name: ' EVE ' }), {
    kind: 'thread', name: 'EVE', enabled: true, config: {}, capabilities: [],
  });
});

test('a name-only patch does not reset existing configuration or capabilities', async () => {
  const c = await import('./index.js');
  assert.deepEqual(c.ResourcePatchSchema.parse({ name: 'Renamed' }), { name: 'Renamed' });
});

test('hosted Work needs no native target while attach remains explicit', async () => {
  const c = await import('./index.js');
  const base = { threadId: 't1', input: 'Review the idea', requestId: 'req1' };
  assert.equal(c.RunInputSchema.safeParse({ ...base, mode: 'work' }).success, true);
  assert.equal(c.RunInputSchema.safeParse({ ...base, mode: 'attach' }).success, false);
  assert.equal(c.RunInputSchema.safeParse({ ...base, mode: 'work', targetId:'native' }).success, true);
  assert.equal(c.RunInputSchema.safeParse({ ...base, mode: 'discuss', targetId:'native' }).success, false);
  assert.equal(c.RunInputSchema.safeParse({ ...base, mode: 'discuss' }).success, true);
});

test('social execution supports hosted Work and optional native selection', async () => {
  const c = await import('./index.js');
  assert.deepEqual(c.SocialExecutionSchema.parse({}), { mode: 'discuss' });
  assert.equal(c.SocialExecutionSchema.safeParse({ mode: 'work' }).success, true);
  assert.deepEqual(c.SocialExecutionSchema.parse({ mode: 'work', targetId: 'native-target' }), { mode: 'work', targetId: 'native-target' });
  assert.equal(c.SocialExecutionSchema.safeParse({ mode: 'attach', targetId: 'native-target' }).success, false);
  assert.equal(c.SocialExecutionSchema.safeParse({ mode: 'discuss', targetId: 'native-target' }).success, false);
});

test('run and social contracts carry no project or per-request memory routing', async () => {
  const c = await import('./index.js');
  const run = { projectId: 'p1', threadId: 't1', input: 'Question', requestId: 'r1', memoryProjectIds: ['p2'] };
  const parsed=c.RunInputSchema.safeParse(run);
  assert.equal(parsed.success,true);
  if(parsed.success){assert.equal('memoryProjectIds' in parsed.data,false);assert.equal('projectId' in parsed.data,false);}
  assert.equal(c.SocialExecutionSchema.safeParse({ mode: 'work', memoryProjectIds: ['p2'] }).success,false);
});

test('history schemas are exported and registered for client and generated contract consumers', async () => {
  const c = await import('./index.js');
  assert.equal(typeof c.schemas.HistoryInventory?.parse, 'function', 'canonical inventory is registered');
  const inventory = { sessions: [{ agent: 'pi', id: 'existing', key: 'pi:existing', source: 'gateway', retainedTextBytes: 0 }], limit: 5000, possiblyTruncated: false };
  assert.deepEqual(c.HistoryInventorySchema.parse(inventory), inventory);
  assert.equal(c.schemas.HistorySession, c.HistorySessionSchema);
  assert.equal('HistoryAdoptInput' in c.schemas, false, 'sessions are ingested automatically, never adopted');
  assert.equal('HistoryAdoptResult' in c.schemas, false);
});

test('generated run-list query contract shares canonical optional ID validation', async () => {
  const { IdSchema } = await import('./index.js');
  const document = JSON.parse(await readFile(new URL('../../contracts/openapi.json', import.meta.url), 'utf8'));
  const { $schema: _, ...id } = z.toJSONSchema(IdSchema, { target: 'draft-7', io: 'output' });
  assert.deepEqual(document.paths['/api/runs'].get.parameters, [
    { name: 'threadId', in: 'query', required: false, schema: id },
    { name: 'requestId', in: 'query', required: false, schema: id },
  ]);
});

test('shared fixture preserves opaque platform IDs and explicit incomplete context', async () => {
  const c = await import('./index.js');
  const input = { id: 'c1', ownerId: 'o1', threadId: 't1', sourceId: 's1', nativeSessionId: 'n1', archiveId: 'a1', role: 'user', text: '那个风控想法', occurredAt: '2026-10-14T00:00:00.000Z', sequence: 1, cut: true, metadata: { platformId: '18446744073709551615' } };
  assert.deepEqual(c.ContextItemSchema.parse(input), input);
});

test('principals carry owner and subject identity only; project grants cannot be smuggled in', async () => {
  const c = await import('./index.js');
  const principal = { ownerId: 'o1', subjectId: 's1', admin: false };
  assert.deepEqual(c.PrincipalSchema.parse({ ...principal, projectIds: ['p1'] }), principal);
  assert.equal(c.SearchQuerySchema.parse({ query: 'x', projectId: 'p1' }).hasOwnProperty('projectId'), false);
});
