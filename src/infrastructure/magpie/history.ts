import { z } from 'zod';
import { HISTORY_SESSION_LIMIT, HistorySessionSchema, type HistoryInventory, type HistorySession } from '../../contracts/history.js';
import { MagpieContextReadInputSchema, MagpieContextReadSchema, MagpieContextSearchSchema, type MagpieContextRead, type MagpieContextReadInput, type MagpieContextSearch } from '../../contracts/magpie-context.js';
import { AppError, type HistoryReader, type MagpieContextReader } from '../../domain/ports.js';

// Official Magpie sessionJSON/managedJSON fields. Gateway is omitted on native
// sessions; path, resume, usage, via, trash, and any unknown content stay private.
const ListedSessionSchema = z.object({
  agent: HistorySessionSchema.shape.agent, id: HistorySessionSchema.shape.id,
  gateway: z.boolean().optional(), path: z.string().optional(),
  title: z.string().optional(), cwd: z.string().optional(), last: z.iso.datetime({ offset: true }).optional(),
});
const ListedInventorySchema = z.object({ sessions: z.array(ListedSessionSchema) });
const ManagedInventorySchema = z.object({
  agent: HistorySessionSchema.shape.agent, recording: z.boolean(),
  sessions: z.array(ListedSessionSchema.extend({ size: HistorySessionSchema.shape.retainedTextBytes })),
});
const SearchResponseSchema = z.object({
  hits: z.array(z.object({ id: HistorySessionSchema.shape.id, role: z.enum(['user', 'assistant', 'tool', 'system']), kind: z.string().min(1).max(80), before: z.string().optional(), match: z.string(), after: z.string().optional() })).max(500),
  searched: z.number().int().nonnegative(), total: z.number().int().nonnegative(), cut: z.boolean().optional(), unread: z.boolean().optional(),
});
const TranscriptResponseSchema = z.object({
  source: z.string().optional(), cut: z.boolean().default(false), captured: z.number().int().nonnegative().optional(),
  parts: z.array(z.object({ role: z.enum(['user', 'assistant', 'tool', 'system']), text: z.string(), kind: z.string().optional(), name: z.string().optional(), cut: z.number().optional() })).max(10000),
});
const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 15000;
function inTrash(session: z.infer<typeof ListedSessionSchema>): boolean {
  return [session.path, session.cwd].some(value => value?.split(/[\\/]/).some(part => part.toLowerCase() === '.trash'));
}

