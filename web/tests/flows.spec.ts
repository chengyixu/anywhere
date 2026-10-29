import { expect, test, type Page } from '@playwright/test';
import {
  ResourceSchema,
  RunSchema,
  ContextItemSchema,
  type Resource,
  type Run,
} from '../../src/contracts/index.js';

const stamp = '2026-10-14T12:00:00.000Z';
function resource(
  id: string,
  kind: Resource['kind'],
  name: string,
  extras: Partial<Resource> = {},
) {
  return ResourceSchema.parse({
    id,
    kind,
    name,
    ownerId: 'owner',
    revision: 1,
    createdAt: stamp,
    updatedAt: stamp,
    ...extras,
  });
}
async function boundary(page: Page, empty = false) {
  const resources = empty
    ? []
    : [
        resource('t1', 'thread', 'Plan'),
        resource('s1', 'source', 'Home Pi', {
          config: { nativeTargetId: 'pane-home' },
          capabilities: ['runtime.prompt', 'terminal.attach'],
        }),
      ];
  const runs: Run[] = [];
  const bindings: unknown[] = [
    {
      id: 'b1',
      ownerId: 'owner',
      sourceId: 's1',
      threadId: 't1',
      agent: 'pi',
      nativeSessionId: 'native-studio',
      gatewaySessionId: 'gateway-ingested',
      createdAt: stamp,
    },
  ];
  const socialBindings: unknown[] = [];
  const tokens: unknown[] = [];
  let syncs = 0;
  let submissions = 0;
  let lastInput: unknown;
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path !== '/api/health')
      expect(request.headers()['authorization']).toBe('Bearer session-secret');
    if (path.endsWith('/events'))
      return route.fulfill({
        status: 503,
        json: {
          error: {
            code: 'stream_unavailable',
            message: 'Polling only in this controlled test',
          },
        },
      });
    if (path === '/api/health')
      return route.fulfill({
        json: {
          status: 'ok',
          version: 'test',
          database: 'ready',
          agent: 'ready',
          archive: 'ready',
          embeddings: 'unconfigured',
        },
      });
    if (path === '/api/me')
      return route.fulfill({
        json: {
          ownerId: 'owner',
          subjectId: 'browser',
          admin: true,
        },
      });
    if (path === '/api/resources' && request.method() === 'GET')
      return route.fulfill({ json: resources });
    if (path === '/api/resources' && request.method() === 'POST') {
      const data = request.postDataJSON();
      const item = resource(
        `created-${resources.length}`,
        data.kind,
        data.name,
        data,
      );
      resources.push(item);
      return route.fulfill({ status: 201, json: item });
    }
    if (path.startsWith('/api/resources/') && request.method() === 'PATCH') {
      const index = resources.findIndex((r) => r.id === path.split('/').at(-1));
      const previous = resources[index]!;
      const data = request.postDataJSON();
      expect(data.revision).toBe(previous.revision);
      resources[index] = {
        ...previous,
        ...data.patch,
        revision: previous.revision + 1,
      };
      return route.fulfill({ json: resources[index] });
    }
    if (path.startsWith('/api/resources/') && request.method() === 'DELETE') {
      resources.splice(
        resources.findIndex((r) => r.id === path.split('/').at(-1)),
        1,
      );
      return route.fulfill({ json: { ok: true } });
    }
    if (path === '/api/bindings' && request.method() === 'GET')
      return route.fulfill({ json: bindings });
    if (path === '/api/archive/sync') {
      syncs++;
      return route.fulfill({
        json: {
          imported: 3,
          bindings: 1,
          errors: ['One archive is incomplete.'],
        },
      });
    }
    if (path === '/api/socials/bindings') {
      socialBindings.push(request.postDataJSON());
      const value = resource('social-binding', 'social', 'Bound conversation', {
        parentId: request.postDataJSON().connectionId,
        config: request.postDataJSON(),
      });
      resources.push(value);
      return route.fulfill({ status: 201, json: value });
    }
    if (path === '/api/tokens') {
      tokens.push(request.postDataJSON());
      return route.fulfill({
        status: 201,
        json: { id: 'issued-token', token: 'scoped-' + 's'.repeat(40) },
      });
    }
    if (path.startsWith('/api/tokens/'))
      return route.fulfill({ json: { ok: true } });
    if (path === '/api/runs' && request.method() === 'GET')
      return route.fulfill({
        json: runs.filter(
          (r) => r.threadId === url.searchParams.get('threadId'),
        ),
      });
    if (path === '/api/runs' && request.method() === 'POST') {
      submissions++;
      lastInput = request.postDataJSON();
      const value = RunSchema.parse({
        ...request.postDataJSON(),
        id: `r${submissions}`,
        ownerId: 'owner',
        output: '',
        state: 'running',
        createdAt: stamp,
        updatedAt: stamp,
      });
      runs.push(value);
      return route.fulfill({ status: 202, json: value });
    }
    if (path.startsWith('/api/runs/')) {
      const value = runs.find((r) => r.id === path.split('/')[3])!;
      value.state = 'completed';
      value.output = 'The plan is stored and ready.';
      return route.fulfill({ json: value });
    }
    if (path === '/api/context/search') {
      const item = ContextItemSchema.parse({
        id: 'c1',
        ownerId: 'owner',
        threadId: 't1',
        sourceId: 's1',
        nativeSessionId: 'native1',
        archiveId: 'archive1',
        role: 'user',
        text: 'Original thought',
        occurredAt: stamp,
        sequence: 1,
        cut: true,
        metadata: {},
      });
      return route.fulfill({
        json: {
          hits: [{ item, score: 1, methods: ['lexical'] }],
          semantic: 'unavailable',
          notice: 'Gemma is not configured.',
        },
      });
    }
    if (path === '/api/context/c1')
      return route.fulfill({
        json: [
          ContextItemSchema.parse({
            id: 'c1',
            ownerId: 'owner',
            threadId: 't1',
            sourceId: 's1',
            nativeSessionId: 'native1',
            archiveId: 'archive1',
            role: 'user',
            text: 'Original thought',
            occurredAt: stamp,
            sequence: 1,
            cut: true,
            metadata: { retention: 'partial' },
          }),
        ],
      });
    return route.fulfill({
      status: 404,
      json: {
        error: {
          code: 'not_found',
          message: 'Controlled API route is unavailable',
        },
      },
    });
  });
  return {
    resources,
    runs,
    bindings,
    socialBindings,
    tokens,
    get syncs() {
      return syncs;
    },
    get submissions() {
      return submissions;
    },
    get lastInput() {
      return lastInput;
    },
  };
}
async function connect(page: Page) {
  await page.goto('/');
  await page.getByLabel('Anywhere bearer token').fill('session-secret');
  await page
    .getByRole('button', { name: 'Connect to core', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: 'Chat', exact: true }),
  ).toBeVisible();
}

