import { z } from 'zod';
import {
  NativeHistoryAdoptInputSchema, HistoryInventorySchema, HistoryAdoptInputSchema, HistoryAdoptResultSchema,
  CursorAckSchema, CursorResultSchema, ArchiveSyncResultSchema, ContextItemSchema, ContextPageSchema,
  ErrorSchema, HealthSchema, IdSchema, OkSchema, PrincipalSchema, ResourceInputSchema,
  ResourceKindSchema, ResourcePatchSchema, ResourceSchema, RunInputSchema, RunSchema,
  RuntimeResultSchema, RuntimeTaskSchema, SearchQuerySchema, SearchResultSchema,
  SessionBindingInputSchema, SessionBindingSchema, SocialBindingInputSchema,
  TokenInputSchema, TokenResponseSchema, TerminalOpenInputSchema,TerminalSessionSchema,TerminalPageSchema,TerminalInputSchema,TerminalTaskSchema,TerminalExchangeSchema,TerminalExchangeResultSchema,
} from '../contracts/index.js';

export interface ClientConfig { baseUrl: string; token: string; timeoutMs?: number; }
export class AnywhereApiError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 0) { super(message); this.name = 'AnywhereApiError'; }
}
export function validateClientConfig(config: ClientConfig): ClientConfig {
  let url: URL;
  try { url = new URL(config.baseUrl); } catch { throw new AnywhereApiError('configuration', 'ANYWHERE_URL must be a valid core origin'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) {
    throw new AnywhereApiError('configuration', 'Core URL must be an HTTPS origin (HTTP permitted only on loopback), without credentials, path, query, or fragment');
  }
  if (!config.token || /\s/.test(config.token)) throw new AnywhereApiError('configuration', 'ANYWHERE_TOKEN must be a nonempty bearer token without whitespace');
  if (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1)) throw new AnywhereApiError('configuration', 'Request timeout must be a positive integer');
  return { ...config, baseUrl: url.origin };
}

