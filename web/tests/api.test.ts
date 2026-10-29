import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnywhereApi, ApiError, normalizeOrigin } from '../src/shared/api.js';
import {
  AttachmentSchema,
  RunInputSchema,
  ResourceSchema,
  RunSchema,
} from '../../src/contracts/index.js';

const stamp = '2026-10-14T12:00:00.000Z';
const thread = ResourceSchema.parse({
  id: 't1',
  ownerId: 'owner',
  kind: 'thread',
  name: 'Research',
  revision: 1,
  createdAt: stamp,
  updatedAt: stamp,
});
const run = RunSchema.parse({
  id: 'r1',
  ownerId: 'owner',
  threadId: 't1',
  requestId: 'req1',
  input: 'Review the plan',
  output: '',
  mode: 'discuss',
  state: 'running',
  createdAt: stamp,
  updatedAt: stamp,
});

test('client validates shared request contract, scopes URLs, and sends bearer only as a header', async () => {
  const requests: Request[] = [];
  const api = new AnywhereApi(
    'https://core.example',
    'private-token',
    async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json(run, { status: 202 });
    },
  );
  const result = await api.submitRun(
    RunInputSchema.parse({
      threadId: 't1',
      requestId: 'req1',
      input: 'Review the plan',
    }),
  );
  assert.equal(result.id, 'r1');
  assert.equal(requests[0]?.url, 'https://core.example/api/runs');
  assert.equal(
    requests[0]?.headers.get('authorization'),
    'Bearer private-token',
  );
  assert.equal(requests[0]?.credentials, 'omit');
  assert.equal((await requests[0]?.json()).mode, 'discuss');
  assert.throws(
    () => api.submitRun({ ...run, mode: 'attach', targetId: undefined }),
    /target/i,
  );
  assert.equal(
    requests.length,
    1,
    'invalid runtime selection never reaches transport',
  );
});

const attachment = AttachmentSchema.parse({
  id: 'a1', ownerId: 'owner', threadId: 't1',
  name: 'notes.md', mimeType: 'text/markdown', size: 13,
  sha256: 'a'.repeat(64), createdAt: stamp, text: 'Project notes', extraction: 'text',
});

test('attachment upload sends scoped multipart bytes and leaves the boundary to the browser', async () => {
  let request: Request | undefined;
  const api = new AnywhereApi('https://core.example', 'private-token', async (input, init) => {
    assert.equal(new Headers(init?.headers).has('content-type'), false);
    request = new Request(input, init);
    return Response.json(attachment, { status: 201 });
  });
  const result = await api.uploadAttachment({ threadId: 't1' },
    new File(['Project notes'], 'notes.md', { type: 'text/markdown' }));
  assert.deepEqual(result, attachment);
  assert.equal(request?.url, 'https://core.example/api/attachments');
  assert.equal(request?.method, 'POST');
  assert.equal(request?.headers.get('authorization'), 'Bearer private-token');
  assert.match(request?.headers.get('content-type') ?? '', /^multipart\/form-data; boundary=/);
  assert.equal(request?.credentials, 'omit');
  const form = await request!.formData();
  assert.equal(form.has('projectId'), false);
  assert.equal(form.get('threadId'), 't1');
  const file = form.get('file') as File;
  assert.equal(file.name, 'notes.md');
  assert.equal(file.type, 'text/markdown');
  assert.equal(await file.text(), 'Project notes');
  const runApi = new AnywhereApi('https://core.example', 'token', async (input, init) => {
    assert.deepEqual((await new Request(input, init).json()).attachmentIds, ['a1']);
    return Response.json({ ...run, attachmentIds: ['a1'] }, { status: 202 });
  });
  assert.deepEqual((await runApi.submitRun({ ...run, attachmentIds: [result.id] })).attachmentIds, ['a1']);
});