test('explicit runtime target, durable recovery, and session-only auth on a phone', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const api = await boundary(page);
  await connect(page);
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await page.getByLabel('Message').fill('Review the plan');
  await expect(
    page.getByRole('button', { name: 'Send message' }),
  ).toBeEnabled();
  await page.getByLabel('Runtime target').selectOption('s1');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(
    page.getByText('The plan is stored and ready.', { exact: true }),
  ).toBeVisible();
  expect(api.lastInput).toMatchObject({
    threadId: 't1',
    mode: 'work',
    targetId: 's1',
  });
  expect(api.lastInput).not.toHaveProperty('projectId');
  expect(api.submissions).toBe(1);
  await page.getByRole('button', { name: 'Context', exact: true }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(
    page.getByText('The plan is stored and ready.', { exact: true }),
  ).toBeVisible();
  expect(api.submissions).toBe(1);
  expect(
    await page.evaluate(() => ({
      local: JSON.stringify(localStorage),
      session: JSON.stringify(sessionStorage),
    })),
  ).toEqual({ local: '{}', session: '{}' });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.reload();
  await expect(page.getByLabel('Anywhere bearer token')).toHaveValue('');
});

test('Work uses hosted Pi with no registered native runtime and Discuss never carries its target', async ({ page }) => {
  const api = await boundary(page);
  api.resources.splice(api.resources.findIndex(value => value.id === 's1'), 1);
  await connect(page);
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await expect(page.getByLabel('Runtime target')).toHaveValue('');
  await expect(page.getByRole('option', { name: 'Hosted Pi (cloud default)', exact: true })).toHaveCount(1);
  await page.getByLabel('Message').fill('Execute the idea from core memory');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('The plan is stored and ready.', { exact: true })).toBeVisible();
  expect(api.lastInput).toMatchObject({ threadId: 't1', mode: 'work' });
  expect(api.lastInput).not.toHaveProperty('targetId');
  await expect(page.locator('.assistant-message strong')).toHaveText('Hosted Pi');
  await page.getByRole('button', { name: 'Attach', exact: true }).click();
  await page.getByLabel('Message').fill('Attach requires a native target');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
  await page.getByRole('button', { name: 'Discuss', exact: true }).click();
  await expect(page.getByLabel('Runtime target')).toHaveCount(0);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect.poll(() => api.submissions).toBe(2);
  expect(api.lastInput).toMatchObject({ mode: 'discuss' });
  expect(api.lastInput).not.toHaveProperty('targetId');
});

