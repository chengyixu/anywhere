import type { Resource, TerminalPage, TerminalSession } from '../../../src/contracts/index.js';

/** Resources here are already grant-filtered by the authenticated resource API. */
export function terminalTargets(resources: Resource[], thread: Resource, mode: TerminalSession['mode']): Resource[] {
  const byId = new Map(resources.map(value => [value.id, value]));
  byId.set(thread.id, thread);
  function available(resource: Resource): boolean {
    const seen = new Set<string>();
    let current: Resource | undefined = resource;
    while (current) {
      if (seen.has(current.id) || seen.size >= 256 || !current.enabled || current.ownerId !== thread.ownerId || current.config.removed === true) return false;
      seen.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return true;
  }
  if (thread.kind !== 'thread' || !available(thread)) return [];
  return resources.filter(target => {
    if ((target.kind !== 'source' && target.kind !== 'workspace') || !available(target) || typeof target.config.nativeTargetId !== 'string' || !target.config.nativeTargetId.trim() || target.config.nativeTargetId.length > 256) return false;
    const source = target.kind === 'source' ? target : typeof target.config.sourceId === 'string' ? byId.get(target.config.sourceId) : undefined;
    if (!source || source.kind !== 'source' || !available(source) || !source.capabilities.includes(`terminal.${mode}`)) return false;
    return true;
  });
}

export function sameTerminal(actual: TerminalSession, expected: TerminalSession): boolean {
  return actual.id === expected.id && actual.threadId === expected.threadId && actual.targetId === expected.targetId && actual.sourceId === expected.sourceId && actual.mode === expected.mode;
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
