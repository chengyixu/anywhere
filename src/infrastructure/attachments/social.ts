import type { Api } from 'grammy';
import type { Update } from 'grammy/types';
import type { Pool } from 'pg';
import { AttachmentIdsSchema, AttachmentInputSchema, type AttachmentInput } from '../../contracts/index.js';
import { AppError, type Store } from '../../domain/ports.js';
import type { ChannelDependencies, SocialMediaResult } from '../../channels/types.js';
import { fingerprint } from '../postgres/base.js';
import { schemaName } from '../postgres/migrations.js';
import type { AttachmentStore } from './index.js';

const MAX_BYTES = 10 * 1024 * 1024;
const OMITTED = '[Telegram media omitted: original file retrieval is unavailable; original file not retained.]';
const WECHAT_OMITTED = '[WeChat original media omitted: encrypted media retrieval is unavailable; original file not retained.]';
type Result = Exclude<SocialMediaResult, string>;
export interface TelegramFile {
  fileId: string; fileUniqueId: string; name: string; mimeType: AttachmentInput['mimeType'];
}
export interface SocialMediaOptions {
  pool: Pool; store: Pick<Store, 'resolveSocialScope'>; attachments: Pick<AttachmentStore, 'create' | 'metadata'>;
  schema?: string; fetch?: typeof fetch;
}