test('returning from an optional native target to hosted Pi removes the target from Work requests', async ({ page }) => {
  const api = await boundary(page);
  await connect(page);
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await page.getByLabel('Runtime target').selectOption('s1');
  await page.getByLabel('Runtime target').selectOption('');
  await page.getByLabel('Message').fill('Execute in the cloud');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect.poll(() => api.submissions).toBe(1);
  expect(api.lastInput).toMatchObject({ mode: 'work' });
  expect(api.lastInput).not.toHaveProperty('targetId');
});

test('context fetch shows original provenance, truncation, and semantic unavailability', async ({
  page,
}) => {
  await boundary(page);
  await connect(page);
  await page.getByRole('button', { name: 'Context', exact: true }).click();
  await page.getByLabel('Search context').fill('thought');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText('Gemma is not configured.')).toBeVisible();
  await page.getByRole('button', { name: 'Fetch original' }).click();
  const original = page.getByRole('region', { name: 'Original evidence' });
  await expect(original.getByText('archive1', { exact: true })).toBeVisible();
  await expect(
    original.getByText('Truncated original', { exact: true }),
  ).toBeVisible();
  await expect(
    original.getByText('Original thought', { exact: true }),
  ).toBeVisible();
});

test('resource create, edit with revision, disable, and remove use real CRUD actions', async ({
  page,
}) => {
  const api = await boundary(page);
  await connect(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  await page.getByRole('button', { name: 'Add device' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Studio Mac');
  await page.getByLabel('Configuration JSON').fill('{"platform":"macos"}');
  await page.getByRole('button', { name: 'Save device' }).click();
  await expect(page.getByText('Studio Mac', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit Studio Mac' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Office Mac');
  await page.getByLabel('Enabled', { exact: true }).uncheck();
  await page.getByRole('button', { name: 'Save device' }).click();
  await expect(page.getByText('Office Mac', { exact: true })).toBeVisible();
  expect(api.resources.find((r) => r.name === 'Office Mac')?.enabled).toBe(
    false,
  );
  await page.getByRole('button', { name: 'Remove Office Mac' }).click();
  await page.getByRole('button', { name: 'Confirm removal' }).click();
  await expect(page.getByText('Office Mac', { exact: true })).toHaveCount(0);
});

test('source enrollment, ingested sessions, archive sync, social routing, and token issue are actionable', async ({
  page,
}) => {
  const api = await boundary(page);
  await connect(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Sources', exact: true }).click();
  await page.getByRole('button', { name: 'Add source', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('Studio Pi');
  await page
    .getByLabel('Configuration JSON')
    .fill('{"nativeTargetId":"pane-7"}');
  await page.getByLabel('Capabilities').fill('runtime.prompt, context.fetch');
  await page.getByRole('button', { name: 'Save source' }).click();
  expect(api.resources.find((r) => r.name === 'Studio Pi')).toMatchObject({
    config: { nativeTargetId: 'pane-7' },
    capabilities: ['runtime.prompt', 'context.fetch'],
  });
  await page.getByRole('button', { name: 'Edit Studio Pi' }).click();
  await expect(
    page.getByLabel('Native target ID', { exact: true }),
  ).toHaveValue('pane-7');
  await page.getByLabel('Native target ID', { exact: true }).fill('pane-9');
  await page.getByRole('button', { name: 'Save source' }).click();
  expect(
    api.resources.find((r) => r.name === 'Studio Pi')?.config.nativeTargetId,
  ).toBe('pane-9');
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(page.getByText('pi / native-studio', { exact: true })).toBeVisible();
  await expect(page.getByText('Plan · Home Pi', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Gateway session ID')).toHaveValue('gateway-ingested');
  await expect(page.getByRole('button', { name: 'Bind session' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sync archive', exact: true }).click();
  await expect(page.getByText('One archive is incomplete.')).toBeVisible();
  expect(api.syncs).toBe(1);
  await page.getByRole('button', { name: 'Socials', exact: true }).click();
  await page.getByRole('button', { name: 'Add social', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('Telegram work');
  await page
    .getByLabel('Configuration JSON')
    .fill('{"platform":"telegram","credentialRef":"TELEGRAM_WORK_TOKEN"}');
  await page.getByRole('button', { name: 'Save social' }).click();
  await page
    .getByLabel('Social connection')
    .selectOption({ label: 'Telegram work' });
  await page.getByLabel('Sender ID').fill('sender-4');
  await page.getByLabel('Chat ID').fill('chat-8');
  await page
    .getByRole('button', { name: 'Bind conversation', exact: true })
    .click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Conversation bound' }),
  ).toBeVisible();
  expect(api.socialBindings[0]).toMatchObject({
    senderId: 'sender-4',
    chatId: 'chat-8',
    threadId: 't1',
  });
  expect(api.socialBindings[0]).not.toHaveProperty('projectId');
  await page.getByRole('button', { name: 'Access', exact: true }).click();
  await page.getByLabel('Token label').fill('Phone');
  await page.getByLabel('Subject ID').fill('phone-1');
  await page.getByRole('button', { name: 'Issue token', exact: true }).click();
  await expect(page.getByLabel('Issued bearer token')).toHaveValue(
    'scoped-' + 's'.repeat(40),
  );
  expect(api.tokens).toEqual([{ subjectId: 'phone-1', label: 'Phone' }]);
  await expect(page.getByText('Allowed projects')).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Dismiss token', exact: true })
    .click();
  await expect(page.getByLabel('Issued bearer token')).toHaveCount(0);
});

test('invalid auth, malformed settings, and ambiguous run acceptance show recoverable errors', async ({
  page,
}) => {
  const api = await boundary(page);
  await connect(page);
  await page.route('**/api/runs', async (route) => {
    if (route.request().method() === 'POST') return route.abort();
    return route.fallback();
  });
  await page.getByLabel('Message').fill('Do this once');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: 'Submission could not be confirmed' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Send message' }),
  ).toBeDisabled();
  await page
    .getByRole('button', { name: 'Check acceptance', exact: true })
    .click();
  expect(api.submissions).toBe(0);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  await page.getByRole('button', { name: 'Add device' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Invalid config');
  await page.getByLabel('Configuration JSON').fill('{broken');
  await page.getByRole('button', { name: 'Save device' }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'valid JSON object' }),
  ).toBeVisible();
  expect(api.resources.some((r) => r.name === 'Invalid config')).toBe(false);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await page.route('**/api/me', (route) =>
    route.fulfill({
      status: 401,
      json: { error: { code: 'unauthorized', message: 'Token was revoked' } },
    }),
  );
  await page.getByLabel('Anywhere bearer token').fill('bad-token');
  await page
    .getByRole('button', { name: 'Connect to core', exact: true })
    .click();
  await expect(page.getByRole('alert')).toContainText('Token was revoked');
});

test('runtime selection respects workspace sources and required native targets', async ({
  page,
}) => {
  const api = await boundary(page);
  api.resources.push(
    resource('no-route', 'source', 'Incomplete runtime', {
      capabilities: ['runtime.prompt'],
    }),
  );
  api.resources.push(
    resource('workspace', 'workspace', 'Working copy', {
      parentId: 's1',
      config: { sourceId: 's1', nativeTargetId: 'workspace-native' },
    }),
  );
  await connect(page);
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  const target = page.getByLabel('Runtime target');
  await expect(target.locator('option[value="no-route"]')).toHaveCount(0);
  await expect(target.locator('option[value="workspace"]')).toHaveCount(1);
  await target.selectOption('workspace');
  await page.getByLabel('Message', { exact: true }).fill('Work in this copy');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(
    page.getByText('The plan is stored and ready.', { exact: true }),
  ).toBeVisible();
  expect(api.lastInput).toMatchObject({ targetId: 'workspace', mode: 'work' });
});

test('uncertain submission remains blocked across page and thread navigation', async ({
  page,
}) => {
  const api = await boundary(page);
  api.resources.push(resource('t2', 'thread', 'Separate idea'));
  await connect(page);
  await page.route('**/api/runs', async (route) =>
    route.request().method() === 'POST' ? route.abort() : route.fallback(),
  );
  await page.getByLabel('Message', { exact: true }).fill('Do not repeat this');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(
    page.getByRole('button', { name: 'Check acceptance' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Context', exact: true }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Check acceptance' }),
  ).toBeVisible();
  await page.getByLabel('Thread', { exact: true }).selectOption('t2');
  await page.getByLabel('Thread', { exact: true }).selectOption('t1');
  await expect(
    page.getByRole('button', { name: 'Check acceptance' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Send message' }),
  ).toBeDisabled();
});

test('run cancellation reports stored state and lost acknowledgments recover without dispatching twice', async ({
  page,
}) => {
  const api = await boundary(page);
  await connect(page);
  let cancellations = 0;
  await page.route('**/api/runs/*', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/')[3];
    return route.fulfill({ json: api.runs.find((value) => value.id === id) });
  });
  await page.route('**/api/runs/*/cancel', async (route) => {
    cancellations++;
    const value = api.runs.find(
      (value) =>
        value.id === new URL(route.request().url()).pathname.split('/')[3],
    )!;
    value.state = 'cancelled';
    return route.fulfill({ json: value });
  });
  await page
    .getByLabel('Message', { exact: true })
    .fill('Cancelable conversation');
  await page.getByRole('button', { name: 'Send message' }).click();
  await page.getByRole('button', { name: 'Cancel run', exact: true }).click();
  await expect(page.getByText('cancelled', { exact: true })).toBeVisible();
  expect(cancellations).toBe(1);
  await page.route('**/api/runs', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    api.runs.push(
      RunSchema.parse({
        ...route.request().postDataJSON(),
        id: 'lost-ack',
        ownerId: 'owner',
        output: 'Accepted before disconnect',
        state: 'completed',
        createdAt: stamp,
        updatedAt: stamp,
      }),
    );
    return route.abort();
  });
  await page.getByLabel('Message', { exact: true }).fill('Recover acceptance');
  await page.getByRole('button', { name: 'Send message' }).click();
  await page
    .getByRole('button', { name: 'Check acceptance', exact: true })
    .click();
  await expect(
    page.getByText('Accepted before disconnect', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Check acceptance', exact: true }),
  ).toHaveCount(0);
  expect(
    api.runs.filter((value) => value.input === 'Recover acceptance'),
  ).toHaveLength(1);
});

test('a disabled parent device cannot be selected for new runtime work', async ({
  page,
}) => {
  const api = await boundary(page);
  api.resources.push(
    resource('offline-device', 'device', 'Disabled Mac', { enabled: false }),
  );
  const source = api.resources.find((value) => value.id === 's1')!;
  source.parentId = 'offline-device';
  await connect(page);
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await expect(
    page.getByLabel('Runtime target').locator('option[value="s1"]'),
  ).toHaveCount(0);
});

test('both themes reflow and native dialogs support keyboard focus and escape', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await boundary(page);
  await connect(page);
  await page.screenshot({
    path: 'web/test-results/anywhere-dark.png',
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  const add = page.getByRole('button', { name: 'Add device' });
  await add.click();
  await expect(page.getByLabel('Name', { exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(add).toBeFocused();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({
    path: 'web/test-results/anywhere-light.png',
    fullPage: true,
  });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
  await page.screenshot({
    path: 'web/test-results/anywhere-phone.png',
    fullPage: true,
  });
});

test('threads are listed directly, most recently updated first, with no project selector', async ({
  page,
}) => {
  const api = await boundary(page);
  api.resources.push(
    resource('t-old', 'thread', 'Old idea', {
      updatedAt: '2026-10-01T00:00:00.000Z',
    }),
    resource('t-new', 'thread', 'Newest idea', {
      updatedAt: '2026-10-20T00:00:00.000Z',
    }),
  );
  await connect(page);
  const thread = page.getByLabel('Thread', { exact: true });
  await expect(thread).toHaveValue('t-new');
  expect(
    await thread.locator('option:not(:disabled)').allTextContents(),
  ).toEqual(['Newest idea', 'Plan', 'Old idea']);
  await expect(page.getByLabel('Project')).toHaveCount(0);
  await expect(page.getByText('Create project')).toHaveCount(0);
  await expect(page.getByText('Current thread')).toBeVisible();
});

test('empty authorized account can create its first thread without demo records', async ({
  page,
}) => {
  await boundary(page, true);
  await connect(page);
  await expect(
    page.getByText('Give this idea a thread', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'New thread', exact: true }).click();
  await page.getByLabel('Thread name').fill('First idea');
  await expect(page.getByLabel('Parent resource')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save thread', exact: true }).click();
  await expect(page.getByLabel('Thread', { exact: true })).toContainText(
    'First idea',
  );
  await expect(page.getByLabel('Message')).toBeEnabled();
});
