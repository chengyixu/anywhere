import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Pool } from 'pg';
import { AttachmentStore } from '../src/infrastructure/attachments/index.js';
import type { Attachment, Principal, Resource } from '../src/contracts/index.js';
import type { Extractor } from '../src/infrastructure/attachments/extractor.js';

const principal: Principal = { ownerId: 'owner', subjectId: 'user', admin: true };
const input = { threadId: 'thread', name: 'note.pdf', mimeType: 'application/pdf' as const };

async function fixture(extractor?: Extractor, extractionTimeoutMs?: number) {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-attachment-test-'));
  const rows = new Map<string, Attachment>();
  const state = { enabled: true, insertOutcomeUnknown: false, scopePrincipals: [] as Principal[] };
  const pool = {
    async query(sql: string, values?: unknown[]) {
      if (sql.startsWith('INSERT')) {
        const value = values?.[3] as Attachment;
        rows.set(value.id, JSON.parse(JSON.stringify(value)) as Attachment);
        if (state.insertOutcomeUnknown) throw new Error('connection lost after insert');
      }
      if (sql.startsWith('SELECT data')) {
        const value = rows.get(values?.[0] as string);
        return { rows: value?.ownerId === values?.[1] ? [{ data: value }] : [] };
      }
      return { rows: [] };
    },
  } as unknown as Pool;
  const store = {
    async getResource(p: Principal, id: string) {
      state.scopePrincipals.push(p);
      if (p.ownerId !== principal.ownerId) throw new Error('Forbidden');
      return { id, kind: 'thread', enabled: state.enabled } as Resource;
    },
  };
  return { root, rows, state, files: new AttachmentStore({ pool, store, root, extractor, extractionTimeoutMs }), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('configured PDF extraction persists text and method while retaining exact private bytes', async () => {
  const bytes = Buffer.from('%PDF-1.4\ncontrolled PDF input');
  const f = await fixture({ async extract(value) {
    assert.deepEqual(value.bytes, bytes);
    assert.equal(value.mimeType, 'application/pdf');
    value.bytes.fill(0); // A configured extractor cannot mutate the retained original.
    return { text: 'A real PDF note', extractionInfo: { method: 'pdf', truncated: false } };
  } });
  try {
    const attachment = await f.files.create(principal, input, bytes);
    assert.equal(attachment.extraction, 'text');
    assert.equal(attachment.text, 'A real PDF note');
    assert.deepEqual(attachment.extractionInfo, { method: 'pdf', truncated: false });
    assert.deepEqual((await f.files.read(principal, attachment.id)).bytes, bytes);
    assert.deepEqual((await f.files.metadata(principal, attachment.id)).extractionInfo, attachment.extractionInfo);
    assert.equal('path' in attachment, false);
    await assert.rejects(f.files.metadata({ ...principal, ownerId: 'other' }, attachment.id));
  } finally { await f.cleanup(); }
});

test('unconfigured and failed extraction retain originals and honest notices', async () => {
  for (const extractor of [undefined, { async extract() { throw new Error('private failure /secret/path'); } }]) {
    const f = await fixture(extractor);
    try {
      const attachment = await f.files.create(principal, input, Buffer.from('%PDF-1.4\nbytes'));
      assert.equal(attachment.extraction, 'unsupported');
      assert.equal(attachment.text, undefined);
      assert.equal(attachment.extractionInfo?.method, 'pdf');
      assert.match(attachment.extractionInfo?.notice ?? '', /not configured|failed/i);
      assert.doesNotMatch(JSON.stringify(attachment), /secret\/path/);
      assert.deepEqual((await f.files.read(principal, attachment.id)).bytes, Buffer.from('%PDF-1.4\nbytes'));
    } finally { await f.cleanup(); }
  }
});

test('store deadline aborts a stalled extractor and still retains the attachment', async () => {
  let signal: AbortSignal | undefined;
  const f = await fixture({ extract(_input, options) {
    signal = options?.signal;
    return new Promise(() => {});
  } }, 30);
  try {
    const attachment = await f.files.create(principal, input, Buffer.from('%PDF-1.4\nbytes'));
    assert.equal(signal?.aborted, true);
    assert.equal(attachment.extraction, 'unsupported');
    assert.match(attachment.extractionInfo?.notice ?? '', /deadline/i);
    assert.equal((await readdir(f.root)).length, 1);
  } finally { await f.cleanup(); }
});

test('explicit cancellation is passed to extraction and recorded without discarding bytes', async () => {
  const controller = new AbortController();
  const f = await fixture({ extract(_input, options) {
    return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  } });
  try {
    const pending = f.files.create(principal, input, Buffer.from('%PDF-1.4\nbytes'), { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    const attachment = await pending;
    assert.equal(attachment.extraction, 'unsupported');
    assert.match(attachment.extractionInfo?.notice ?? '', /cancelled/i);
    assert.deepEqual((await f.files.read(principal, attachment.id)).bytes, Buffer.from('%PDF-1.4\nbytes'));
  } finally { await f.cleanup(); }
});

test('scope revoked during extraction prevents metadata admission and removes the unadmitted original', async () => {
  let revoke = () => {};
  const f = await fixture({ async extract() {
    revoke();
    return { text: 'private content', extractionInfo: { method: 'pdf', truncated: false } };
  } });
  revoke = () => { f.state.enabled = false; };
  try {
    await assert.rejects(f.files.create(principal, input, Buffer.from('%PDF-1.4\nbytes')), /disabled/);
    assert.equal(f.rows.size, 0);
    assert.deepEqual(await readdir(f.root), []);
  } finally { await f.cleanup(); }
});

test('expired submitting credentials after extraction prevent metadata insertion and remove unadmitted bytes', async () => {
  let expired = false;
  const f = await fixture({ async extract() {
    expired = true;
    return { text: 'private content', extractionInfo: { method: 'pdf', truncated: false } };
  } });
  let authorizations = 0;
  try {
    await assert.rejects(f.files.create(principal, input, Buffer.from('%PDF-1.4\nbytes'), { authorize: async () => {
      authorizations++;
      assert.equal(expired, true);
      throw new Error('Submitting token expired');
    } }), /token expired/);
    assert.equal(authorizations, 1);
    assert.equal(f.rows.size, 0);
    assert.deepEqual(await readdir(f.root), []);
  } finally { await f.cleanup(); }
});

test('refreshed submitting principal is used for post extraction scope and cannot change owners', async () => {
  const current = { ...principal, subjectId: 'refreshed-user', admin: false, grantId: 'current-grant' };
  const f = await fixture({ async extract() { return { text: 'content', extractionInfo: { method: 'pdf', truncated: false } }; } });
  try {
    const file = await f.files.create(principal, input, Buffer.from('%PDF-1.4\nbytes'), { authorize: async () => current });
    assert.equal(file.ownerId, principal.ownerId);
    assert.deepEqual(f.state.scopePrincipals, [principal, current], 'admission is scoped again with the refreshed principal');
    const before = await readdir(f.root);
    await assert.rejects(f.files.create(principal, input, Buffer.from('%PDF-1.4\nbytes'), { authorize: async () => ({ ...current, ownerId: 'different-owner' }) }), /owner/i);
    assert.equal(f.rows.size, 1);
    assert.deepEqual(await readdir(f.root), before);
  } finally { await f.cleanup(); }
});

test('store text and notice limits preserve complete Unicode characters for JSONB', async () => {
  for (const [text, expected] of [
    ['x'.repeat(99999) + '😀', 'x'.repeat(99999)],
    ['x'.repeat(99998) + '😀tail', 'x'.repeat(99998) + '😀'],
  ]) {
    const f = await fixture({ async extract() { return { text, extractionInfo: { method: 'pdf', truncated: false, notice: 'n'.repeat(1999) + '😀' } }; } });
    try {
      const file = await f.files.create(principal, input, Buffer.from('%PDF-1.4\nbytes'));
      assert.doesNotMatch(file.text ?? '', /[\uD800-\uDFFF]/u);
      assert.equal(file.text?.length, expected?.length);
      assert.equal(file.text?.slice(-2), expected?.slice(-2));
      assert.equal(file.extractionInfo?.truncated, true);
      assert.equal(file.extractionInfo?.notice?.includes('\ud83d'), false);
      assert.doesNotMatch(file.text ?? '', /[\uD800-\uDFFF]/u);
      assert.doesNotMatch(file.extractionInfo?.notice ?? '', /[\uD800-\uDFFF]/u);
    } finally { await f.cleanup(); }
  }
});

test('unknown database insertion outcome retains bytes for a possibly committed attachment', async () => {
  const f = await fixture();
  f.state.insertOutcomeUnknown = true;
  try {
    await assert.rejects(f.files.create(principal, input, Buffer.from('%PDF-1.4\nbytes')), /connection lost/);
    const file = [...f.rows.values()][0]!;
    assert.deepEqual((await f.files.read(principal, file.id)).bytes, Buffer.from('%PDF-1.4\nbytes'));
  } finally { await f.cleanup(); }
});

test('UTF-8 stays strict and carries canonical extraction information without calling media tools', async () => {
  const f = await fixture({ async extract() { throw new Error('must not run'); } });
  try {
    const textInput = { ...input, name: 'idea.txt', mimeType: 'text/plain' as const };
    const file = await f.files.create(principal, textInput, Buffer.from('手机上的想法'));
    assert.equal(file.text, '手机上的想法');
    assert.deepEqual(file.extractionInfo, { method: 'utf8', truncated: false });
    await assert.rejects(f.files.create(principal, textInput, Buffer.from([0xff])));
    await assert.rejects(f.files.create(principal, { ...textInput, mimeType: 'application/json' }, Buffer.from('{broken')));
  } finally { await f.cleanup(); }
});

test('long UTF-8 documents keep their whole text for the agent, with no character cap', async () => {
  const f = await fixture({ async extract() { throw new Error('must not run'); } });
  try {
    const bytes = Buffer.from('面'.repeat(181188));
    const file = await f.files.create(principal, { ...input, name: 'Everything about Interview.md', mimeType: 'text/markdown' }, bytes);
    assert.equal(file.extraction, 'text');
    assert.equal(file.text, '面'.repeat(181188));
    assert.deepEqual(file.extractionInfo, { method: 'utf8', truncated: false });
    assert.deepEqual((await f.files.read(principal, file.id)).bytes, bytes);
  } finally { await f.cleanup(); }
});

test('store bounds extractor text and refuses to publish empty or invalid extraction as read content', async () => {
  for (const value of [
    { text: 'x'.repeat(100001), extractionInfo: { method: 'pdf' as const, truncated: false } },
    { text: '   ', extractionInfo: { method: 'pdf' as const, truncated: false } },
    { text: '\u0000hidden', extractionInfo: { method: 'pdf' as const, truncated: false } },
  ]) {
    const f = await fixture({ async extract() { return value; } });
    try {
      const file = await f.files.create(principal, input, Buffer.from('%PDF-1.4\nbytes'));
      if (value.text.length > 100000) {
        assert.equal(file.text?.length, 100000);
        assert.equal(file.extractionInfo?.truncated, true);
        assert.match(file.extractionInfo?.notice ?? '', /text limit/i);
      } else {
        assert.equal(file.extraction, 'unsupported');
        assert.equal(file.text, undefined);
      }
    } finally { await f.cleanup(); }
  }
});