function boundedSize(size: unknown): boolean {
  return size === undefined || (typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= MAX_BYTES);
}
function filename(name: string | undefined, fallback: string): string {
  const safe = (name ?? fallback).replace(/[\/\\\x00-\x1f\x7f]/g, '_').slice(0, 240);
  return AttachmentInputSchema.shape.name.safeParse(safe).success ? safe : fallback;
}
function mediaType(value: string | undefined): AttachmentInput['mimeType'] | undefined {
  const aliases: Record<string, string> = { 'application/ogg': 'audio/ogg', 'audio/x-m4a': 'audio/mp4', 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav' };
  const type = value?.split(';')[0]?.trim().toLowerCase();
  const parsed = AttachmentInputSchema.shape.mimeType.safeParse(type ? aliases[type] ?? type : undefined);
  return parsed.success ? parsed.data : undefined;
}
/** Select one original per message; Telegram photo sizes are variants, not files. */
export function selectTelegramFile(update: Update): TelegramFile | undefined {
  const message = update.message;
  if (!message) return;
  const photo = message.photo?.filter(file => boundedSize(file.file_size) && Number.isSafeInteger(file.width) && Number.isSafeInteger(file.height) && file.width > 0 && file.height > 0)
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const file = photo ?? message.document ?? message.voice ?? message.audio;
  if (!file || typeof file.file_id !== 'string' || !file.file_id || typeof file.file_unique_id !== 'string' || !file.file_unique_id || !boundedSize(file.file_size)) return;
  const declaredType = 'mime_type' in file ? file.mime_type : undefined;
  const mimeType = photo ? 'image/jpeg' : mediaType(declaredType) ?? (!declaredType && file === message.voice ? 'audio/ogg' : undefined);
  if (!mimeType) return;
  const suffix: Record<AttachmentInput['mimeType'], string> = { 'text/plain': 'txt', 'text/markdown': 'md', 'application/json': 'json', 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/ogg': 'ogg' };
  return { fileId: file.file_id, fileUniqueId: file.file_unique_id, mimeType, name: filename('file_name' in file ? file.file_name : undefined, `telegram.${suffix[mimeType]}`) };
}

/** Telegram paths are relative opaque path segments. Never permit URLs, escapes,
 * dot segments, query strings, redirects or a custom file origin. */
export async function downloadTelegramFile(api: Api, file: TelegramFile, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<Buffer> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let complete = false;
  try {
    if (deadline.aborted) throw new Error('cancelled');
    const info = await api.getFile(file.fileId, deadline as never);
    const path = info.file_path;
    if (info.file_id !== file.fileId || info.file_unique_id !== file.fileUniqueId || !boundedSize(info.file_size)) throw new AppError('MEDIA_UNAVAILABLE', 'Telegram file exceeds the size limit or has changed');
    if (typeof path !== 'string' || !path || path.length > 1024 || !/^[A-Za-z0-9_./-]+$/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new AppError('MEDIA_UNAVAILABLE', 'Invalid Telegram file path');
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(api.token)) throw new AppError('MEDIA_UNAVAILABLE', 'Invalid Telegram download credential');
    const url = new URL(`https://api.telegram.org/file/bot${api.token}/${path}`);
    const response = await fetcher(url, { signal: deadline, redirect: 'error' });
    if (!response.ok || response.redirected || (response.url && response.url !== url.href)) {
      await response.body?.cancel(); throw new AppError('MEDIA_UNAVAILABLE', 'Telegram original file is unavailable');
    }
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || !boundedSize(Number(length)))) {
      await response.body?.cancel(); throw new AppError('MEDIA_UNAVAILABLE', 'Telegram file exceeds the size limit');
    }
    const header = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (header && header !== 'application/octet-stream' && mediaType(header) !== file.mimeType) {
      await response.body?.cancel(); throw new AppError('MEDIA_UNAVAILABLE', 'Telegram file media type does not match');
    }
    if (!response.body) throw new AppError('MEDIA_UNAVAILABLE', 'Telegram original file is empty');
    reader = response.body.getReader();
    const cancel = () => { void reader?.cancel().catch(() => {}); };
    deadline.addEventListener('abort', cancel, { once: true });
    try {
      const chunks: Buffer[] = []; let total = 0;
      while (true) {
        if (deadline.aborted) throw new Error('cancelled');
        const part = await reader.read();
        if (deadline.aborted) throw new Error('cancelled');
        if (part.done) break;
        total += part.value.byteLength;
        if (total > MAX_BYTES) throw new AppError('MEDIA_UNAVAILABLE', 'Telegram file exceeds the size limit');
        chunks.push(Buffer.from(part.value));
      }
      if (!total) throw new AppError('MEDIA_UNAVAILABLE', 'Telegram original file is empty');
      complete = true;
      return Buffer.concat(chunks, total);
    } finally { deadline.removeEventListener('abort', cancel); }
  } catch (error) {
    if (deadline.aborted) throw new AppError('MEDIA_UNAVAILABLE', 'Telegram media download cancelled');
    if (error instanceof AppError) throw error;
    // Fetch/grammY errors may embed the credential-bearing URL.
    throw new AppError('MEDIA_UNAVAILABLE', 'Telegram original file is unavailable');
  } finally {
    if (!complete) await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}

export function createSocialMedia(options: SocialMediaOptions): Required<NonNullable<ChannelDependencies['media']>> {
  const schema = schemaName(options.schema);
  return {
    async telegram(update, api, signal, context) {
      // This repeats transport authorization: the hook is safe as a direct caller.
      const scope = await options.store.resolveSocialScope(context.route);
      if (context.route.platform !== 'telegram' || String(update.update_id) !== context.eventId || String(update.message?.message_id) !== context.messageId) throw new AppError('SOCIAL_MEDIA_CONFLICT', 'Media event identity does not match the input', 409);
      const selected = selectTelegramFile(update);
      const hash = fingerprint({ context, scope, message: update.message });
      const key = `anywhere:social-media:${schema}:${context.route.connectionId}:${context.eventId}`;
      const client = await options.pool.connect();
      let locked = false; let broken = false;
      let reserved = false; let createAttempted = false;
      const connectionError = () => { broken = true; };
      client.on('error', connectionError);
      const authorize = async () => {
        if (signal.aborted) throw new AppError('MEDIA_UNAVAILABLE', 'Media intake cancelled', 503);
        if (broken) throw new AppError('SOCIAL_MEDIA_PENDING', 'Media reservation connection was interrupted; inspect before retrying', 409);
        const current = await options.store.resolveSocialScope(context.route);
        if (fingerprint(current) !== fingerprint(scope)) throw new AppError('SOCIAL_MEDIA_CONFLICT', 'Media conversation grant changed', 409);
        return current.principal;
      };
      try {
        locked = (await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [key])).rows[0]?.locked === true;
        if (!locked) throw new AppError('SOCIAL_MEDIA_BUSY', 'Media intake is already in progress', 409);
        await authorize();
        const old = (await client.query<{ fingerprint: string; state: string; result: Result | null }>(`SELECT fingerprint,state,result FROM ${schema}.social_media WHERE connection_id=$1 AND event_id=$2`, [context.route.connectionId, context.eventId])).rows[0];
        if (old) {
          if (old.fingerprint !== hash) throw new AppError('SOCIAL_MEDIA_CONFLICT', 'Media event identity was reused with different input', 409);
          if (old.state !== 'ready' || !old.result) throw new AppError('SOCIAL_MEDIA_PENDING', 'Media retention outcome is uncertain; inspect before retrying', 409);
          AttachmentIdsSchema.parse(old.result.attachmentIds);
          for (const id of old.result.attachmentIds) {
            const attachment = await options.attachments.metadata(scope.principal, id);
            if (attachment.projectId !== scope.projectId || attachment.threadId !== scope.threadId || attachment.ownerId !== scope.principal.ownerId) throw new AppError('FORBIDDEN', 'Retained media belongs to another conversation', 403);
          }
          await authorize();
          return old.result;
        }
        await client.query(`INSERT INTO ${schema}.social_media(connection_id,event_id,owner_id,project_id,thread_id,fingerprint) VALUES($1,$2,$3,$4,$5,$6)`, [context.route.connectionId, context.eventId, scope.principal.ownerId, scope.projectId, scope.threadId, hash]);
        reserved = true;
        let result: Result = { text: OMITTED, attachmentIds: [] };
        let bytes: Buffer | undefined;
        if (selected) {
          // Nothing has been retained yet: a known retrieval failure is an honest,
          // durable omission, so caption replay does not repeatedly hit Telegram.
          await authorize();
          try { bytes = await downloadTelegramFile(api, selected, signal, async (input, init) => {
            await authorize(); // getFile may have waited while the binding changed.
            return (options.fetch ?? fetch)(input, init);
          }); }
          catch { if (signal.aborted) throw new AppError('MEDIA_UNAVAILABLE', 'Media intake cancelled', 503); }
        }
        if (bytes && selected) {
          const current = await authorize();
          try {
            createAttempted = true;
            const attachment = await options.attachments.create(current, { projectId: scope.projectId, threadId: scope.threadId, name: selected.name, mimeType: selected.mimeType }, bytes, { signal, authorize });
            result = { attachmentIds: [attachment.id] };
          } catch (error) {
            if (error instanceof AppError && ['SOCIAL_UNBOUND', 'SOCIAL_DISABLED', 'FORBIDDEN', 'SOCIAL_MEDIA_CONFLICT', 'RESOURCE_DISABLED', 'NOT_FOUND'].includes(error.code)) throw error;
            // AttachmentStore rejects these before writing original bytes.
            const rejected = error instanceof AppError && ['INVALID_ATTACHMENT', 'ATTACHMENT_SIZE', 'ATTACHMENT_TEXT_LIMIT'].includes(error.code);
            if (!rejected) {
              // The file and JSONB metadata may already be committed. Keep pending.
              throw new AppError('SOCIAL_MEDIA_PENDING', 'Media retention outcome is uncertain; inspect before retrying', 409);
            }
          }
        }
        await authorize();
        await client.query(`UPDATE ${schema}.social_media SET state='ready',result=$3 WHERE connection_id=$1 AND event_id=$2 AND state='pending'`, [context.route.connectionId, context.eventId, result]);
        return result;
      } catch (error) {
        // While holding the lock, release only this attempt's reservation when
        // original retention never started. Existing or uncertain rows stay pending.
        if (reserved && !createAttempted && !broken) {
          try {
            await client.query(`DELETE FROM ${schema}.social_media WHERE connection_id=$1 AND event_id=$2 AND fingerprint=$3 AND state='pending'`, [context.route.connectionId, context.eventId, hash]);
          } catch {
            broken = true;
            throw new AppError('SOCIAL_MEDIA_PENDING', 'Media reservation cleanup outcome is uncertain; inspect before retrying', 409);
          }
        }
        throw error;
      } finally {
        if (locked && !broken) {
          try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]); }
          catch { broken = true; }
        }
        client.removeListener('error', connectionError);
        client.release(broken);
      }
    },
    async weixin(_message, _signal, _context) {
      // iLink CDN references are encrypted. Provider voice text is labeled by the
      // channel; it cannot stand in for retained original audio.
      return { text: WECHAT_OMITTED, attachmentIds: [] };
    },
  };
}