test('attachment upload rejects invalid scope, media, filenames, empty and oversized files before transport', () => {
  let requests = 0;
  const api = new AnywhereApi('', 'token', async () => {
    requests++;
    return Response.json(attachment, { status: 201 });
  });
  for (const file of [
    new File(['x'], 'script.js', { type: 'application/javascript' }),
    new File(['x'], '../notes.txt', { type: 'text/plain' }),
    new File([], 'empty.txt', { type: 'text/plain' }),
    new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'big.txt', { type: 'text/plain' }),
    new File(['x'], 'unknown.bin'),
  ]) assert.throws(() => api.uploadAttachment({ threadId: 't1' }, file), /invalid|safe filename|nonempty|10 MiB|unsupported/i);
  assert.throws(() => api.uploadAttachment({ threadId: '' },
    new File(['x'], 'notes.txt', { type: 'text/plain' })));
  assert.equal(requests, 0);
});

test('attachment upload resolves known empty browser media types and rejects malformed or mis-scoped responses', async () => {
  const api = new AnywhereApi('https://core.example', 'token', async (input, init) => {
    const form = await new Request(input, init).formData();
    assert.equal((form.get('file') as File).type, 'text/markdown');
    return Response.json(attachment, { status: 201 });
  });
  await api.uploadAttachment({ threadId: 't1' }, new File(['Project notes'], 'notes.md'));
  for (const response of [{ id: 'missing-fields' }, { ...attachment, threadId: 'other' }]) {
    const malformed = new AnywhereApi('', 'token', async () => Response.json(response, { status: 201 }));
    await assert.rejects(malformed.uploadAttachment({ threadId: 't1' },
      new File(['Project notes'], 'notes.md', { type: 'text/markdown' })),
      (error: unknown) => error instanceof ApiError && error.code === 'invalid_response');
  }
});

test('run acceptance requires matching request, conversation and original attachment IDs', async () => {
  for (const response of [
    { ...run, threadId: 'other', attachmentIds: ['a1'] },
    { ...run, requestId: 'other', attachmentIds: ['a1'] },
    { ...run, attachmentIds: ['other'] },
    run,
  ]) {
    const api = new AnywhereApi('', 'token', async () => Response.json(response, { status: 202 }));
    await assert.rejects(api.submitRun({ ...run, attachmentIds: ['a1'] }),
      (error: unknown) => error instanceof ApiError && error.code === 'invalid_response');
  }
});

test('resource update preserves concurrency revision and canonical patch fields', async () => {
  let request: Request | undefined;
  const api = new AnywhereApi('', 'token', async (input, init) => {
    request = new Request(new URL(String(input), 'http://localhost'), init);
    return Response.json({ ...thread, name: 'Renamed', revision: 2 });
  });
  const result = await api.updateResource(thread, {
    name: 'Renamed',
    enabled: false,
  });
  assert.equal(result.revision, 2);
  assert.deepEqual(await request?.json(), {
    patch: { name: 'Renamed', enabled: false },
    revision: 1,
  });
});

test('owner-wide context calls carry no project selector', async () => {
  const requests: Request[] = [];
  const api = new AnywhereApi('https://core.example', 'token', async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    const path = new URL(request.url).pathname;
    if (path.endsWith('/index/status')) return Response.json({ model: 'm', total: 3, indexed: 2, pending: 1, failed: 0 });
    if (path.endsWith('/index/rebuild')) return Response.json({ queued: 1 });
    if (path.endsWith('/catchup')) return Response.json({ items: [], cursor: 4, hasMore: false });
    return Response.json({ consumer: 'web', cursor: 4 });
  });
  assert.equal((await api.indexStatus()).total, 3);
  assert.equal((await api.rebuildIndex()).queued, 1);
  await api.catchup('web');
  await api.ack('web', 4);
  assert.deepEqual(requests.map(request => request.url.replace('https://core.example', '')), [
    '/api/context/index/status', '/api/context/index/rebuild', '/api/context/catchup?consumer=web&limit=30', '/api/context/ack',
  ]);
  assert.equal(requests[1]?.method, 'POST');
  assert.equal(await requests[1]?.text(), '');
  assert.deepEqual(await requests[3]?.json(), { consumer: 'web', through: 4 });
});

