import type { Resource, TerminalPage, TerminalSession } from '../../../src/contracts/index.js';

/** Resources here are already grant-filtered by the authenticated resource API. */
export function terminalTargets(resources: Resource[], project: Resource, thread: Resource, mode: TerminalSession['mode']): Resource[] {
  const byId = new Map(resources.map(value => [value.id, value]));
  byId.set(project.id, project);
  byId.set(thread.id, thread);
  function available(resource: Resource): boolean {
    const seen = new Set<string>();
    let current: Resource | undefined = resource;
    while (current) {
      if (seen.has(current.id) || seen.size >= 256 || !current.enabled || current.ownerId !== project.ownerId || current.config.removed === true) return false;
      seen.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return true;
  }
  if (project.kind !== 'project' || thread.kind !== 'thread' || thread.parentId !== project.id || !available(project) || !available(thread)) return [];
  return resources.filter(target => {
    if ((target.kind !== 'source' && target.kind !== 'workspace') || !available(target) || typeof target.config.nativeTargetId !== 'string' || !target.config.nativeTargetId.trim() || target.config.nativeTargetId.length > 256) return false;
    if (target.kind === 'workspace' ? target.parentId !== project.id : target.config.projectId !== project.id) return false;
    const source = target.kind === 'source' ? target : typeof target.config.sourceId === 'string' ? byId.get(target.config.sourceId) : undefined;
    if (!source || source.kind !== 'source' || !available(source) || !source.capabilities.includes(`terminal.${mode}`)) return false;
    if (typeof source.config.projectId === 'string' && source.config.projectId !== project.id) return false;
    const parent = source.parentId ? byId.get(source.parentId) : undefined;
    return parent?.kind !== 'project' || parent.id === project.id;
  });
}

export function sameTerminal(actual: TerminalSession, expected: TerminalSession): boolean {
  return actual.id === expected.id && actual.projectId === expected.projectId && actual.threadId === expected.threadId && actual.targetId === expected.targetId && actual.sourceId === expected.sourceId && actual.mode === expected.mode;
}

/** Validate the complete page before admitting any ANSI bytes to the renderer. */
export function terminalPageCursor(page: TerminalPage, expected: TerminalSession, after: number): number {
  if (!sameTerminal(page.session, expected)) throw new Error('TERMINAL_SESSION_MISMATCH: The terminal response belongs to another session.');
  let cursor = after;
  for (const frame of page.frames) {
    if (frame.seq !== cursor + 1 || (cursor === 0 && !frame.full)) throw new Error('TERMINAL_FRAME_GAP: Terminal screen history is incomplete.');
    cursor = frame.seq;
  }
  if (page.session.cursor < cursor || (page.hasMore ? cursor === after || page.session.cursor <= cursor : page.session.cursor !== cursor)) throw new Error('TERMINAL_FRAME_GAP: Terminal screen history is incomplete.');
  return cursor;
}