export interface MagpieHistoryConfig { adminUrl: string; adminKey: string; cookieName?: string; contextOwnerId?: string; }
/** Read-only central metadata inventory; never requests transcript bodies. */
export class MagpieHistoryReader implements HistoryReader, MagpieContextReader {
  readonly #origin: string;
  readonly #cookie: string;
  readonly #contextOwnerId?: string;
  constructor(config: MagpieHistoryConfig) {
    this.#contextOwnerId = config.contextOwnerId;
    if (!config.adminUrl || !config.adminKey) throw new AppError('history_unconfigured', 'Magpie history configuration is required', 503);
    let base: URL;
    try { base = new URL(config.adminUrl); }
    catch { throw new AppError('invalid_config', 'Invalid Magpie admin URL'); }
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new AppError('invalid_config', 'Invalid Magpie admin URL');
    const cookieName = config.cookieName ?? `magpie_web_${base.port || (base.protocol === 'https:' ? '443' : '80')}`;
    const port = Number(cookieName.slice('magpie_web_'.length));
    if (!/^[A-Za-z0-9._~-]+$/.test(config.adminKey) || !/^magpie_web_[0-9]{1,5}$/.test(cookieName) || port < 1 || port > 65535) {
      throw new AppError('invalid_config', 'Invalid Magpie native cookie configuration');
    }
    this.#origin = base.origin;
    this.#cookie = `${cookieName}=${config.adminKey}`;
  }
  async search(ownerId: string, query: string): Promise<MagpieContextSearch> {
    if (!this.#contextOwnerId || ownerId !== this.#contextOwnerId) throw new AppError('FORBIDDEN', 'Magpie context is not authorized for this owner', 403);
    if (!query.trim()) throw new AppError('invalid_input', 'A search query is required');
    const inventory = await this.list();
    const agents = [...new Set(inventory.sessions.filter(session => session.source !== 'unknown').map(session => session.agent))];
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const results = await Promise.all(agents.map(async agent => {
      const url = new URL('/api/sessions/search', this.#origin);
      url.searchParams.set('agent', agent); url.searchParams.set('q', query.trim().slice(0, 4000));
      const parsed = SearchResponseSchema.safeParse(await this.#read(url, signal));
      if (!parsed.success) throw new AppError('history_invalid', 'Invalid Magpie context search response', 502);
      return { agent, ...parsed.data };
    }));
    const current = new Map(inventory.sessions.filter(session => session.source !== 'unknown').map(session => [`${session.agent}:${session.id}`, session]));
    const hits = results.flatMap(result => result.hits.flatMap(hit => {
      const session = current.get(`${result.agent}:${hit.id}`);
      return session ? [{ agent: result.agent, sessionId: hit.id, source: session.source, role: hit.role, kind: hit.kind, excerpt: [hit.before, hit.match, hit.after].filter(Boolean).join('').slice(0, 2400) }] : [];
    })).slice(0, 100);
    const searched = results.reduce((sum, result) => sum + result.searched, 0);
    const total = results.reduce((sum, result) => sum + result.total, 0);
    const cut = results.some(result => result.cut);
    const unread = results.some(result => result.unread);
    return MagpieContextSearchSchema.parse({ hits, searched, total, cut, unread,
      notice: unread ? 'Magpie could not read every native session file; only recorded gateway context was searched.' : cut ? 'Magpie searched only the latest retained session transcripts; older context may be missing.' : 'Magpie session search is lexical and only finds retained transcript text.' });
  }
  async read(ownerId: string, input: MagpieContextReadInput): Promise<MagpieContextRead> {
    if (!this.#contextOwnerId || ownerId !== this.#contextOwnerId) throw new AppError('FORBIDDEN', 'Magpie context is not authorized for this owner', 403);
    const request = MagpieContextReadInputSchema.parse(input);
    const inventory = await this.list();
    const session = inventory.sessions.find(session => session.agent === request.agent && session.id === request.sessionId);
    if (!session || session.source === 'unknown') throw new AppError('history_not_found', 'Magpie session is not in the current session inventory', 404);
    const url = new URL('/api/sessions/transcript', this.#origin);
    url.searchParams.set('agent', request.agent); url.searchParams.set('id', request.sessionId);
    const parsed = TranscriptResponseSchema.safeParse(await this.#read(url, AbortSignal.timeout(TIMEOUT_MS)));
    if (!parsed.success || parsed.data.source !== 'gateway') throw new AppError('history_invalid', 'Invalid Magpie retained session transcript', 502);
    const needle = request.query?.toLocaleLowerCase();
    const parts = parsed.data.parts.flatMap(part => {
      if (!part.text) return [];
      if (!needle) return [part];
      const at = part.text.toLocaleLowerCase().indexOf(needle);
      if (at < 0) return [];
      const start = Math.max(0, at - 1200), end = Math.min(part.text.length, at + needle.length + 3600);
      return [{ ...part, text: part.text.slice(start, end), cut: (part.cut ?? 0) + start || undefined }];
    });
    return MagpieContextReadSchema.parse({ agent: request.agent, sessionId: request.sessionId, parts,
      cut: parsed.data.cut || parts.some(part => (part.cut ?? 0) > 0),
      notice: parsed.data.cut ? 'Magpie reports this retained session transcript is cut; earlier context may be missing.' : 'Original agent and session identity preserved. Only retained Magpie transcript text is available.' });
  }
  async list(): Promise<HistoryInventory> {
    // One budget covers the list, metadata requests and streamed response reads.
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const url = new URL('/api/sessions', this.#origin);
    url.searchParams.set('limit', String(HISTORY_SESSION_LIMIT));
    const parsed = ListedInventorySchema.safeParse(await this.#read(url, signal));
    if (!parsed.success) throw new AppError('history_invalid', 'Invalid Magpie history session metadata', 502);
    const listed = parsed.data.sessions;
    const kept = listed.slice(0, HISTORY_SESSION_LIMIT).filter(session => !inTrash(session));
    const sessions: HistorySession[] = kept.map(session => ({
      agent: session.agent, id: session.id, key: `${session.agent}:${session.id}`,
      source: session.gateway === true ? 'gateway' : session.path ? 'native' : 'unknown',
      ...(session.title === undefined ? {} : { title: session.title }),
      ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
      // Go's zero time is a missing activity time, not a year-one update.
      ...(session.last === undefined || session.last.startsWith('0001-01-01T') ? {} : { updatedAt: session.last }),
    }));
    const gatewayAgents = new Set(sessions.filter(session => session.source === 'gateway').map(session => session.agent));
    for (const agent of gatewayAgents) {
      const manageUrl = new URL('/api/sessions/manage', this.#origin);
      manageUrl.searchParams.set('agent', agent);
      const managed = ManagedInventorySchema.safeParse(await this.#read(manageUrl, signal));
      if (!managed.success || managed.data.agent !== agent) throw new AppError('history_invalid', 'Invalid Magpie history retention metadata', 502);
      const sizes = new Map(managed.data.sessions.filter(session => session.agent === agent && session.gateway === true && !inTrash(session)).map(session => [session.id, session.size]));
      for (const session of sessions) {
        if (session.agent !== agent || session.source !== 'gateway') continue;
        session.recording = managed.data.recording;
        const size = sizes.get(session.id);
        if (size !== undefined) session.retainedTextBytes = size;
      }
    }
    return { sessions, limit: HISTORY_SESSION_LIMIT, possiblyTruncated: listed.length >= HISTORY_SESSION_LIMIT };
  }
  async #read(url: URL, signal: AbortSignal): Promise<unknown> {
    let response: Response;
    try { response = await fetch(url, { headers: { Cookie: this.#cookie, Accept: 'application/json' }, redirect: 'manual', signal }); }
    catch { throw new AppError('history_unavailable', 'Magpie history request failed', 503); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new AppError('history_unavailable', `Magpie history returned HTTP ${response.status}`, 503);
    }
    if (!response.body) throw new AppError('history_invalid', 'Invalid Magpie history response', 502);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = []; let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) { await reader.cancel(); throw new AppError('history_invalid', 'Magpie history exceeds the metadata read limit', 502); }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('history_unavailable', 'Magpie history response read failed', 503);
    } finally { reader.releaseLock(); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new AppError('history_invalid', 'Invalid Magpie history JSON', 502); }
  }
}
