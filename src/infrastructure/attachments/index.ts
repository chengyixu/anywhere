import { randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import type { Pool } from 'pg';
import { AttachmentInputSchema, AttachmentSchema, type Attachment, type AttachmentInput, type Principal } from '../../contracts/index.js';
import { AppError, type Store } from '../../domain/ports.js';
import { schemaName } from '../postgres/migrations.js';
import { mediaMethod, truncateExtractionText, type ExtractionResult, type Extractor } from './extractor.js';
export { LocalMediaExtractor } from './extractor.js';
export type { Extractor, ExtractionInfo, ExtractionInput, ExtractionResult, LocalMediaExtractorOptions } from './extractor.js';

export interface AttachmentStoreOptions {
  pool: Pool; store: Pick<Store, 'getResource'>; schema?: string; root: string; maxBytes?: number;
  extractor?: Extractor; extractionTimeoutMs?: number;
}

export class AttachmentStore {
  readonly #schema: string;
  #ready: Promise<void> | undefined;
  constructor(private readonly options: AttachmentStoreOptions) {
    if (!isAbsolute(options.root)) throw new AppError('INVALID_CONFIG', 'Private attachment root must be absolute');
    const timeout = options.extractionTimeoutMs ?? 45000;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 45000) throw new AppError('INVALID_CONFIG', 'Attachment extraction deadline must be between 1 and 45000 milliseconds');
    this.#schema = schemaName(options.schema);
  }
  private ready() {
    return this.#ready ??= this.options.pool.query(`SELECT 1 FROM ${this.#schema}.attachments LIMIT 0`).then(() => {});
  }
  private async scope(p: Principal, projectId: string, threadId: string) {
    const project = await this.options.store.getResource(p, projectId);
    const thread = await this.options.store.getResource(p, threadId);
    if (project.kind !== 'project' || thread.kind !== 'thread' || thread.parentId !== project.id) throw new AppError('INVALID_THREAD', 'Attachment thread does not belong to the project');
    if (!project.enabled || !thread.enabled) throw new AppError('RESOURCE_DISABLED', 'Project or thread is disabled', 403);
  }
  private async extract(input: AttachmentInput, bytes: Buffer, signal?: AbortSignal): Promise<ExtractionResult> {
    const method = mediaMethod(input.mimeType)!;
    const unavailable = (notice: string): ExtractionResult => ({ extractionInfo: { method, truncated: false, notice } });
    if (!this.options.extractor) return unavailable('Local text extraction for this media type is not configured. Original file retained.');
    if (signal?.aborted) return unavailable('Text extraction cancelled. Original file retained.');
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel = () => {};
    const interrupted = new Promise<ExtractionResult>(resolve => {
      cancel = () => {
        controller.abort('cancelled');
        resolve(unavailable('Text extraction cancelled. Original file retained.'));
      };
      signal?.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort('deadline');
        resolve(unavailable('Text extraction exceeded the job deadline. Original file retained.'));
      }, this.options.extractionTimeoutMs ?? 45000);
      if (signal?.aborted) cancel();
    });
    try {
      const result = await Promise.race([
        interrupted,
        Promise.resolve().then(() => this.options.extractor!.extract({ bytes: Buffer.from(bytes), mimeType: input.mimeType }, { signal: controller.signal })),
      ]);
      if (timedOut) return unavailable('Text extraction exceeded the job deadline. Original file retained.');
      if (signal?.aborted) return unavailable('Text extraction cancelled. Original file retained.');
      const parsed = AttachmentSchema.shape.extractionInfo.safeParse(result.extractionInfo);
      if (!parsed.success || !parsed.data || parsed.data.method !== method) return unavailable('Local text extraction failed. Original file retained.');
      const extractionInfo = { ...parsed.data, ...(parsed.data.notice ? { notice: truncateExtractionText(parsed.data.notice, 2000) } : {}) };
      if (result.text === undefined) return { extractionInfo: { ...extractionInfo, notice: extractionInfo.notice ?? 'No usable text was extracted. Original file retained.' } };
      if (typeof result.text !== 'string' || !result.text.trim() || result.text.includes('\0') || result.text.includes('�')) return { extractionInfo: { ...extractionInfo, notice: 'No usable text was extracted. Original file retained.' } };
      let text = result.text.trim();
      if (text.length > 100000) {
        text = truncateExtractionText(text, 100000);
        extractionInfo.truncated = true;
        extractionInfo.notice = `${extractionInfo.notice ? `${extractionInfo.notice} ` : ''}Extracted text was truncated at the conversation text limit.`;
      }
      return { text, extractionInfo };
    } catch {
      return unavailable(timedOut ? 'Text extraction exceeded the job deadline. Original file retained.' : signal?.aborted ? 'Text extraction cancelled. Original file retained.' : 'Local text extraction failed. Original file retained.');
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }
  async create(p: Principal, value: AttachmentInput, bytes: Buffer, options: { signal?: AbortSignal; authorize?: () => Promise<Principal> } = {}): Promise<Attachment> {
    const input = AttachmentInputSchema.parse(value);
    await this.scope(p, input.projectId, input.threadId);
    if (!bytes.length || bytes.length > (this.options.maxBytes ?? 10 * 1024 * 1024)) throw new AppError('ATTACHMENT_SIZE', 'Attachment must be nonempty and within the configured size limit', 413);
    if (input.mimeType === 'image/png' && !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new AppError('INVALID_ATTACHMENT', 'PNG signature does not match its media type');
    if (input.mimeType === 'image/jpeg' && !(bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)) throw new AppError('INVALID_ATTACHMENT', 'JPEG signature does not match its media type');
    if (input.mimeType === 'application/pdf' && !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new AppError('INVALID_ATTACHMENT', 'PDF signature does not match its media type');
    let result: ExtractionResult | undefined;
    if (['text/plain', 'text/markdown', 'application/json'].includes(input.mimeType)) {
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (text.includes('\0')) throw new Error();
        if (input.mimeType === 'application/json') JSON.parse(text);
      } catch { throw new AppError('INVALID_ATTACHMENT', 'Text attachment must be valid UTF-8 and match its declared format'); }
      if (text.length > 100000) throw new AppError('ATTACHMENT_TEXT_LIMIT', 'Text exceeds the conversation extraction limit', 413);
      result = { text, extractionInfo: { method: 'utf8', truncated: false } };
    }
    const id = randomUUID();
    const path = join(this.options.root, id);
    await mkdir(this.options.root, { recursive: true, mode: 0o700 });
    await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
    let metadataWriteAttempted = false;
    try {
      result ??= await this.extract(input, bytes, options.signal);
      await this.ready();
      // Reauthenticate the submitting credential after extraction, then scope
      // admission with its current subject/grants instead of the stale snapshot.
      const current = options.authorize ? await options.authorize() : p;
      if (current.ownerId !== p.ownerId) throw new AppError('FORBIDDEN', 'Attachment submitting owner changed during extraction', 403);
      await this.scope(current, input.projectId, input.threadId);
      const file = AttachmentSchema.parse({
        ...input, id, ownerId: current.ownerId, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), createdAt: new Date().toISOString(),
        ...result, extraction: result.text !== undefined ? 'text' : 'unsupported',
      });
      metadataWriteAttempted = true;
      await this.options.pool.query(`INSERT INTO ${this.#schema}.attachments(id,owner_id,project_id,thread_id,data)VALUES($1,$2,$3,$4,$5)`, [file.id, file.ownerId, file.projectId, file.threadId, file]);
      return file;
    } catch (error) {
      // A disconnected INSERT can have committed; retain its original rather
      // than deleting bytes when the database outcome is unknown.
      if (!metadataWriteAttempted) await rm(path, { force: true });
      throw error;
    }
  }
  async metadata(p: Principal, id: string): Promise<Attachment> {
    await this.ready();
    const row = (await this.options.pool.query<{ data: Attachment }>(`SELECT data FROM ${this.#schema}.attachments WHERE id=$1 AND owner_id=$2`, [id, p.ownerId])).rows[0];
    if (!row) throw new AppError('NOT_FOUND', 'Attachment not found', 404);
    await this.scope(p, row.data.projectId, row.data.threadId);
    return row.data;
  }
  async read(p: Principal, id: string) {
    const metadata = await this.metadata(p, id);
    const bytes = await readFile(join(this.options.root, metadata.id));
    if (createHash('sha256').update(bytes).digest('hex') !== metadata.sha256) throw new AppError('ATTACHMENT_INTEGRITY', 'Retained attachment failed integrity verification', 503);
    return { metadata, bytes };
  }
}
