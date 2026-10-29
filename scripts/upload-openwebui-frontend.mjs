import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const directory = fileURLToPath(new URL('../artifacts/openwebui/voice-ui-release-bounded/', import.meta.url));
const state = fileURLToPath(new URL('../../../state/openwebui-deploy/', import.meta.url));
const core = JSON.parse(await readFile(new URL('../../../state/cloud-client.json', import.meta.url), 'utf8'));
const manifest = JSON.parse(await readFile(directory + '/chunks.json', 'utf8'));
const destination = state + '/voice-ui-uploaded-chunks.json';
let saved;
try { saved = JSON.parse(await readFile(destination, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
if (saved && saved.archive.sha256 !== manifest.archive.sha256) throw new Error('Existing upload manifest differs; preserve it and inspect');
const result = saved || manifest;
for (const part of result.chunks) {
  if (part.attachment_id) continue;
  const bytes = await readFile(directory + '/' + part.name);
  if (createHash('sha256').update(bytes).digest('hex') !== part.text_sha256 || bytes.length !== part.text_size) throw new Error('Chunk checksum mismatch');
  if (part.uncertain_upload) throw new Error('Prior attachment upload outcome unknown; inspect before submitting again');
  part.uncertain_upload = true;
  await writeFile(destination, JSON.stringify(result), { mode: 0o600 });
  const form = new FormData();
  form.set('projectId', '69ef2253-e89d-4ec9-ad20-0d13b6893e51');
  form.set('threadId', 'f78b7614-695c-4c18-b620-339d8f471aad');
  form.set('file', new File([bytes], part.name, { type: 'text/plain' }));
  const response = await fetch(new URL('/api/attachments', core.baseUrl), { method: 'POST', headers: { authorization: `Bearer ${core.token}` }, body: form, redirect: 'error', signal: AbortSignal.timeout(90000) });
  if (!response.ok) throw new Error(`Private chunk upload HTTP ${response.status}; inspect accepted originals before retrying`);
  const attachment = await response.json();
  if (attachment.sha256 !== part.text_sha256 || attachment.size !== bytes.length) throw new Error('Uploaded chunk identity mismatch');
  part.attachment_id = attachment.id; part.uncertain_upload = false;
  await writeFile(destination, JSON.stringify(result), { mode: 0o600 });
  console.log(JSON.stringify({ chunk: part.index, attachmentId: part.attachment_id, sha256: part.sha256, bytes: part.size }));
}
console.log(JSON.stringify({ complete: true, chunks: result.chunks.length, archive: result.archive.sha256 }));
