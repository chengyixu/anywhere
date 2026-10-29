import { expect, test, type Page } from '@playwright/test';
import {
  ResourceSchema, TerminalInputSchema, TerminalOpenInputSchema, TerminalPageSchema, TerminalSessionSchema,
  type Resource, type TerminalFrame, type TerminalOpenInput, type TerminalSession,
} from '../../src/contracts/index.js';

const stamp = '2026-10-15T00:00:00Z';
function resource(id: string, kind: Resource['kind'], extras: Partial<Resource> = {}) {
  return ResourceSchema.parse({ id, kind, name: id, ownerId: 'owner', revision: 1, createdAt: stamp, updatedAt: stamp, ...extras });
}
const frame = (seq: number, text: string, full = seq === 1): TerminalFrame => ({ seq, full, width: 80, height: 24, encoding: 'ansi', bytes: Buffer.from(text).toString('base64') });
const terminalRegion = (page: Page) => page.getByRole('region', { name: 'Native terminal', exact: true });
const screen = (page: Page) => terminalRegion(page).locator('.xterm-rows');

async function boundary(page: Page, options: { capabilities?: string[]; disabledAncestor?: boolean; frames?: TerminalFrame[]; pageError?: boolean; busy?: boolean } = {}) {
  const resources = [
    resource('p1', 'project'), resource('t1', 'thread', { parentId: 'p1' }), resource('t2', 'thread', { parentId: 'p1' }),
    resource('root', 'device', { enabled: !options.disabledAncestor }), resource('device', 'device', { parentId: 'root' }),
    resource('source', 'source', { parentId: 'device', config: { projectId: 'p1', nativeTargetId: 'native-pane' }, capabilities: options.capabilities ?? ['terminal.observe', 'terminal.control'] }),
  ];
  const opens: TerminalOpenInput[] = [];
  const inputs: ReturnType<typeof TerminalInputSchema.parse>[] = [];
  const closes: string[] = [];
  const pages: { after: number; at: number }[] = [];
  const sessions = new Map<string, TerminalSession>();
  const state = { frames: options.frames ?? [frame(1, '\x1b[2J\x1b[H\x1b[31mRED\x1b[0m\r\nBefore')], inputError: false, closeError: false, openDelay: undefined as Promise<void> | undefined, pageDelay: undefined as Promise<void> | undefined };
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname !== '/api/health') expect(request.headers().authorization).toBe('Bearer terminal-test-secret');
    expect(url.href).not.toContain('terminal-test-secret');
    switch (url.pathname) {
      case '/api/me': return route.fulfill({ json: { ownerId: 'owner', subjectId: 'browser', admin: true, projectIds: ['p1'] } });
      case '/api/resources': return route.fulfill({ json: resources });
      case '/api/health': return route.fulfill({ json: { status: 'ok', version: 'test', database: 'ready', agent: 'ready', archive: 'ready', embeddings: 'unconfigured' } });
      case '/api/runs': return route.fulfill({ json: [] });
      case '/api/terminals': {
        const input = TerminalOpenInputSchema.parse(request.postDataJSON());
        expect(request.method()).toBe('POST');
        opens.push(input);
        if (options.busy) return route.fulfill({ status: 409, json: { error: { code: 'TERMINAL_BUSY', message: 'Native target already has a controller' } } });
        const session = TerminalSessionSchema.parse({ ...input, id: `terminal-${opens.length}`, sourceId: 'source', state: 'opening', cursor: 0 });
        sessions.set(session.id, session);
        if (state.openDelay) await state.openDelay;
        return route.fulfill({ json: session });
      }
    }
    const path = /^\/api\/terminals\/([^/]+)(\/input|\/close)?$/.exec(url.pathname);
    if (!path) return route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'Controlled route unavailable' } } });
    const session = sessions.get(path[1]!);
    if (!session) return route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'Terminal not found' } } });
    if (path[2] === '/close') {
      closes.push(session.id);
      if (state.closeError) return route.abort();
      session.state = 'closed';
      return route.fulfill({ json: TerminalSessionSchema.parse(session) });
    }
    if (path[2] === '/input') {
      expect(session.mode).toBe('control');
      inputs.push(TerminalInputSchema.parse(request.postDataJSON()));
      if (state.inputError) return route.abort();
      return route.fulfill({ json: TerminalSessionSchema.parse(session) });
    }
    const after = Number(url.searchParams.get('after'));
    pages.push({ after, at: Date.now() });
    if (state.pageDelay) await state.pageDelay;
    if (options.pageError) return route.fulfill({ status: 403, json: { error: { code: 'TERMINAL_ACCESS_REVOKED', message: 'Terminal access revoked' } } });
    session.state = 'active';
    session.cursor = state.frames.at(-1)?.seq ?? 0;
    const frames = state.frames.filter(value => value.seq > after).slice(0, 1);
    const hasMore = state.frames.some(value => value.seq > (frames.at(-1)?.seq ?? after));
    return route.fulfill({ json: TerminalPageSchema.parse({ session, frames, hasMore }) });
  });
  await page.goto('/');
  await page.getByLabel('Anywhere bearer token').fill('terminal-test-secret');
  await page.getByRole('button', { name: 'Connect to core', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Native terminal', exact: true })).toBeVisible();
  await expect(terminalRegion(page)).toBeVisible();
  return { state, opens, inputs, closes, pages, sessions };
}

async function connect(page: Page, mode: 'observe' | 'control' = 'observe') {
  const region = terminalRegion(page);
  if (mode === 'control') await region.getByLabel('Terminal mode', { exact: true }).selectOption('control');
  await region.getByLabel('Terminal target', { exact: true }).selectOption('source');
  await region.getByRole('button', { name: mode === 'control' ? 'Acquire control' : 'Observe terminal', exact: true }).click();
}

test('Chat opens the terminal dialog read-only and renders ANSI updates without escape text', async ({ page }) => {
  const api = await boundary(page, { frames: [frame(1, '\x1b[2J\x1b[H\x1b[31mRED\x1b[0m\r\nBefore'), frame(2, '\x1b[2;1H\x1b[2KAfter', false)] });
  const region = terminalRegion(page);
  await expect(region.getByLabel('Terminal mode', { exact: true })).toHaveValue('observe');
  await expect(region.getByRole('textbox', { name: 'Terminal input', exact: true })).toBeDisabled();
  await connect(page);
  await expect(screen(page)).toContainText('RED');
  await expect(screen(page)).toContainText('After');
  await expect(screen(page)).not.toContainText('Before');
  expect(await screen(page).innerText()).not.toContain('\x1b');
  expect(api.opens).toHaveLength(1);
  expect(api.opens[0]).toMatchObject({ projectId: 'p1', threadId: 't1', targetId: 'source', mode: 'observe' });
  expect(api.inputs).toEqual([]);
  expect(api.pages.slice(0, 2).map(value => value.after)).toEqual([0, 1]);
  expect(api.pages[1]!.at - api.pages[0]!.at).toBeGreaterThanOrEqual(450);
  await region.getByRole('button', { name: 'Release terminal', exact: true }).click();
  await expect.poll(() => api.closes).toEqual(['terminal-1']);
});

test('control requires explicit acquisition, sends commands once and releases on dialog close', async ({ page }) => {
  const api = await boundary(page);
  await connect(page, 'control');
  const region = terminalRegion(page);
  const input = region.getByRole('textbox', { name: 'Terminal input', exact: true });
  await expect(input).toBeEnabled();
  await input.fill('echo one');
  await region.getByRole('button', { name: 'Send input', exact: true }).click();
  await expect(input).toHaveValue('');
  expect(api.inputs).toHaveLength(1);
  expect(api.inputs[0]).toMatchObject({ text: 'echo one\r' });
  await region.getByRole('button', { name: 'Send Ctrl+C', exact: true }).click();
  await expect(input).toBeEnabled();
  await region.getByRole('button', { name: 'Fit terminal', exact: true }).click();
  await expect(input).toBeEnabled();
  expect(api.inputs).toHaveLength(3);
  expect(api.inputs[1]).toMatchObject({ text: '\x03' });
  expect(api.inputs[2]).toHaveProperty('cols');
  expect(new Set(api.inputs.map(value => value.commandId)).size).toBe(3);
  expect(api.opens[0]!.mode).toBe('control');
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect.poll(() => api.closes).toEqual(['terminal-1']);
  const requestsAfterClose = api.pages.length;
  await page.waitForTimeout(650);
  expect(api.pages).toHaveLength(requestsAfterClose);
});

test('uncertain input closes control and is never replayed', async ({ page }) => {
  const api = await boundary(page);
  await connect(page, 'control');
  const region = terminalRegion(page);
  const input = region.getByRole('textbox', { name: 'Terminal input', exact: true });
  await expect(input).toBeEnabled();
  api.state.inputError = true;
  await input.fill('run-once');
  await region.getByRole('button', { name: 'Send input', exact: true }).click();
  await expect(region.getByRole('alert')).toContainText('No input was retried');
  await expect(input).toHaveValue('run-once');
  await expect(input).toBeDisabled();
  await expect.poll(() => api.closes).toEqual(['terminal-1']);
  await page.waitForTimeout(650);
  expect(api.inputs).toHaveLength(1);
});

for (const [name, frames] of [
  ['initial delta', [frame(1, 'INCOMPLETE', false)]],
  ['initial gap', [frame(2, 'INCOMPLETE', true)]],
  ['later gap', [frame(1, 'VALID'), frame(3, 'INCOMPLETE', false)]],
] as const) {
  test(`${name} stops polling and releases the session`, async ({ page }) => {
    const api = await boundary(page, { frames: [...frames] });
    await connect(page);
    await expect(terminalRegion(page).getByRole('alert')).toContainText('TERMINAL_FRAME_GAP');
    await expect(screen(page)).not.toContainText('INCOMPLETE');
    await expect.poll(() => api.closes).toEqual(['terminal-1']);
    const count = api.pages.length;
    await page.waitForTimeout(600);
    expect(api.pages).toHaveLength(count);
  });
}

test('stream denial shows the structured error and releases without automatic retries', async ({ page }) => {
  const api = await boundary(page, { pageError: true });
  await connect(page, 'control');
  await expect(terminalRegion(page).getByRole('alert')).toContainText('TERMINAL_ACCESS_REVOKED');
  await expect.poll(() => api.closes).toEqual(['terminal-1']);
  await expect(terminalRegion(page).getByRole('textbox', { name: 'Terminal input', exact: true })).toBeDisabled();
  await page.waitForTimeout(650);
  expect(api.pages).toHaveLength(1);
});

test('late terminal acquisition is released after closing the dialog', async ({ page }) => {
  const api = await boundary(page);
  let resolve!: () => void;
  api.state.openDelay = new Promise<void>(done => { resolve = done; });
  await connect(page, 'control');
  await expect.poll(() => api.opens.length).toBe(1);
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  resolve();
  await expect.poll(() => api.closes).toEqual(['terminal-1']);
  expect(api.pages).toEqual([]);
  expect(api.inputs).toEqual([]);
});

test('thread navigation after release opens a clean observation view', async ({ page }) => {
  const api = await boundary(page);
  await connect(page, 'control');
  await expect(screen(page)).toContainText('RED');
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.getByLabel('Thread', { exact: true }).selectOption('t2');
  await expect.poll(() => api.closes).toEqual(['terminal-1']);
  await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
  await expect(terminalRegion(page).getByLabel('Terminal mode', { exact: true })).toHaveValue('observe');
  await expect(screen(page)).not.toContainText('RED');
  expect(api.opens).toHaveLength(1);
});

test('OSC clipboard, title, hyperlink and device queries cannot trigger browser or input side effects', async ({ page }) => {
  const payload = '\x1b]52;c;c2VjcmV0\x07\x1b]2;REMOTE TITLE\x07\x1b]8;;https://untrusted.invalid/\x07REMOTE LINK\x1b]8;;\x07\x1b[6n';
  await page.addInitScript(() => {
    Object.assign(window, { terminalSideEffects: [] });
    const record = (kind: string) => (window as unknown as { terminalSideEffects: string[] }).terminalSideEffects.push(kind);
    window.open = () => { record('open'); return null; };
    window.confirm = () => { record('confirm'); return false; };
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { record('clipboard'); }, readText: async () => { record('clipboard-read'); return ''; } }, configurable: true });
  });
  const api = await boundary(page, { frames: [frame(1, `SAFE ${payload}`)] });
  const title = await page.title();
  await connect(page, 'control');
  await expect(screen(page)).toContainText('REMOTE LINK');
  await screen(page).getByText('REMOTE LINK', { exact: false }).click({ modifiers: ['Control'] });
  expect(await page.title()).toBe(title);
  expect(await page.evaluate(() => (window as unknown as { terminalSideEffects: string[] }).terminalSideEffects)).toEqual([]);
  expect(api.inputs).toEqual([]);
  await expect(terminalRegion(page).locator('a')).toHaveCount(0);
});