test('API errors retain structured reason and invalid responses fail explicitly', async () => {
  const forbidden = new AnywhereApi('', 'token', async () =>
    Response.json(
      {
        error: {
          code: 'scope_denied',
          message: 'Thread is outside your grants',
        },
      },
      { status: 403 },
    ),
  );
  await assert.rejects(
    forbidden.resources(),
    (error: unknown) =>
      error instanceof ApiError &&
      error.code === 'scope_denied' &&
      error.status === 403,
  );
  const malformed = new AnywhereApi('', 'token', async () =>
    Response.json([{ name: 'missing identity' }]),
  );
  await assert.rejects(malformed.resources(), /invalid.*response/i);
});

test('core origins require an explicit secure origin and reject embedded credentials', () => {
  assert.equal(normalizeOrigin(''), '');
  assert.equal(
    normalizeOrigin(' http://127.0.0.1:4875/ '),
    'http://127.0.0.1:4875',
  );
  assert.equal(
    normalizeOrigin('https://core.example/'),
    'https://core.example',
  );
  for (const origin of [
    'http://remote.example',
    'https://user:secret@core.example',
    'https://core.example/api',
    'https://core.example/?token=x',
  ]) {
    assert.throws(() => normalizeOrigin(origin));
  }
});

test('token issue and revoke use the canonical scoped contract without exposing credentials in URLs', async () => {
  const requests: Request[] = [];
  const api = new AnywhereApi(
    'https://core.example',
    'admin-secret',
    async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return request.method === 'POST'
        ? Response.json(
            { id: 'token/id', token: 'x'.repeat(40) },
            { status: 201 },
          )
        : Response.json({ ok: true });
    },
  );
  const issued = await api.issueToken({
    subjectId: 's1',
    label: 'Studio connector',
  });
  assert.equal(issued.token.length, 40);
  assert.deepEqual(await requests[0]?.json(), {
    subjectId: 's1',
    label: 'Studio connector',
  });
  await api.revokeToken(issued.id);
  assert.equal(requests[1]?.url, 'https://core.example/api/tokens/token%2Fid');
  assert.equal(requests[1]?.method, 'DELETE');
  assert.equal(
    requests[1]?.headers.get('authorization'),
    'Bearer admin-secret',
  );
});

test('SSE normalizes CRLF split across transport chunks', async () => {
  const text = `event: state\r\ndata: ${JSON.stringify(run)}\r\n\r\n`;
  const split = text.lastIndexOf('\r') + 1;
  const encoder = new TextEncoder();
  const api = new AnywhereApi(
    'https://core.example',
    'token',
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(text.slice(0, split)));
            controller.enqueue(encoder.encode(text.slice(split)));
            controller.close();
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  const states: string[] = [];
  await api.streamRun('r1', new AbortController().signal, (value) =>
    states.push(value.state),
  );
  assert.deepEqual(states, ['running']);
});

test('authenticated SSE decodes split frames into the canonical durable run without query credentials', async () => {
  let url = '';
  const encoder = new TextEncoder();
  const complete = { ...run, state: 'completed', output: 'Stored result' };
  const text = `event: state\ndata: ${JSON.stringify(run)}\n\nevent: state\ndata: ${JSON.stringify(complete)}\n\n`;
  const api = new AnywhereApi(
    'https://core.example',
    'secret',
    async (input, init) => {
      url = String(input);
      assert.equal(
        new Headers(init?.headers).get('authorization'),
        'Bearer secret',
      );
      assert.equal(
        new Headers(init?.headers).get('accept'),
        'text/event-stream',
      );
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(text.slice(0, 45)));
            controller.enqueue(encoder.encode(text.slice(45)));
            controller.close();
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  );
  const states: string[] = [];
  await api.streamRun('r1', new AbortController().signal, (value) =>
    states.push(value.state),
  );
  assert.deepEqual(states, ['running', 'completed']);
  assert.equal(url, 'https://core.example/api/runs/r1/events');
});
