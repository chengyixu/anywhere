import { z } from 'zod';
import { AppError, type Embeddings } from '../../domain/ports.js';

export interface GemmaConfig { endpoint: string; model: string; dimensions: number; apiKey?: string; timeoutMs?: number; maxBatch?: number; }
const ResponseSchema = z.object({ model: z.string().optional(), data: z.array(z.object({ index: z.number().int().nonnegative(), embedding: z.array(z.number().finite()) })) });

/** Explicit OpenAI-compatible embeddings endpoint serving the pinned EmbeddingGemma model. */
export class GemmaEmbeddings implements Embeddings {
  readonly model: string;
  constructor(private readonly config: GemmaConfig) {
    if (!config.endpoint || !config.model || !Number.isSafeInteger(config.dimensions) || config.dimensions < 1 || config.dimensions > 4096) throw new AppError('embeddings_unconfigured', 'Gemma endpoint, pinned model and dimensions must be configured', 503);
    const url = new URL(config.endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new AppError('invalid_config', 'Invalid Gemma endpoint');
    this.model = config.model;
  }
  async embed(texts: string[], purpose: 'query' | 'document'): Promise<number[][]> {
    if (texts.length === 0) return [];
    if (texts.length > (this.config.maxBatch ?? 32) || texts.some(text => !text || text.length > 100000)) throw new AppError('invalid_embedding_input', 'Embedding batch exceeds configured bounds');
    const input = texts.map(text => purpose === 'query' ? `task: search result | query: ${text}` : `title: none | text: ${text}`);
    let response: Response;
    try { response = await fetch(this.config.endpoint, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}) }, body: JSON.stringify({ model: this.model, input, dimensions: this.config.dimensions, encoding_format: 'float' }), signal: AbortSignal.timeout(this.config.timeoutMs ?? 30000) }); }
    catch { throw new AppError('embeddings_unavailable', 'Gemma embedding request failed', 503); }
    if (!response.ok) { await response.body?.cancel(); throw new AppError('embeddings_unavailable', `Gemma returned HTTP ${response.status}`, 503); }
    let raw: unknown;
    try { raw = await response.json(); } catch { throw new AppError('embeddings_invalid', 'Invalid Gemma embedding response', 502); }
    const parsed = ResponseSchema.safeParse(raw);
    if (!parsed.success || parsed.data.data.length !== texts.length || (parsed.data.model !== undefined && parsed.data.model !== this.model)) throw new AppError('embeddings_invalid', 'Gemma returned invalid model or vector count', 502);
    const vectors: number[][] = new Array(texts.length);
    for (const item of parsed.data.data) {
      if (item.index >= texts.length || vectors[item.index]) throw new AppError('embeddings_invalid', 'Gemma returned invalid vector indices', 502);
      if (item.embedding.length !== this.config.dimensions) throw new AppError('embeddings_invalid', 'Gemma vector dimension does not match configured index', 502);
      const norm = Math.hypot(...item.embedding);
      if (!Number.isFinite(norm) || norm < 1e-12) throw new AppError('embeddings_invalid', 'Gemma vector has invalid norm', 502);
      vectors[item.index] = item.embedding.map(value => value / norm);
    }
    return vectors;
  }
}
