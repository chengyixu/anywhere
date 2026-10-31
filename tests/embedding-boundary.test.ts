import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { GemmaEmbeddings } from '../src/infrastructure/embeddings/gemma.js';

type Chunk = { ordinal: number; start: number; end: number; vector: number[] };
async function runner(action: (adapter: GemmaEmbeddings, seen: { tokens: string[]; inputs: string[]; auth: string[] }) => Promise<void>) {
  const seen = { tokens: [] as string[], inputs: [] as string[], auth: [] as string[] };
  const server = createServer(async (req, res) => {
    let body = ''; for await (const part of req) body += part;
    const data = JSON.parse(body); seen.auth.push(req.headers.authorization ?? '');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/tokenize') {
      assert.equal(data.add_special, true);
      seen.tokens.push(data.content);
      res.end(JSON.stringify({ tokens: Array.from({ length: Array.from(data.content).length + 2 }, (_, n) => n) }));
    } else {
      assert.equal(req.url, '/v1/embeddings'); assert.equal(data.model, 'configured-gemma');
      seen.inputs.push(...data.input);
      res.end(JSON.stringify({ model: data.model, data: data.input.map((_: string, index: number) => ({ index, embedding: [3, 4] })) }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  try { await action(new GemmaEmbeddings({ endpoint: `http://127.0.0.1:${address.port}/v1/embeddings`, model: 'configured-gemma', dimensions: 2, apiKey: 'synthetic-test-key' }), seen); }
  finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

test('long documents cover the tail with prompt-inclusive bounded overlapping Unicode chunks', async () => {
  await runner(async (adapter, seen) => {
    assert.equal(typeof adapter.embedChunks, 'function', 'documents require a bounded chunk embedding API');
    const text = '甲😀é'.repeat(1800) + ' final distinctive tail evidence';
    const chars = Array.from(text);
    const chunks: Chunk[] = await adapter.embedChunks(text);
    assert.ok(chunks.length > 1); assert.equal(adapter.model, 'configured-gemma');
    assert.equal(chunks[0]!.start, 0); assert.equal(chunks.at(-1)!.end, chars.length);
    for (const [ordinal, chunk] of chunks.entries()) {
      assert.equal(chunk.ordinal, ordinal); assert.deepEqual(chunk.vector, [0.6, 0.8]);
      if (ordinal) { assert.ok(chunk.start < chunks[ordinal - 1]!.end); assert.ok(chunk.end > chunks[ordinal - 1]!.end); }
      const input = `title: none | text: ${chars.slice(chunk.start, chunk.end).join('')}`;
      assert.ok(Array.from(input).length + 2 <= 512, 'prompt and special tokens consume both physical batch and context budgets');
      assert.ok(seen.tokens.includes(input)); assert.ok(seen.inputs.includes(input));
    }
    assert.equal(seen.inputs.length, chunks.length);
    assert.ok(seen.inputs.at(-1)!.endsWith('final distinctive tail evidence'));
    assert.ok(seen.auth.every(value => value === 'Bearer synthetic-test-key'));
  });
});

test('whole-document deadline cancels slow tokenization without aborting a concurrent query', async () => {
  const server = createServer(async (req, res) => {
    let body = ''; for await (const part of req) body += part;
    const data = JSON.parse(body);
    if (req.url === '/tokenize') {
      if (data.content.includes('slow-document')) await new Promise(resolve => setTimeout(resolve, 200));
      res.end(JSON.stringify({ tokens: [2, 100, 1] }));
    } else res.end(JSON.stringify({ model: 'configured-gemma', data: [{ index: 0, embedding: [3, 4] }] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  try {
    const adapter = new GemmaEmbeddings({ endpoint: `http://127.0.0.1:${address.port}/v1/embeddings`, model: 'configured-gemma', dimensions: 2, indexingTimeoutMs: 30 });
    const started = Date.now();
    const slow = adapter.embedChunks('slow-document '.repeat(100));
    await Promise.all([assert.rejects(slow, /deadline|request failed/i), adapter.embed(['independent short query'], 'query').then(vectors => assert.deepEqual(vectors, [[0.6, 0.8]]))]);
    assert.ok(Date.now() - started < 150, 'the total budget interrupts the active request');
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test('scalar query and document inputs over the physical batch or context fail before inference', async () => {
  await runner(async (adapter, seen) => {
    await assert.rejects(adapter.embed(['x'.repeat(2040)], 'query'), /context/i);
    await assert.rejects(adapter.embed(['x'.repeat(600)], 'document'), /context/i);
    await assert.rejects(adapter.embed(['x'.repeat(2040)], 'document'), /context/i);
    assert.equal(seen.inputs.length, 0);
    assert.deepEqual(await adapter.embed(['short query'], 'query'), [[0.6, 0.8]]);
  });
});

test('a query longer than the request budget is cut to the longest prefix the tokenizer accepts', async () => {
  await runner(async (adapter, seen) => {
    assert.equal(typeof adapter.fitQuery, 'function', 'long run input needs a measured query prefix');
    assert.equal(await adapter.fitQuery('short query'), 'short query');
    const long = '甲😀é'.repeat(1800);
    const fitted = await adapter.fitQuery(long);
    assert.ok(fitted.length > 0 && fitted.length < long.length && long.startsWith(fitted));
    assert.deepEqual(await adapter.embed([fitted], 'query'), [[0.6, 0.8]]);
    assert.equal(seen.inputs.length, 1);
  });
});
