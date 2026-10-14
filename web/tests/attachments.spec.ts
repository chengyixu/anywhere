import { expect, test, type Page } from '@playwright/test';
import { AttachmentSchema, ResourceSchema, RunInputSchema, RunSchema, type Run } from '../../src/contracts/index.js';

const stamp = '2026-10-14T12:00:00.000Z';
const textFile = (name = 'notes.md') => ({ name, mimeType: 'text/markdown', buffer: Buffer.from('Project notes') });
async function boundary(page: Page) {
  const resources = [
    ['p1', 'project', 'Research', undefined],
    ['t1', 'thread', 'Plan', 'p1'],
    ['t2', 'thread', 'Second idea', 'p1'],
    ['p2', 'project', 'Other project', undefined],
    ['t3', 'thread', 'Other plan', 'p2'],
  ].map(([id, kind, name, parentId]) => ResourceSchema.parse({ id, kind, name, parentId,
    ownerId: 'owner', revision: 1, createdAt: stamp, updatedAt: stamp }));
  const runs: Run[] = [];
  const uploads: { projectId: string; threadId: string; name: string; bytes: string }[] = [];
  let submissions = 0;
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname !== '/api/health') expect(request.headers().authorization).toBe('Bearer session-secret');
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
        return route.fulfill({ status: 201, json: AttachmentSchema.parse({ ...scope, id: `a${uploads.length}`, ownerId: 'owner',
          name: file.name, mimeType: file.type, size: file.size, sha256: 'a'.repeat(64), createdAt: stamp,
          ...(file.type.startsWith('text/') ? { text: 'Project notes', extraction: 'text' } : { extraction: 'unsupported' }) }) });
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
  });
  await page.goto('/');
  await page.getByLabel('Anywhere bearer token').fill('session-secret');
  await page.getByRole('button', { name: 'Connect to core', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeEnabled();
  return { runs, uploads, get submissions() { return submissions; } };
}
const selected = (page: Page) => page.getByRole('list', { name: 'Selected attachments' });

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
