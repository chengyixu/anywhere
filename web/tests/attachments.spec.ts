import { createServer, type Server } from 'node:http';
import { expect, test, type Page, type Request as BrowserRequest, type Route } from '@playwright/test';
import { AttachmentSchema, ResourceSchema, RunInputSchema, RunSchema, type Attachment, type Run } from '../../src/contracts/index.js';

const stamp = '2026-10-14T12:00:00.000Z';
const textFile = (name = 'notes.md') => ({ name, mimeType: 'text/markdown', buffer: Buffer.from('Project notes') });
const fixtureServers = new Set<Server>();
const fixtureErrors: unknown[] = [];
test.afterEach(async () => {
  await Promise.all([...fixtureServers].map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  })));
  fixtureServers.clear();
  expect(fixtureErrors.splice(0)).toEqual([]);
});
const storedAttachment = (id = 'a1', extras: Partial<Attachment> = {}) => AttachmentSchema.parse({
  id, ownerId: 'owner', projectId: 'p1', threadId: 't1', name: 'notes.md', mimeType: 'text/markdown',
  size: 13, sha256: 'a'.repeat(64), createdAt: stamp, text: 'Project notes', extraction: 'text', ...extras,
});
const storedRun = (attachmentIds = ['a1'], extras: Partial<Run> = {}) => RunSchema.parse({
  id: 'history', ownerId: 'owner', projectId: 'p1', threadId: 't1', requestId: 'stored-request',
  input: 'Previously shared evidence', output: 'Stored answer', mode: 'discuss', state: 'completed',
  createdAt: stamp, updatedAt: stamp, attachmentIds, ...extras,
});
async function boundary(page: Page, initial: { runs?: Run[]; attachments?: Attachment[]; realHttp?: boolean } = {}) {
  const resources = [
    ['p1', 'project', 'Research', undefined],
    ['t1', 'thread', 'Plan', 'p1'],
    ['t2', 'thread', 'Second idea', 'p1'],
    ['p2', 'project', 'Other project', undefined],
    ['t3', 'thread', 'Other plan', 'p2'],
  ].map(([id, kind, name, parentId]) => ResourceSchema.parse({ id, kind, name, parentId,
    ownerId: 'owner', revision: 1, createdAt: stamp, updatedAt: stamp }));
  const runs: Run[] = [...initial.runs ?? []];
  const attachments = new Map((initial.attachments ?? []).map(attachment => [attachment.id, attachment]));
  const uploads: { projectId: string; threadId: string; name: string; bytes: string }[] = [];
  const requests: { path: string; query: string; authorization: string | undefined }[] = [];
  let submissions = 0;
  type FixtureRequest = Pick<BrowserRequest, 'url' | 'method' | 'headers' | 'postDataBuffer' | 'postDataJSON'>;
  const handle = async (route: { request(): FixtureRequest; fulfill(options: Parameters<Route['fulfill']>[0]): Promise<void> }) => {
    const request = route.request();
    const url = new URL(request.url());
    requests.push({ path: url.pathname, query: url.search, authorization: request.headers().authorization });
    expect(url.href).not.toContain('session-secret');
    if (url.pathname !== '/api/health') expect(request.headers().authorization).toBe('Bearer session-secret');
    const attachmentPath = /^\/api\/attachments\/([^/]+)(\/file)?$/.exec(url.pathname);
    if (attachmentPath) {
      const attachment = attachments.get(decodeURIComponent(attachmentPath[1]!));
      if (!attachment) return route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'Stored file unavailable' } } });
      return attachmentPath[2]
        ? route.fulfill({ contentType: 'application/octet-stream', headers: { 'content-disposition': `attachment; filename="${attachment.name}"` }, body: Buffer.from(attachment.text ?? 'Stored original bytes') })
        : route.fulfill({ json: attachment });
    }
    switch (url.pathname) {
      case '/api/me': return route.fulfill({ json: { ownerId: 'owner', subjectId: 'browser', admin: true, projectIds: ['p1', 'p2'] } });
      case '/api/resources': return route.fulfill({ json: resources });
      case '/api/health': return route.fulfill({ json: { status: 'ok', version: 'test', database: 'ready', agent: 'ready', archive: 'ready', embeddings: 'unconfigured' } });
      case '/api/attachments': {
        expect(request.method()).toBe('POST');
        expect(request.headers()['content-type']).toMatch(/^multipart\/form-data; boundary=/);
        const form = await new Response(new Uint8Array(request.postDataBuffer()!), { headers: { 'content-type': request.headers()['content-type']! } }).formData();
        const file = form.get('file') as File;
        const scope = { projectId: String(form.get('projectId')), threadId: String(form.get('threadId')) };
        uploads.push({ ...scope, name: file.name, bytes: await file.text() });
        const attachment = AttachmentSchema.parse({ ...scope, id: `a${uploads.length}`, ownerId: 'owner',
          name: file.name, mimeType: file.type, size: file.size, sha256: 'a'.repeat(64), createdAt: stamp,
          ...(file.type.startsWith('text/') ? { text: 'Project notes', extraction: 'text' } : { extraction: 'unsupported' }) });
        attachments.set(attachment.id, attachment);
        return route.fulfill({ status: 201, json: attachment });
      }
      case '/api/runs': {
        if (request.method() === 'GET') return route.fulfill({ json: runs.filter(run => run.threadId === url.searchParams.get('threadId')) });
        submissions++;
        const input = RunInputSchema.parse(request.postDataJSON());
        const run = RunSchema.parse({ ...input, id: `r${submissions}`, ownerId: 'owner', output: 'Stored reply', state: 'completed', createdAt: stamp, updatedAt: stamp });
        runs.push(run);
        return route.fulfill({ status: 202, json: run });
      }
      default: return route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'Controlled route unavailable' } } });
    }
  };
  let origin = '';
  if (initial.realHttp) {
    const server = createServer(async (incoming, response) => {
      const browserOrigin = 'http://127.0.0.1:4178';
      const cors = { 'access-control-allow-origin': browserOrigin,
        'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
      if (incoming.method === 'OPTIONS') { response.writeHead(204, cors); response.end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      try {
        await handle({ request: () => ({ url: () => `${origin}${incoming.url}`, method: () => incoming.method!,
          headers: () => Object.fromEntries(Object.entries(incoming.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value ?? ''])),
          postDataBuffer: () => bytes, postDataJSON: () => JSON.parse(bytes.toString()) }),
        fulfill: async (options = {}) => {
          response.writeHead(options.status ?? 200, { ...cors, ...options.headers,
            'content-type': options.json === undefined ? options.contentType ?? 'application/octet-stream' : 'application/json' });
          response.end(options.json === undefined ? options.body : JSON.stringify(options.json));
        } });
      } catch (cause) {
        fixtureErrors.push(cause);
        response.writeHead(500, cors);
        response.end();
      }
    });
    fixtureServers.add(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture server did not bind a local port');
    origin = `http://127.0.0.1:${address.port}`;
  } else await page.route('**/api/**', handle);
  await page.goto('/');
  if (origin) await page.getByLabel('Core origin', { exact: true }).fill(origin);
  await page.getByLabel('Anywhere bearer token').fill('session-secret');
  await page.getByRole('button', { name: 'Connect to core', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeEnabled();
  return { runs, uploads, attachments, requests, get submissions() { return submissions; } };
}
const selected = (page: Page) => page.getByRole('list', { name: 'Selected attachments' });
const history = (page: Page) => page.getByRole('list', { name: 'Run attachments' });

test('stored run files load through authenticated HTTP and download with a revoked blob URL', async ({ page }) => {
  await page.addInitScript(() => {
    const created: string[] = [];
    const revoked: string[] = [];
    const clicked: string[] = [];
    Object.assign(window, { attachmentBlobUrls: { created, revoked, clicked } });
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { clicked.push(this.href); click.call(this); };
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => { const url = create(blob); created.push(url); return url; };
    URL.revokeObjectURL = url => { revoked.push(url); revoke(url); };
  });
  const api = await boundary(page, { realHttp: true, runs: [storedRun()], attachments: [storedAttachment()] });
  await expect(history(page).getByText('notes.md', { exact: true })).toBeVisible();
  await expect(history(page).getByText('Text extracted', { exact: true })).toBeVisible();
  await expect(selected(page)).toHaveCount(0);
  const downloadEvent = page.waitForEvent('download');
  await history(page).getByRole('button', { name: 'Download notes.md', exact: true }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe('notes.md');
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks).toString()).toBe('Project notes');
  const fileRequests = api.requests.filter(request => request.path.startsWith('/api/attachments/'));
  expect(fileRequests.map(request => request.path)).toEqual(['/api/attachments/a1', '/api/attachments/a1/file']);
  for (const request of fileRequests) {
    expect(request.authorization).toBe('Bearer session-secret');
    expect(request.query).toBe('');
  }
  expect(await page.locator('a').evaluateAll(links => links.every(link => !link.getAttribute('href')?.includes('session-secret')))).toBe(true);
  await expect.poll(() => page.evaluate(() => {
    const urls = (window as unknown as { attachmentBlobUrls: { created: string[]; revoked: string[]; clicked: string[] } }).attachmentBlobUrls;
    return urls.created.length === 1 && urls.created.every(url => url.startsWith('blob:') && urls.revoked.includes(url)) &&
      urls.clicked.length === 1 && urls.clicked[0] === urls.created[0];
  })).toBe(true);
  await page.getByRole('button', { name: 'Context', exact: true }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(history(page).getByText('notes.md', { exact: true })).toBeVisible();
  expect(api.requests.filter(request => request.path === '/api/attachments/a1')).toHaveLength(1);
  await page.setViewportSize({ width: 320, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('historical file failures stay scoped and retry only when requested', async ({ page }) => {
  const api = await boundary(page, { runs: [storedRun(['missing', 'wrong-scope', 'a1'])], attachments: [
    storedAttachment(), storedAttachment('wrong-scope', { threadId: 't2', name: 'private-other-thread.md' }),
  ] });
  await expect(history(page).getByText('Stored file unavailable', { exact: false })).toBeVisible();
  await expect(history(page).getByText('notes.md', { exact: true })).toBeVisible();
  await expect(history(page).getByText('private-other-thread.md', { exact: true })).toHaveCount(0);
  await expect(history(page).getByRole('button', { name: /^Download / })).toHaveCount(1);
  api.attachments.set('missing', storedAttachment('missing', { name: 'restored.md' }));
  await history(page).getByRole('button', { name: 'Retry file missing', exact: true }).click();
  await expect(history(page).getByText('restored.md', { exact: true })).toBeVisible();
  expect(api.requests.filter(request => request.path === '/api/attachments/missing')).toHaveLength(2);
  await page.getByLabel('Thread', { exact: true }).selectOption('t2');
  await expect(history(page)).toHaveCount(0);
  await page.getByLabel('Thread', { exact: true }).selectOption('t1');
  await expect(history(page).getByText('restored.md', { exact: true })).toBeVisible();
  expect(api.requests.filter(request => request.path === '/api/attachments/missing')).toHaveLength(2);
});

test('history bounds automatic metadata to forty files and loads older references on request', async ({ page }) => {
  const files = Array.from({ length: 48 }, (_, index) => storedAttachment(`file-${index}`, { name: `evidence-${index}.md` }));
  const runs = Array.from({ length: 6 }, (_, index) => storedRun(files.slice(index * 8, index * 8 + 8).map(file => file.id), {
    id: `history-${index}`, requestId: `request-${index}`,
  }));
  const api = await boundary(page, { runs, attachments: files });
  await expect(history(page).getByRole('button', { name: /^Download / })).toHaveCount(40);
  expect(api.requests.filter(request => request.path.startsWith('/api/attachments/'))).toHaveLength(40);
  await history(page).getByRole('button', { name: 'Load file file-0', exact: true }).click();
  await expect(history(page).getByText('evidence-0.md', { exact: true })).toBeVisible();
  await expect(history(page).getByRole('button', { name: /^Download / })).toHaveCount(40);
  expect(api.requests.filter(request => request.path.startsWith('/api/attachments/'))).toHaveLength(41);
});

test('download failures remain inline without navigation or retries and recover on another click', async ({ page }) => {
  const api = await boundary(page, { runs: [storedRun()], attachments: [storedAttachment()] });
  const button = history(page).getByRole('button', { name: 'Download notes.md', exact: true });
  await expect(button).toBeEnabled();
  let attempts = 0;
  await page.route('**/api/attachments/a1/file', route => {
    attempts++;
    return route.fulfill({ status: 403, json: { error: { code: 'SCOPE_DENIED', message: 'File access was denied' } } });
  });
  const startingUrl = page.url();
  await button.click();
  await expect(history(page).getByRole('alert')).toContainText('File access was denied (SCOPE_DENIED)');
  await expect(button).toBeEnabled();
  expect(page.url()).toBe(startingUrl);
  expect(attempts).toBe(1);
  await page.unroute('**/api/attachments/a1/file');
  const downloaded = page.waitForEvent('download');
  await button.click();
  await downloaded;
  await expect(history(page).getByRole('alert')).toHaveCount(0);
  expect(api.requests.filter(request => request.path === '/api/attachments/a1/file')).toHaveLength(1);
});

test('leaving a thread cancels an in-flight download and leaves its next download available', async ({ page }) => {
  await boundary(page, { runs: [storedRun()], attachments: [storedAttachment()] });
  let release!: () => void;
  const finished = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/attachments/a1/file', async route => { await finished; await route.fallback(); });
  const button = history(page).getByRole('button', { name: 'Download notes.md', exact: true });
  await button.click();
  await expect(button).toBeDisabled();
  await page.getByLabel('Thread', { exact: true }).selectOption('t2');
  await expect(history(page)).toHaveCount(0);
  release();
  await page.getByLabel('Thread', { exact: true }).selectOption('t1');
  await expect(button).toBeEnabled();
});

test('canonical extraction methods, truncation and notices render without requiring the optional field', async ({ page }) => {
  const files = [
    storedAttachment('utf8', { extractionInfo: { method: 'utf8', truncated: false } }),
    storedAttachment('pdf', { name: 'report.pdf', mimeType: 'application/pdf', extractionInfo: { method: 'pdf', truncated: true, notice: 'Only the first pages were extracted.' } }),
    storedAttachment('ocr', { name: 'scan.png', mimeType: 'image/png', extractionInfo: { method: 'ocr', truncated: false, notice: 'Check recognized text against the original.' } }),
    storedAttachment('speech', { name: 'memo.wav', mimeType: 'audio/wav', extractionInfo: { method: 'speech', truncated: false } }),
    storedAttachment('legacy', { name: 'original.pdf', mimeType: 'application/pdf', extraction: 'unsupported', text: undefined }),
  ];
  const api = await boundary(page, { runs: [storedRun(files.map(file => file.id))], attachments: files });
  for (const method of ['UTF-8', 'PDF', 'OCR', 'Speech'])
    await expect(history(page).getByText(`${method} extraction`, { exact: method !== 'PDF' })).toBeVisible();
  await expect(history(page).getByText('PDF extraction · Extracted text truncated', { exact: true })).toBeVisible();
  await expect(history(page).getByText('Only the first pages were extracted.', { exact: true })).toBeVisible();
  await expect(history(page).getByText('Check recognized text against the original.', { exact: true })).toBeVisible();
  await expect(history(page).getByText('Stored original; content extraction unavailable', { exact: true })).toBeVisible();
  await page.route('**/api/attachments', route => route.fulfill({ status: 201, json: files[1] }));
  await page.getByLabel('Attach files', { exact: true }).setInputFiles({ name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('Controlled PDF upload') });
  await expect(selected(page).getByText('PDF extraction · Extracted text truncated', { exact: true })).toBeVisible();
  await expect(selected(page).getByText('Only the first pages were extracted.', { exact: true })).toBeVisible();
  expect(api.submissions).toBe(0);
});

test('uploads scoped multipart evidence, displays honest extraction status, removes files and clears only accepted input', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const api = await boundary(page);
  await page.getByLabel('Attach files', { exact: true }).setInputFiles([
    textFile(), { name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from('controlled image boundary') },
  ]);
  await expect(selected(page).getByText('Text extracted', { exact: true })).toBeVisible();
  await expect(selected(page).getByText('Stored original; content extraction unavailable', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
  expect(api.uploads).toEqual([
    { projectId: 'p1', threadId: 't1', name: 'notes.md', bytes: 'Project notes' },
    { projectId: 'p1', threadId: 't1', name: 'photo.png', bytes: 'controlled image boundary' },
  ]);
  await page.getByRole('button', { name: 'Remove photo.png', exact: true }).click();
  await expect(selected(page).getByText('photo.png', { exact: true })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Review these notes');
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: `web/test-results/attachments-${colorScheme}-phone.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 320, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('');
  await expect(selected(page)).toHaveCount(0);
  expect(api.runs[0]).toMatchObject({ projectId: 'p1', threadId: 't1', input: 'Review these notes', attachmentIds: ['a1'] });
  expect(api.submissions).toBe(1);
});

test('attachment references stay with their original project and thread across navigation', async ({ page }) => {
  const api = await boundary(page);
  await page.getByLabel('Attach files', { exact: true }).setInputFiles(textFile());
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  await page.getByLabel('Thread', { exact: true }).selectOption('t2');
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeEnabled();
  await expect(selected(page)).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Another idea');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('');
  expect(api.runs[0]?.attachmentIds).toBeUndefined();
  await page.getByLabel('Project', { exact: true }).selectOption('p2');
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeEnabled();
  await expect(selected(page)).toHaveCount(0);
  await page.getByLabel('Project', { exact: true }).selectOption('p1');
  await page.getByLabel('Thread', { exact: true }).selectOption('t1');
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Context', exact: true }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  expect(api.uploads).toHaveLength(1);
});

test('lost run acknowledgment preserves attachment IDs and blocks edits until stored acceptance is recovered', async ({ page }) => {
  const api = await boundary(page);
  await page.getByLabel('Attach files', { exact: true }).setInputFiles(textFile());
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  let attempted: ReturnType<typeof RunInputSchema.parse> | undefined;
  let commands = 0;
  await page.route('**/api/runs', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    commands++;
    attempted = RunInputSchema.parse(route.request().postDataJSON());
    return route.abort();
  });
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Use the uploaded notes once');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('button', { name: 'Check acceptance' })).toBeVisible();
  expect(attempted?.attachmentIds).toEqual(['a1']);
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('Use the uploaded notes once');
  await expect(page.getByLabel('Attach files', { exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Remove notes.md', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Context', exact: true }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await page.getByLabel('Thread', { exact: true }).selectOption('t2');
  await page.getByLabel('Thread', { exact: true }).selectOption('t1');
  await page.getByRole('button', { name: 'Check acceptance' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'No stored run matches' })).toBeVisible();
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
  api.runs.push(RunSchema.parse({ ...attempted, attachmentIds: ['other-evidence'], id: 'unrelated', ownerId: 'owner', state: 'completed', output: 'Wrong attachment acknowledgment', createdAt: stamp, updatedAt: stamp }));
  await page.getByRole('button', { name: 'Check acceptance' }).click();
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check acceptance' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
  api.runs.push(RunSchema.parse({ ...attempted, id: 'recovered', ownerId: 'owner', state: 'completed', output: 'Accepted before disconnect', createdAt: stamp, updatedAt: stamp }));
  await page.getByRole('button', { name: 'Check acceptance' }).click();
  await expect(page.getByText('Accepted before disconnect', { exact: true })).toBeVisible();
  await expect(selected(page)).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('');
  expect(commands).toBe(1);
  expect(api.uploads).toHaveLength(1);
});

test('an in-flight upload blocks sending and remains bound to its starting thread', async ({ page }) => {
  const api = await boundary(page);
  let release!: () => void;
  const finished = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/attachments', async route => { await finished; return route.fallback(); });
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Wait for evidence');
  await page.getByLabel('Attach files', { exact: true }).setInputFiles(textFile());
  await expect(page.getByRole('status').filter({ hasText: 'Uploading files' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
  await expect(page.getByLabel('Attach files', { exact: true })).toBeDisabled();
  await page.getByRole('textbox', { name: 'Message', exact: true }).press('Control+Enter');
  expect(api.submissions).toBe(0);
  await page.getByLabel('Thread', { exact: true }).selectOption('t2');
  release();
  await expect.poll(() => api.uploads.length).toBe(1);
  expect(api.uploads[0]).toMatchObject({ projectId: 'p1', threadId: 't1' });
  await expect(selected(page)).toHaveCount(0);
  await page.getByLabel('Thread', { exact: true }).selectOption('t1');
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(selected(page)).toHaveCount(0);
  expect(api.runs[0]).toMatchObject({ threadId: 't1', attachmentIds: ['a1'] });
});

test('server rejection preserves attachments and message for a corrected submission', async ({ page }) => {
  const api = await boundary(page);
  await page.getByLabel('Attach files', { exact: true }).setInputFiles(textFile());
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  await page.route('**/api/runs', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 403, json: { error: { code: 'SCOPE_DENIED', message: 'Access was denied' } } }) : route.fallback());
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Keep my draft');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('alert')).toContainText('SCOPE_DENIED');
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('Keep my draft');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  expect(api.uploads).toHaveLength(1);
});

test('upload failures retain successful attachments and never auto-retry missing evidence', async ({ page }) => {
  const api = await boundary(page);
  await page.getByLabel('Attach files', { exact: true }).setInputFiles(textFile());
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  let attempts = 0;
  await page.route('**/api/attachments', route => { attempts++; return route.fulfill({ status: 503,
    json: { error: { code: 'ATTACHMENTS_UNCONFIGURED', message: 'Private file storage is not configured' } } }); });
  await page.getByLabel('Attach files', { exact: true }).setInputFiles(textFile('second.md'));
  await expect(page.getByRole('alert')).toContainText('ATTACHMENTS_UNCONFIGURED');
  await expect(selected(page).getByText('notes.md', { exact: true })).toBeVisible();
  await expect(selected(page).getByText('second.md', { exact: true })).toHaveCount(0);
  expect(attempts).toBe(1);
  expect(api.uploads).toHaveLength(1);
});

test('empty, unsupported, oversized and ninth attachments never cross the upload boundary', async ({ page }) => {
  const api = await boundary(page);
  for (const file of [
    { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
    { name: 'script.js', mimeType: 'application/javascript', buffer: Buffer.from('x') },
    { name: 'big.txt', mimeType: 'text/plain', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) },
  ]) {
    await page.getByLabel('Attach files', { exact: true }).setInputFiles(file);
    await expect(page.getByRole('alert')).toBeVisible();
    expect(api.uploads).toHaveLength(0);
  }
  await page.getByLabel('Attach files', { exact: true }).setInputFiles(Array.from({ length: 9 }, (_, i) => textFile(`file-${i}.md`)));
  await expect(page.getByRole('alert')).toBeVisible();
  expect(api.uploads).toHaveLength(0);
  await page.getByLabel('Attach files', { exact: true }).setInputFiles(Array.from({ length: 8 }, (_, i) => textFile(`file-${i}.md`)));
  await expect(selected(page).getByRole('listitem')).toHaveCount(8);
  await expect(page.getByLabel('Attach files', { exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Remove file-0.md', exact: true }).click();
  await expect(page.getByLabel('Attach files', { exact: true })).toBeEnabled();
  await page.getByLabel('Attach files', { exact: true }).setInputFiles(textFile('replacement.md'));
  await expect(selected(page).getByRole('listitem')).toHaveCount(8);
  expect(api.uploads).toHaveLength(9);
});
