import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ArchiveExchangeSchema, ArchivePartSchema, type ArchiveExchange, type SessionBinding } from '../../contracts/index.js';
import { AppError, type ArchiveReader } from '../../domain/ports.js';

// Supported Magpie v0.1.1162 /api/sessions/transcript DTO. This is a bounded
// flattened snapshot, not a turn archive or an exact native message identity.
const TranscriptSchema = z.object({
  parts: z.array(ArchivePartSchema).max(10000), cut: z.boolean().default(false),
  source: z.string().optional(), captured: z.number().int().nonnegative().optional(),
});
export interface MagpieArchiveConfig { adminUrl: string; adminKey: string; cookieName?: string; timeoutMs?: number; maxBytes?: number; }

export class MagpieArchiveReader implements ArchiveReader {
  private readonly url: URL;
  constructor(private readonly config: MagpieArchiveConfig) {
    if (!config.adminUrl || !config.adminKey) throw new AppError('archive_unconfigured', 'Magpie archive configuration is required', 503);
    if(!/^[A-Za-z0-9._~-]+$/.test(config.adminKey)||config.cookieName&&!/^[A-Za-z0-9_-]{1,100}$/.test(config.cookieName))throw new AppError('invalid_config','Invalid Magpie native cookie configuration');
    this.url = new URL('/api/sessions/transcript', config.adminUrl);
    if (!['http:', 'https:'].includes(this.url.protocol) || this.url.username || this.url.password) throw new AppError('invalid_config', 'Invalid Magpie admin URL');
  }
  async read(binding: SessionBinding): Promise<ArchiveExchange[]> {
    const url = new URL(this.url);
    url.searchParams.set('agent', binding.agent); url.searchParams.set('id', binding.gatewaySessionId);
    let response: Response;
    try {
      response = await fetch(url, { headers: { Cookie: `${this.config.cookieName ?? `magpie_web_${this.url.port || (this.url.protocol === 'https:' ? '443' : '80')}`}=${this.config.adminKey}`, Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(this.config.timeoutMs ?? 15000) });
    } catch { throw new AppError('archive_unavailable', 'Magpie archive request failed', 503); }
    if (!response.ok) { await response.body?.cancel(); throw new AppError('archive_unavailable', `Magpie archive returned HTTP ${response.status}`, 503); }
    const maxBytes = this.config.maxBytes ?? 8 * 1024 * 1024;
    const chunks: Uint8Array[] = []; let bytes = 0;
    if (!response.body) throw new AppError('archive_invalid', 'Invalid Magpie transcript response', 502);
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        bytes += chunk.byteLength;
        if (bytes > maxBytes) { await reader.cancel(); throw new AppError('archive_invalid', 'Magpie transcript exceeds configured read limit', 502); }
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('archive_unavailable', 'Magpie transcript read failed', 503);
    } finally { reader.releaseLock(); }
    let raw: unknown;
    try { raw = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new AppError('archive_invalid', 'Invalid Magpie transcript JSON', 502); }
    return normalizeMagpieTranscript(raw,binding);
  }
}

export function normalizeMagpieTranscript(raw:unknown,binding:SessionBinding,metadata:Record<string,unknown>={}):ArchiveExchange[]{
    const parsed = TranscriptSchema.safeParse(raw);
    if (!parsed.success) throw new AppError('archive_invalid', 'Invalid Magpie transcript DTO', 502);
    const transcript = parsed.data;
    // Native files are not the central evidence path, even if IDs happen to collide.
    if (transcript.source !== 'gateway') throw new AppError('archive_source_unavailable', 'Session has no supported gateway transcript evidence', 503);
    const observedAt = new Date().toISOString();
    const scope = [binding.ownerId, binding.sourceId, binding.agent, binding.gatewaySessionId];
    const occurrences = new Map<string,number>();
    // v2 creates one new identity set on first read; existing prefix-derived records remain retained.
    // Count identical parts only: unrelated prefix edits or rolling must not rename retained evidence.
    return transcript.parts.map(part => {
      const content = createHash('sha256').update(JSON.stringify([...scope, part])).digest('hex');
      const ordinal = occurrences.get(content) ?? 0;
      occurrences.set(content,ordinal+1);
      // This is a snapshot occurrence slot, not an original event ID. Rolling identical parts can
      // shift/reuse slots. Array order retains snapshot order without unstable position metadata.
      return ArchiveExchangeSchema.parse({
        archiveId: `magpie-snapshot-v2:${content}:${ordinal}`, agent: binding.agent, sessionId: binding.gatewaySessionId,
        occurredAt: observedAt, input: part.role === 'assistant' ? [] : [part], output: part.role === 'assistant' ? [part] : [],
        cut: transcript.cut || (part.cut ?? 0) > 0,
        metadata: { source: transcript.source, captured: transcript.captured ?? null, completeness: 'bounded_snapshot',
          timestampKind: 'observed', timestampSource: 'reader_observation', observedAt, occurrenceTime: 'unknown', retention: 'bounded', ordinal, identityKind: 'derived_snapshot_part_content',
          ordinalKind: 'identical_part_occurrence_in_snapshot', eventIdentity: 'unknown', repeatedPartIdentity: 'ambiguous_across_snapshots',
          retainedEvidence: true, upstreamRetention: 'rolling', nativeSessionId: binding.nativeSessionId,...metadata },
      });
    });
}
