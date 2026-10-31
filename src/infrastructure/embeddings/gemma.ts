import { z } from 'zod';
import { AppError, type EmbeddingChunk, type Embeddings } from '../../domain/ports.js';
import { EMBEDDING_REQUEST_TOKENS, EMBEDDING_MAX_CHUNKS, EMBEDDING_MAX_DOCUMENT_CHARACTERS, EMBEDDING_OVERLAP_CHARACTERS } from './index-version.js';

export interface GemmaConfig { endpoint: string; model: string; dimensions: number; apiKey?: string; timeoutMs?: number; indexingTimeoutMs?: number; maxBatch?: number; }
const ResponseSchema = z.object({ model: z.string().optional(), data: z.array(z.object({ index: z.number().int().nonnegative(), embedding: z.array(z.number().finite()) })) });
const TokenResponseSchema = z.object({ tokens: z.array(z.number().int().nonnegative()).min(1) });
const prompt = (text: string, purpose: 'query' | 'document') => purpose === 'query' ? `task: search result | query: ${text}` : `title: none | text: ${text}`;

/** Explicit Gemma origin serves both tokenization and embeddings for the configured model. */
export class GemmaEmbeddings implements Embeddings {
  readonly model: string;
  private readonly tokenizerEndpoint: string;
  constructor(private readonly config: GemmaConfig) {
    if (!config.endpoint || !config.model || !Number.isSafeInteger(config.dimensions) || config.dimensions < 1 || config.dimensions > 4096) throw new AppError('embeddings_unconfigured', 'Gemma endpoint, pinned model and dimensions must be configured', 503);
    const url = new URL(config.endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new AppError('invalid_config', 'Invalid Gemma endpoint');
    this.model = config.model;
    this.tokenizerEndpoint = new URL('/tokenize', url).href;
  }
  private async post(endpoint: string, body: unknown, indexingSignal?: AbortSignal): Promise<unknown> {
    const requestSignal = AbortSignal.timeout(this.config.timeoutMs ?? 30000);
    const signal = indexingSignal ? AbortSignal.any([indexingSignal,requestSignal]) : requestSignal;
    if (signal.aborted) throw new AppError('embeddings_unavailable', 'Gemma document indexing deadline exceeded', 503);
    let response: Response;
    try { response = await fetch(endpoint, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}) }, body: JSON.stringify(body), signal }); }
    catch { throw new AppError('embeddings_unavailable', indexingSignal?.aborted ? 'Gemma document indexing deadline exceeded' : 'Gemma request failed', 503); }
    if (!response.ok) { await response.body?.cancel(); throw new AppError('embeddings_unavailable', `Gemma returned HTTP ${response.status}`, 503); }
    try { return await response.json(); } catch {
      if (indexingSignal?.aborted) throw new AppError('embeddings_unavailable', 'Gemma document indexing deadline exceeded', 503);
      if (signal.aborted) throw new AppError('embeddings_unavailable', 'Gemma request failed', 503);
      throw new AppError('embeddings_invalid', 'Invalid Gemma response', 502);
    }
  }
  private async tokenCount(input: string, indexingSignal?: AbortSignal): Promise<number> {
    const parsed = TokenResponseSchema.safeParse(await this.post(this.tokenizerEndpoint, { content: input, add_special: true }, indexingSignal));
    if (!parsed.success) throw new AppError('embeddings_invalid', 'Gemma returned invalid tokenizer response', 502);
    return parsed.data.tokens.length;
  }
  async embed(texts: string[], purpose: 'query' | 'document'): Promise<number[][]> {
    if (texts.length === 0) return [];
    if (texts.length > (this.config.maxBatch ?? 32) || texts.some(text => !text || text.length > 100000)) throw new AppError('invalid_embedding_input', 'Embedding batch exceeds configured bounds');
    const input = texts.map(text => prompt(text, purpose));
    for (const text of input) {
      if (await this.tokenCount(text) > EMBEDDING_REQUEST_TOKENS) throw new AppError('embedding_context_exceeded', 'Gemma input exceeds its 512-token request budget within the 2048-token context; documents require chunk indexing');
    }
    return this.infer(input);
  }
  async fitQuery(text: string): Promise<string> {
    const chars = Array.from(text);
    const fits = async (end: number) => await this.tokenCount(prompt(chars.slice(0, end).join(''), 'query')) <= EMBEDDING_REQUEST_TOKENS;
    if (await fits(chars.length)) return text;
    let low = 0, high = chars.length - 1;
    while (low < high) { const end = low + Math.ceil((high - low) / 2); if (await fits(end)) low = end; else high = end - 1; }
    if (low === 0) throw new AppError('embedding_context_exceeded', 'Gemma context cannot fit a query character with its prompt');
    return chars.slice(0, low).join('');
  }
  async embedChunks(text: string, signal?:AbortSignal): Promise<EmbeddingChunk[]> {
    if (!text || text.length > EMBEDDING_MAX_DOCUMENT_CHARACTERS * 2) throw new AppError('invalid_embedding_input', 'Document exceeds configured chunk indexing bounds');
    const chars = Array.from(text);
    if (chars.length > EMBEDDING_MAX_DOCUMENT_CHARACTERS) throw new AppError('invalid_embedding_input', 'Document exceeds configured chunk indexing bounds');
    const chunks: EmbeddingChunk[] = [];
    const deadline=AbortSignal.timeout(this.config.indexingTimeoutMs ?? 120000);
    const indexingSignal = signal?AbortSignal.any([signal,deadline]):deadline;
    let start = 0;
    while (start < chars.length) {
      if (indexingSignal.aborted) throw new AppError('embeddings_unavailable', 'Gemma document indexing deadline exceeded', 503);
      if (chunks.length >= EMBEDDING_MAX_CHUNKS) throw new AppError('invalid_embedding_input', 'Document exceeds configured chunk count');
      // Bound each tokenizer request as well as the model input. Every accepted candidate is counted by the actual tokenizer.
      let low = start;
      let high = Math.min(chars.length, start + EMBEDDING_REQUEST_TOKENS * 4);
      let accepted = '';
      while (low < high) {
        const end = low + Math.ceil((high - low) / 2);
        const candidate = prompt(chars.slice(start, end).join(''), 'document');
        if (await this.tokenCount(candidate, indexingSignal) <= EMBEDDING_REQUEST_TOKENS) { low = end; accepted = candidate; }
        else high = end - 1;
      }
      if (low === start) throw new AppError('embedding_context_exceeded', 'Gemma context cannot fit a document character with its prompt');
      // Binary search retains the exact measured accepted input; no estimated token budget or implicit truncation.
      const [vector] = await this.infer([accepted], indexingSignal);
      chunks.push({ ordinal: chunks.length, start, end: low, vector: vector! });
      if (low === chars.length) break;
      const overlap = Math.min(EMBEDDING_OVERLAP_CHARACTERS, Math.floor((low - start) / 4));
      start = low - overlap;
    }
    return chunks;
  }
  private async infer(input: string[], indexingSignal?: AbortSignal): Promise<number[][]> {
    const parsed = ResponseSchema.safeParse(await this.post(this.config.endpoint, { model: this.model, input, dimensions: this.config.dimensions, encoding_format: 'float' }, indexingSignal));
    if (!parsed.success || parsed.data.data.length !== input.length || (parsed.data.model !== undefined && parsed.data.model !== this.model)) throw new AppError('embeddings_invalid', 'Gemma returned invalid model or vector count', 502);
    const vectors: number[][] = new Array(input.length);
    for (const item of parsed.data.data) {
      if (item.index >= input.length || vectors[item.index]) throw new AppError('embeddings_invalid', 'Gemma returned invalid vector indices', 502);
      if (item.embedding.length !== this.config.dimensions) throw new AppError('embeddings_invalid', 'Gemma vector dimension does not match configured index', 502);
      const norm = Math.hypot(...item.embedding);
      if (!Number.isFinite(norm) || norm < 1e-12) throw new AppError('embeddings_invalid', 'Gemma vector has invalid norm', 502);
      vectors[item.index] = item.embedding.map(value => value / norm);
    }
    return vectors;
  }
}
