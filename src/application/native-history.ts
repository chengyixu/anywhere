import { HistoryInventorySchema, IdSchema, NativeHistoryAdoptInputSchema, type HistoryAdoptResult, type NativeHistoryAdoptInput, type Principal, type SessionBinding } from '../contracts/index.js';
import { AppError, type HistoryReader, type Store } from '../domain/ports.js';

/** Admit only the submitted candidate; official inventory metadata never leaves the server. */
export async function adoptNativeHistory(options: {
  store: Store; history?: HistoryReader; sync?: (binding: SessionBinding) => Promise<HistoryAdoptResult['sync']>;
}, principal: Principal, sourceId: string, value: NativeHistoryAdoptInput): Promise<HistoryAdoptResult> {
  const input = NativeHistoryAdoptInputSchema.parse(value);
  sourceId = IdSchema.parse(sourceId);
  if (principal.subjectId !== sourceId) throw new AppError('FORBIDDEN', 'Source identity grant required', 403);
  const scope = await options.store.resolveNativeHistoryScope(principal, sourceId, input.nativeWorkspaceId);
  if (!options.history) throw new AppError('HISTORY_UNCONFIGURED', 'Magpie history access is not configured', 503);
  const parsed = HistoryInventorySchema.safeParse(await options.history.list());
  if (!parsed.success) throw new AppError('HISTORY_INVALID', 'Invalid Magpie history inventory', 502);
  const session = parsed.data.sessions.find(session => session.agent === input.agent && session.id === input.sessionId && session.source === 'gateway');
  if (!session) throw new AppError('HISTORY_NOT_FOUND', 'Gateway session identity is not in the current Magpie inventory', 404);
  if (!options.sync) throw new AppError('ARCHIVE_UNCONFIGURED', 'Magpie archive access is not configured', 503);
  // The store revalidates source, live grant, ancestry and project mapping after the inventory await.
  const binding = await options.store.adoptNativeHistoryBinding(principal, sourceId, input, scope.projectId);
  return { binding, sync: await options.sync(binding) };
}
