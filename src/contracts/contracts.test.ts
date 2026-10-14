import test from 'node:test';
import assert from 'node:assert/strict';

test('resource input rejects unknown kind and blank names before storage', async () => {
  const c = await import('./index.js');
  assert.equal(c.ResourceInputSchema.safeParse({ kind: 'secret', name: 'x' }).success, false);
  assert.equal(c.ResourceInputSchema.safeParse({ kind: 'project', name: '  ' }).success, false);
  assert.deepEqual(c.ResourceInputSchema.parse({ kind: 'project', name: ' EVE ' }), {
    kind: 'project', name: 'EVE', enabled: true, config: {}, capabilities: [],
  });
});

test('a name-only patch does not reset existing configuration or capabilities', async () => {
  const c = await import('./index.js');
  assert.deepEqual(c.ResourcePatchSchema.parse({ name: 'Renamed' }), { name: 'Renamed' });
});

test('run submission requires an explicit runtime for work or attach', async () => {
  const c = await import('./index.js');
  const base = { projectId: 'p1', threadId: 't1', input: 'Review the idea', requestId: 'req1' };
  assert.equal(c.RunInputSchema.safeParse({ ...base, mode: 'work' }).success, false);
  assert.equal(c.RunInputSchema.safeParse({ ...base, mode: 'discuss' }).success, true);
});

test('shared fixture preserves opaque platform IDs and explicit incomplete context', async () => {
  const c = await import('./index.js');
  const input = { id: 'c1', ownerId: 'o1', projectId: 'p1', threadId: 't1', sourceId: 's1', nativeSessionId: 'n1', archiveId: 'a1', role: 'user', text: '那个风控想法', occurredAt: '2026-10-14T00:00:00.000Z', sequence: 1, cut: true, metadata: { platformId: '18446744073709551615' } };
  assert.deepEqual(c.ContextItemSchema.parse(input), input);
});
