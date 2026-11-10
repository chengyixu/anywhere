import type { ContextEvent } from '@earendil-works/pi-coding-agent';
import { ContextItemSchema, SearchResultSchema, type ContextItem, type SearchResult, type MagpieContextSearch, type MagpieContextRead } from '../../contracts/index.js';

export const MEMORY_READ_LIMIT = 4000;
/** Session custom-message type of the prepared core memory packet sent with each run. */
export const MEMORY_PACKET_TYPE = 'anywhere-core-memory';
const SNIPPET_LIMIT = 1200;
const RESULT_ITEMS = 8;
const presentationNotice = 'Bounded model context; originals remain retained. Use context_read with an evidence ID and offset/limit for details. Offsets count UTF-16 code units; cut also includes any upstream truncation.';
const provenanceKeys = ['source', 'timestampKind', 'timestampSource', 'observedAt', 'occurrenceTime', 'completeness', 'retention', 'identityKind', 'eventIdentity', 'upstreamRetention', 'retainedEvidence', 'ordinal', 'ordinalKind', 'repeatedPartIdentity'];

type MemoryResult =
  | { kind: 'search'; query: string; result: SearchResult; native?: MagpieContextSearch }
  | { kind: 'magpie_read'; result: MagpieContextRead }
  | { kind: 'read'; id: string; offset?: number; limit?: number; result: ContextItem[] }
  | { kind: 'recent'; result: ContextItem[] }

function reference(item: ContextItem) {
  const { text: _text, metadata, ...identity } = item;
  const provenance: Record<string, string | number | boolean | null> = {};
  for (const key of provenanceKeys) {
    const value = metadata[key];
    if (typeof value === 'string') provenance[key] = value.slice(0, 256);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) provenance[key] = value;
  }
  return { ...identity, metadata: provenance };
}

function window(item: ContextItem, start: number, limit: number) {
  let offset = Math.min(Math.max(0, Math.floor(start)), item.text.length);
  if (offset > 0 && /[\uDC00-\uDFFF]/.test(item.text[offset] ?? '') && /[\uD800-\uDBFF]/.test(item.text[offset - 1] ?? '')) offset--;
  let end = Math.min(item.text.length, offset + Math.max(1, Math.min(Math.floor(limit), MEMORY_READ_LIMIT)));
  if (end < item.text.length && /[\uD800-\uDBFF]/.test(item.text[end - 1] ?? '')) end--;
  if (end === offset && end < item.text.length) end = Math.min(item.text.length, offset + 2);
  return { ...reference(item), text: item.text.slice(offset, end), cut: item.cut || offset > 0 || end < item.text.length,
    offset, nextOffset: end < item.text.length ? end : null, totalChars: item.text.length, sourceCut: item.cut };
}

function snippet(item: ContextItem, query = '') {
  const text = item.text.toLowerCase();
  const terms = [query.trim(), ...query.trim().split(/\s+/u)].filter(Boolean).map(term => term.toLowerCase());
  const match = terms.map(term => text.indexOf(term)).find(index => index >= 0) ?? 0;
  return window(item, Math.max(0, match - Math.floor(SNIPPET_LIMIT / 4)), SNIPPET_LIMIT);
}