/** Shared typed transport. Requests are attempted once, including ambiguous mutations. */
export class AnywhereClient {
  readonly #config: ClientConfig;
  constructor(config: ClientConfig) { this.#config = validateClientConfig(config); }
  #safe(message: string): string { return message.replaceAll(this.#config.token, '[redacted]'); }
  async #request<T>(method: string, path: string, schema: z.ZodType<T>, body?: unknown, signal?:AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await fetch(new URL(path, this.#config.baseUrl), {
        method, redirect: 'manual', signal: signal?AbortSignal.any([signal,AbortSignal.timeout(this.#config.timeoutMs??30_000)]):AbortSignal.timeout(this.#config.timeoutMs ?? 30_000),
        headers: { authorization: `Bearer ${this.#config.token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch { throw new AnywhereApiError('unavailable', 'Core request failed or timed out; outcome may be unknown for a mutation'); }
    let value: unknown;
    try { value = await response.json(); } catch { throw new AnywhereApiError('invalid_response', 'Core returned an invalid JSON response', response.status); }
    if (!response.ok) {
      const parsed = ErrorSchema.safeParse(value);
      throw new AnywhereApiError(parsed.success ? this.#safe(parsed.data.error.code) : 'http_error', parsed.success ? this.#safe(parsed.data.error.message) : `Core request failed (HTTP ${response.status})`, response.status);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new AnywhereApiError('invalid_response', 'Core returned an invalid contract response', response.status);
    return parsed.data;
  }
  async health() { return this.#request('GET', '/api/health', HealthSchema); }
  async me(signal?:AbortSignal) { return this.#request('GET', '/api/me', PrincipalSchema,undefined,signal); }
  async openTerminal(input:z.input<typeof TerminalOpenInputSchema>){return this.#request('POST','/api/terminals',TerminalSessionSchema,TerminalOpenInputSchema.parse(input));}
  async terminalPage(id:string,after=0,signal?:AbortSignal){return this.#request('GET',`/api/terminals/${encodeURIComponent(IdSchema.parse(id))}?after=${z.number().int().nonnegative().parse(after)}`,TerminalPageSchema,undefined,signal);}
  async terminalInput(id:string,input:z.input<typeof TerminalInputSchema>){return this.#request('POST',`/api/terminals/${encodeURIComponent(IdSchema.parse(id))}/input`,TerminalSessionSchema,TerminalInputSchema.parse(input));}
  async closeTerminal(id:string){return this.#request('POST',`/api/terminals/${encodeURIComponent(IdSchema.parse(id))}/close`,TerminalSessionSchema);}
  async claimTerminal(sourceId:string,signal?:AbortSignal){return this.#request('POST',`/api/runtime/${encodeURIComponent(IdSchema.parse(sourceId))}/terminals/claim`,TerminalTaskSchema.nullable(),undefined,signal);}
  async exchangeTerminal(sourceId:string,id:string,input:z.input<typeof TerminalExchangeSchema>,signal?:AbortSignal){return this.#request('POST',`/api/runtime/${encodeURIComponent(IdSchema.parse(sourceId))}/terminals/${encodeURIComponent(IdSchema.parse(id))}/exchange`,TerminalExchangeResultSchema,TerminalExchangeSchema.parse(input),signal);}
  async listResources(kind?: z.input<typeof ResourceKindSchema>) {
    const suffix = kind === undefined ? '' : `?${new URLSearchParams({ kind: ResourceKindSchema.parse(kind) })}`;
    return this.#request('GET', `/api/resources${suffix}`, ResourceSchema.array());
  }
  async createResource(input: z.input<typeof ResourceInputSchema>) { return this.#request('POST', '/api/resources', ResourceSchema, ResourceInputSchema.parse(input)); }
  async updateResource(id: string, patch: z.input<typeof ResourcePatchSchema>, revision: number) {
    return this.#request('PATCH', `/api/resources/${encodeURIComponent(IdSchema.parse(id))}`, ResourceSchema, { patch: ResourcePatchSchema.parse(patch), revision: z.number().int().positive().parse(revision) });
  }
  async removeResource(id: string) { return this.#request('DELETE', `/api/resources/${encodeURIComponent(IdSchema.parse(id))}`, OkSchema); }
  async historyInventory() { return this.#request('GET', '/api/history', HistoryInventorySchema); }
  async adoptHistory(input: z.input<typeof HistoryAdoptInputSchema>) { return this.#request('POST', '/api/history/adopt', HistoryAdoptResultSchema, HistoryAdoptInputSchema.parse(input)); }
  async adoptNativeHistory(sourceId: string, input: z.input<typeof NativeHistoryAdoptInputSchema>) { return this.#request('POST', `/api/sources/${encodeURIComponent(IdSchema.parse(sourceId))}/history/adopt`, HistoryAdoptResultSchema, NativeHistoryAdoptInputSchema.parse(input)); }
  async listBindings() { return this.#request('GET', '/api/bindings', SessionBindingSchema.array()); }
  async bindSession(input: z.input<typeof SessionBindingInputSchema>) { return this.#request('POST', '/api/bindings', SessionBindingSchema, SessionBindingInputSchema.parse(input)); }
  async search(input: z.input<typeof SearchQuerySchema>) { return this.#request('POST', '/api/context/search', SearchResultSchema, SearchQuerySchema.parse(input)); }
  async fetchContext(id: string, neighbors = 2) {
    const params = new URLSearchParams({ neighbors: String(z.number().int().min(0).max(20).parse(neighbors)) });
    return this.#request('GET', `/api/context/${encodeURIComponent(IdSchema.parse(id))}?${params}`, ContextItemSchema.array());
  }
  async catchup(projectId: string, consumer: string, limit = 30) {
    const params = new URLSearchParams({ projectId: IdSchema.parse(projectId), consumer: IdSchema.parse(consumer), limit: String(z.number().int().min(1).max(100).parse(limit)) });
    return this.#request('GET', `/api/context/catchup?${params}`, ContextPageSchema);
  }
  async ack(input: z.input<typeof CursorAckSchema>) { return this.#request('POST', '/api/context/ack', CursorResultSchema, CursorAckSchema.parse(input)); }
  async listRuns(threadId?: string, requestId?: string) {
    const params = new URLSearchParams();
    if (threadId !== undefined) params.set('threadId', IdSchema.parse(threadId));
    if (requestId !== undefined) params.set('requestId', IdSchema.parse(requestId));
    const suffix = params.size ? `?${params}` : '';
    return this.#request('GET', `/api/runs${suffix}`, RunSchema.array());
  }
  async submitRun(input: z.input<typeof RunInputSchema>) { return this.#request('POST', '/api/runs', RunSchema, RunInputSchema.parse(input)); }
  async getRun(id: string) { return this.#request('GET', `/api/runs/${encodeURIComponent(IdSchema.parse(id))}`, RunSchema); }
  async cancelRun(id: string) { return this.#request('POST', `/api/runs/${encodeURIComponent(IdSchema.parse(id))}/cancel`, RunSchema); }
  async syncArchive() { return this.#request('POST', '/api/archive/sync', ArchiveSyncResultSchema); }
  async bindSocial(input: z.input<typeof SocialBindingInputSchema>) { return this.#request('POST', '/api/socials/bindings', ResourceSchema, SocialBindingInputSchema.parse(input)); }
  async claimRuntime(sourceId: string) { return this.#request('POST', `/api/runtime/${encodeURIComponent(IdSchema.parse(sourceId))}/claim`, RuntimeTaskSchema.strict().nullable()); }
  async completeRuntime(sourceId: string, taskId: string, input: z.input<typeof RuntimeResultSchema>) {
    return this.#request('POST', `/api/runtime/${encodeURIComponent(IdSchema.parse(sourceId))}/tasks/${encodeURIComponent(IdSchema.parse(taskId))}/complete`, RunSchema, RuntimeResultSchema.parse(input));
  }
  async createToken(input: z.input<typeof TokenInputSchema>) { return this.#request('POST', '/api/tokens', TokenResponseSchema, TokenInputSchema.parse(input)); }
  async revokeToken(id: string) { return this.#request('DELETE', `/api/tokens/${encodeURIComponent(IdSchema.parse(id))}`, OkSchema); }
}
