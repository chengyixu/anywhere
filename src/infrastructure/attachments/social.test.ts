import test from 'node:test';
import assert from 'node:assert/strict';
import { Api } from 'grammy';
import { downloadTelegramFile, selectTelegramFile } from './social.js';

const limit = 10 * 1024 * 1024;
const candidate = { fileId: 'file', fileUniqueId: 'unique', name: 'voice.ogg', mimeType: 'audio/ogg' as const };
function api(path = 'voice/file_1.oga', size = 8) {
  return new Api('123:private-token', { fetch: (async () => new Response(JSON.stringify({ ok: true, result: { file_id: 'file', file_unique_id: 'unique', file_path: path, file_size: size } }), { headers: { 'Content-Type': 'application/json' } })) as never });
}
const update = (message: Record<string, unknown>) => ({ update_id: 1, message: { message_id: 2, date: 1700000000, chat: { id: 7, type: 'private' }, ...message } }) as Parameters<typeof selectTelegramFile>[0];

test('Telegram selects largest bounded photo and normalizes only supported audio MIME types', () => {
  const photo = selectTelegramFile(update({ photo: [{ file_id: 'small', file_unique_id: 's', width: 10, height: 10, file_size: 100 }, { file_id: 'large', file_unique_id: 'l', width: 20, height: 20, file_size: 200 }, { file_id: 'oversize', file_unique_id: 'o', width: 40, height: 40, file_size: limit + 1 }] }));
  assert.equal(photo?.fileId, 'large');
  assert.equal(selectTelegramFile(update({ voice: { file_id: 'f', file_unique_id: 'u', mime_type: 'application/ogg' } }))?.mimeType, 'audio/ogg');
  assert.equal(selectTelegramFile(update({ audio: { file_id: 'f', file_unique_id: 'u', mime_type: 'audio/x-m4a' } }))?.mimeType, 'audio/mp4');
  assert.equal(selectTelegramFile(update({ document: { file_id: 'f', file_unique_id: 'u', mime_type: 'text/html', file_name: 'x.html' } })), undefined);
});

test('Telegram file fetch uses only the exact HTTPS API host with redirects disabled', async () => {
  const bytes = await downloadTelegramFile(api(), candidate, new AbortController().signal, (async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.telegram.org'); assert.equal(url.pathname, '/file/bot123:private-token/voice/file_1.oga');
    assert.equal(init?.redirect, 'error'); return new Response(Buffer.from('OggSdata'), { headers: { 'Content-Type': 'audio/ogg' } });
  }) as typeof fetch);
  assert.equal(bytes.toString(), 'OggSdata');
});

for (const path of ['https://attacker.example/file', '../secret', 'voice/../../secret', '/voice/x', 'voice/file?token=x', 'voice/%2e%2e/secret']) test(`Telegram rejects untrusted file path ${path}`, async () => {
  let downloaded = false;
  await assert.rejects(downloadTelegramFile(api(path), candidate, new AbortController().signal, (async () => { downloaded = true; return new Response('bad'); }) as typeof fetch));
  assert.equal(downloaded, false);
});

test('Telegram caps streamed bytes, rejects conflicting MIME and cancels oversized bodies', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(limit + 1)); }, cancel() { cancelled = true; } });
  await assert.rejects(downloadTelegramFile(api(), candidate, new AbortController().signal, (async () => new Response(body)) as typeof fetch), /size limit/);
  assert.equal(cancelled, true);
  await assert.rejects(downloadTelegramFile(api(), candidate, new AbortController().signal, (async () => new Response('bad', { headers: { 'Content-Type': 'text/html' } })) as typeof fetch), /media type/);
});

test('Telegram rejects declared unsupported voice MIME rather than defaulting it to OGG', () => {
  assert.equal(selectTelegramFile(update({ voice: { file_id: 'f', file_unique_id: 'u', mime_type: 'text/html' } })), undefined);
});

test('Telegram rejects redirected responses, oversize metadata and oversize declared bodies before reading', async () => {
  let requested = false;
  await assert.rejects(downloadTelegramFile(api('voice/file.ogg', limit + 1), candidate, new AbortController().signal, (async () => { requested = true; return new Response('bad'); }) as typeof fetch), /size limit/);
  assert.equal(requested, false);
  await assert.rejects(downloadTelegramFile(api(), candidate, new AbortController().signal, (async () => new Response('bad', { status: 302, headers: { Location: 'https://attacker.example/file' } })) as typeof fetch), /unavailable/);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  await assert.rejects(downloadTelegramFile(api(), candidate, new AbortController().signal, (async () => new Response(body, { headers: { 'Content-Length': String(limit + 1) } })) as typeof fetch), /size limit/);
  assert.equal(cancelled, true);
});

test('Telegram abort interrupts a stalled response body and never exposes token in errors', async () => {
  const controller = new AbortController(); let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ start() { setImmediate(() => controller.abort()); }, cancel() { cancelled = true; } });
  await assert.rejects(downloadTelegramFile(api(), candidate, controller.signal, (async () => new Response(body)) as typeof fetch), error => error instanceof Error && /cancelled/.test(error.message) && !String(error).includes('private-token'));
  assert.equal(cancelled, true);
});
