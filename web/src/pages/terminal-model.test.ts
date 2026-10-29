import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ResourceSchema, TerminalPageSchema, TerminalSessionSchema, type Resource } from '../../../src/contracts/index.js';
import { terminalPageCursor, terminalTargets } from './terminal-model.js';

const stamp = '2026-10-15T00:00:00Z';
function resource(id: string, kind: Resource['kind'], extras: Partial<Resource> = {}): Resource {
  return ResourceSchema.parse({ id, kind, name: id, ownerId: 'owner', revision: 1, createdAt: stamp, updatedAt: stamp, ...extras });
}
const project = resource('p', 'project');
const thread = resource('t', 'thread', { parentId: 'p' });
const device = resource('d', 'device');
const source = resource('s', 'source', { parentId: 'd', config: { projectId: 'p', nativeTargetId: 'native' }, capabilities: ['terminal.observe'] });
const workspace = resource('w', 'workspace', { parentId: 'p', config: { sourceId: 's', nativeTargetId: 'pane' } });
const resources = [project, thread, device, source, workspace];
const session = TerminalSessionSchema.parse({ id: 'terminal', projectId: 'p', threadId: 't', targetId: 's', sourceId: 's', mode: 'observe', state: 'active', cols: 80, rows: 24, cursor: 0 });
const frame = (seq: number, full = seq === 1) => ({ seq, full, width: 80, height: 24, encoding: 'ansi', bytes: 'b2s=' });
const page = (frames = [frame(1)], cursor = frames.at(-1)?.seq ?? 0, hasMore = false) => TerminalPageSchema.parse({ session: { ...session, cursor }, frames, hasMore });

test('terminal targets require explicit source capabilities and project bindings', () => {
  assert.deepEqual(terminalTargets(resources, project, thread, 'observe').map(value => value.id), ['s', 'w']);
  assert.deepEqual(terminalTargets(resources, project, thread, 'control'), []);
  assert.deepEqual(terminalTargets(resources.map(value => value.id === 's' ? { ...value, config: { projectId: 'other', nativeTargetId: 'native' } } : value), project, thread, 'observe'), []);
  // Workspaces name their own native pane; the source need not name a native pane itself.
  assert.deepEqual(terminalTargets(resources.map(value => value.id === 's' ? { ...value, config: { nativeTargetId: '' } } : value), project, thread, 'observe').map(value => value.id), ['w']);
});

test('every known ancestor, thread and source must remain enabled, owned and acyclic', () => {
  const root = resource('root', 'device', { enabled: false });
  assert.deepEqual(terminalTargets([...resources.map(value => value.id === 'd' ? { ...value, parentId: 'root' } : value), root], project, thread, 'observe'), []);
  for (const invalid of [{ enabled: false }, { config: { removed: true } }, { ownerId: 'other' }, { parentId: 's' }]) {
    assert.deepEqual(terminalTargets(resources.map(value => value.id === 'd' ? { ...value, ...invalid } : value), project, thread, 'observe'), []);
  }
  assert.deepEqual(terminalTargets(resources, project, { ...thread, enabled: false }, 'observe'), []);
  assert.deepEqual(terminalTargets(resources, project, { ...thread, parentId: 'other' }, 'observe'), []);
});

test('frame pages advance only through contiguous history with an initial full frame', () => {
  assert.equal(terminalPageCursor(page(), session, 0), 1);
  assert.equal(terminalPageCursor(page([frame(2, false)], 3, true), session, 1), 2);
  assert.equal(terminalPageCursor(page([], 1), session, 1), 1);
  for (const invalid of [page([frame(1, false)]), page([frame(2)]), page([frame(1), frame(3)]), page([frame(1), frame(1)]), page([frame(1)], 2), page([], 1, true), page([frame(1)], 1, true)]) {
    assert.throws(() => terminalPageCursor(invalid, session, 0), /TERMINAL_FRAME_GAP/);
  }
});

test('frame pages cannot switch session identity or regress the cursor', () => {
  for (const field of ['id', 'projectId', 'threadId', 'targetId', 'sourceId', 'mode'] as const) {
    const value = field === 'mode' ? 'control' : 'other';
    assert.throws(() => terminalPageCursor({ ...page(), session: { ...session, cursor: 1, [field]: value } }, session, 0), /TERMINAL_SESSION_MISMATCH/);
  }
  assert.throws(() => terminalPageCursor(page([], 0), session, 1), /TERMINAL_FRAME_GAP/);
});