function format(result: MemoryResult) {
  if (result.kind === 'search') return { ...result.result, hits: result.result.hits.slice(0, RESULT_ITEMS).map(hit => ({ ...hit, item: snippet(hit.item, result.query) })), omittedHits: Math.max(0, result.result.hits.length - RESULT_ITEMS), ...(result.native ? { native: { ...result.native, hits: result.native.hits.slice(0, RESULT_ITEMS).map(hit => ({ ...hit, excerpt: hit.excerpt.slice(0, SNIPPET_LIMIT) })), omittedHits: Math.max(0, result.native.hits.length - RESULT_ITEMS) } } : {}), presentationNotice };
  if (result.kind === 'magpie_read') return { ...result.result, parts: result.result.parts.slice(0, RESULT_ITEMS).map(part => ({ ...part, text: part.text.slice(0, SNIPPET_LIMIT), cut: part.cut ?? (part.text.length > SNIPPET_LIMIT ? SNIPPET_LIMIT : undefined) })), omittedParts: Math.max(0, result.result.parts.length - RESULT_ITEMS), presentationNotice };
  if (result.kind === 'recent') return { items: result.result.slice(0, RESULT_ITEMS).map(item => snippet(item)), omittedItems: Math.max(0, result.result.length - RESULT_ITEMS),
    notice: 'Recent retained evidence is in retention order, not proof of original event time. Only centrally imported history is available.', presentationNotice };
  const item = result.result.find(item => item.id === result.id);
  return { item: item ? window(item, result.offset ?? 0, result.limit ?? MEMORY_READ_LIMIT) : null,
    neighbors: result.result.filter(item => item.id !== result.id).slice(0, RESULT_ITEMS).map(reference), presentationNotice };
}

/** Keep full evidence in SDK audit details; only the bounded content counts toward model context/compaction. */
export function memoryToolResult(result: MemoryResult) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(format(result)) }], details: { anywhereMemory: true, raw: result } };
}

function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** Copy model/compaction context without editing the persistent session; false omits all prepared snapshots. */
export function projectMemoryContext(messages: ContextEvent['messages'], hasPreparedMemory: boolean): ContextEvent['messages'] {
  const latestPrepared = hasPreparedMemory ? messages.findLastIndex(message => message.role === 'custom' && message.customType === MEMORY_PACKET_TYPE) : -1;
  const calls = new Map(messages.filter(message => message.role === 'assistant').flatMap(message => message.content.flatMap(part => part.type === 'toolCall' ? [[part.id, part.arguments] as const] : [])));
  const seen = new Set<string>();
  const projected: ContextEvent['messages'] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === 'custom' && message.customType === MEMORY_PACKET_TYPE && index !== latestPrepared) continue;
    if (message.role !== 'toolResult' || message.isError || !['context_search', 'context_read', 'context_recent'].includes(message.toolName)) { projected.push(message); continue; }
    const text = message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    let value = parse(text);
    const args = calls.get(message.toolCallId);
    const ownResult = typeof message.details === 'object' && message.details !== null && 'anywhereMemory' in message.details && message.details.anywhereMemory === true;
    if (!ownResult) {
      // Resume older JSONL sessions that stored full memory in message content.
      if (message.toolName === 'context_search') {
        const result = SearchResultSchema.safeParse(Array.isArray(value) ? { hits: value, semantic: 'not_requested', notice: 'Legacy search did not retain semantic availability; run context_search again for current status.' } : value);
        value = result.success ? format({ kind: 'search', result: result.data, query: typeof args?.query === 'string' ? args.query : '' }) : undefined;
      } else {
        const result = ContextItemSchema.array().safeParse(value);
        value = result.success ? message.toolName === 'context_recent' ? format({ kind: 'recent', result: result.data }) : format({ kind: 'read', result: result.data, id: typeof args?.id === 'string' ? args.id : '', offset: typeof args?.offset === 'number' ? args.offset : undefined, limit: typeof args?.limit === 'number' ? args.limit : undefined }) : undefined;
      }
    }
    if (!value || typeof value !== 'object') value = { notice: 'Saved memory payload cannot be projected. Retrieve the evidence again with context_search or context_read; original session data is retained.' };
    const key = `${message.toolName}:${JSON.stringify(value)}`;
    if (seen.has(key)) {
      const data = value as { hits?: Array<{ item: { id: string } }>; items?: Array<{ id: string }>; item?: { id: string } };
      value = { repeated: true, evidenceIds: data.hits?.map(hit => hit.item.id) ?? data.items?.map(item => item.id) ?? (data.item ? [data.item.id] : []), notice: 'Repeated evidence omitted from model context. Use context_read for original details.' };
    }
    seen.add(key);
    projected.push({ ...message, content: [{ type: 'text', text: JSON.stringify(value) }], details: undefined });
  }
  return projected.reverse();
}