test('all known ancestors must be enabled and control capability is explicit', async ({ page }) => {
  const api = await boundary(page, { disabledAncestor: true });
  const region = terminalRegion(page);
  await expect(region.getByLabel('Terminal target', { exact: true }).locator('option')).toHaveCount(1);
  await expect(region.getByRole('button', { name: 'Observe terminal', exact: true })).toBeDisabled();
  await region.getByLabel('Terminal mode', { exact: true }).selectOption('control');
  await expect(region.getByRole('button', { name: 'Acquire control', exact: true })).toBeDisabled();
  expect(api.opens).toEqual([]);
});

test('observation capability does not imply control and terminal stays within phone width', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  const api = await boundary(page, { capabilities: ['terminal.observe'] });
  const region = terminalRegion(page);
  await region.getByLabel('Terminal mode', { exact: true }).selectOption('control');
  await expect(region.getByRole('button', { name: 'Acquire control', exact: true })).toBeDisabled();
  await region.getByLabel('Terminal mode', { exact: true }).selectOption('observe');
  await connect(page);
  await expect(screen(page)).toContainText('RED');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await region.evaluate(node => node.getBoundingClientRect().right <= innerWidth)).toBe(true);
  expect(api.inputs).toEqual([]);
});

test('an existing controller is never taken over or retried', async ({ page }) => {
  const api = await boundary(page, { busy: true });
  await connect(page, 'control');
  await expect(terminalRegion(page).getByRole('alert')).toContainText('TERMINAL_BUSY');
  await page.waitForTimeout(650);
  expect(api.opens).toHaveLength(1);
  expect(api.pages).toEqual([]);
  expect(api.inputs).toEqual([]);
  expect(api.closes).toEqual([]);
  expect(Object.keys(api.opens[0]!)).not.toContain('takeover');
});

test('unconfirmed release reports unknown state and does not retry', async ({ page }) => {
  const api = await boundary(page);
  await connect(page, 'control');
  await expect(screen(page)).toContainText('RED');
  api.state.closeError = true;
  await terminalRegion(page).getByRole('button', { name: 'Release terminal', exact: true }).click();
  await expect(terminalRegion(page).getByRole('alert')).toContainText('Release could not be confirmed');
  await expect(terminalRegion(page).getByRole('status')).toContainText('unknown');
  await expect(terminalRegion(page).getByRole('textbox', { name: 'Terminal input', exact: true })).toBeDisabled();
  await page.waitForTimeout(650);
  expect(api.closes).toEqual(['terminal-1']);
});

test('closing during a frame request aborts polling and ignores its late bytes', async ({ page }) => {
  const api = await boundary(page);
  let resolve!: () => void;
  api.state.pageDelay = new Promise<void>(done => { resolve = done; });
  await connect(page);
  await expect.poll(() => api.pages.length).toBe(1);
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect.poll(() => api.closes).toEqual(['terminal-1']);
  resolve();
  await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
  await expect(screen(page)).not.toContainText('RED');
  await page.waitForTimeout(650);
  expect(api.pages).toHaveLength(1);
});
