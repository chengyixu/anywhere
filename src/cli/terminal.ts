import { setTimeout as delay } from 'node:timers/promises';
import { AnywhereApiError, type AnywhereClient } from '../client/index.js';
import {
  TerminalExchangeResultSchema, TerminalExchangeSchema, TerminalTaskSchema, TERMINAL_LIMITS,
  type TerminalTask,
} from '../contracts/terminal.js';
import { HerdrTerminalRuntime, type NativeTerminalSession } from '../infrastructure/runtime/terminal.js';
import { ConnectorConfigSchema, type ConnectorConfig } from './connector.js';

export interface TerminalRuntime { open(task: TerminalTask, signal?: AbortSignal): Promise<NativeTerminalSession>; }
export interface TerminalConnectorOptions { once?: boolean; pollMs?: number; signal?: AbortSignal; runtime?: TerminalRuntime; }
type TerminalClient = Pick<AnywhereClient, 'me' | 'claimTerminal' | 'exchangeTerminal'>;

/** One outbound lease at a time. Ambiguous exchanges and native writes are never replayed. */
export async function runTerminalConnector(client: TerminalClient, input: ConnectorConfig, options: TerminalConnectorOptions = {}): Promise<{ claimed: number; closed: number }> {
  const config = ConnectorConfigSchema.parse(input);
  const pollMs = options.pollMs ?? 250;
  if (!Number.isSafeInteger(pollMs) || pollMs < 100 || pollMs > TERMINAL_LIMITS.heartbeatMs / 2) {
    throw new AnywhereApiError('configuration', `Terminal polling interval must be 100–${TERMINAL_LIMITS.heartbeatMs / 2} milliseconds`);
  }
  const counts = { claimed: 0, closed: 0 };
  if (options.signal?.aborted) return counts;
  const principal = await client.me(options.signal);
  if (principal.subjectId !== config.sourceId) throw new AnywhereApiError('forbidden', 'Terminal connector source identity does not match its configured source ID', 403);
  const runtime = options.runtime ?? new HerdrTerminalRuntime(config);
  const seenSessions = new Set<string>(), seenLeases = new Set<string>();

  while (!options.signal?.aborted) {
    let value: TerminalTask | null;
    try { value = await client.claimTerminal(config.sourceId, options.signal); }
    catch (error) { if (options.signal?.aborted) break; throw error; }
    if (value) {
      const task = TerminalTaskSchema.parse(value);
      if (seenSessions.has(task.session.id) || seenLeases.has(task.lease)) throw new AnywhereApiError('unknown_outcome', 'Previously claimed terminal session or lease was offered again; native execution was not repeated');
      seenSessions.add(task.session.id); seenLeases.add(task.lease); counts.claimed++;
      let native: NativeTerminalSession | undefined;
      let afterCommand = 0;
      let failure: Error | undefined;
      let endedByCore = false;
      const disconnected = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, disconnected.signal]) : disconnected.signal;
      try {
        if (task.session.sourceId !== config.sourceId) throw new AnywhereApiError('forbidden', 'Terminal task source identity does not match this connector', 403);
        if (!principal.projectIds.includes(task.session.projectId)) throw new AnywhereApiError('forbidden', 'Terminal task project grant is unavailable', 403);
        if (!config.targets.some(target => target.id === task.nativeTargetId)) throw new AnywhereApiError('forbidden', 'Terminal target is not registered to this source', 403);
        if (options.signal?.aborted) throw new Error('Terminal stopped before native execution; input outcome unknown');
        native = await runtime.open(task, options.signal);
        void native.finished.then(() => disconnected.abort());
        await native.ready;
        while (!options.signal?.aborted) {
          if (native.closed || native.error) throw new Error(native.error ?? 'Terminal native stream disconnected; input outcome unknown');
          const exchange = TerminalExchangeSchema.parse({ lease: task.lease, frames: native.takeFrames(), afterCommand });
          let result;
          try { result = TerminalExchangeResultSchema.parse(await client.exchangeTerminal(config.sourceId, task.session.id, exchange, signal)); }
          catch { throw new AnywhereApiError('unknown_outcome', 'Terminal exchange failed; native input outcome unknown'); }
          if (result.closed) { endedByCore = true; break; }
          if (options.signal?.aborted || native.closed || native.error) throw new Error('Terminal disconnected during exchange; native input outcome unknown');
          // A bad later command must not admit an earlier input from the same batch.
          let expected = afterCommand;
          for (const command of result.commands) {
            if (task.session.mode !== 'control' || command.seq !== ++expected) throw new AnywhereApiError('unknown_outcome', 'Terminal command sequence gap, replay or observation input; native input outcome unknown');
          }
          for (const command of result.commands) {
            if (signal.aborted || native.closed || native.error) throw new Error('Terminal disconnected before write; native input outcome unknown');
            await native.write(command);
            afterCommand = command.seq;
          }
          if (!result.commands.length) await delay(pollMs, undefined, { signal });
        }
      } catch (error) {
        failure = error instanceof AnywhereApiError ? error : new AnywhereApiError('unknown_outcome', 'Terminal native stream failed; input outcome unknown');
      } finally {
        await native?.stop();
      }
      if (!endedByCore) {
        // This is a single closure notification, never a retry of frames or input.
        const error = failure ? failure.message.slice(0, 256) : 'Terminal connector stopped; native input outcome unknown';
        try {
          await client.exchangeTerminal(config.sourceId, task.session.id, { lease: task.lease, frames: [], afterCommand, closed: true, error }, AbortSignal.timeout(5000));
        } catch {
          failure ??= new AnywhereApiError('unknown_outcome', 'Terminal closure exchange failed; native input outcome unknown');
        }
      }
      counts.closed++;
      if (failure && !options.signal?.aborted) throw failure;
    }
    if (options.once || options.signal?.aborted) break;
    try { await delay(pollMs, undefined, { signal: options.signal }); }
    catch (error) { if (options.signal?.aborted) break; throw error; }
  }
  return counts;
}
