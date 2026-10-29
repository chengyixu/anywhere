import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { runCli } from './main.js';
import { AnywhereApiError, AnywhereClient } from '../client/index.js';

const inventory = { sessions: [{ agent: 'pi', id: 'existing-gateway', key: 'pi:existing-gateway', source: 'gateway', recording: false, retainedTextBytes: 0 }], limit: 5000, possiblyTruncated: true };

test('history CLI and shared client preserve inventory limitations; sessions are ingested automatically so adoption no longer exists', async () => {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let responseOverride: unknown;
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer history-cli-token');
    let text = ''; for await (const chunk of req) text += chunk;
    requests.push({ method: req.method!, path: req.url!, body: text ? JSON.parse(text) : undefined });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(responseOverride ?? inventory));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const env = { ANYWHERE_URL: `http://127.0.0.1:${address.port}`, ANYWHERE_TOKEN: 'history-cli-token' };
  const output: unknown[] = []; const errors: unknown[] = [];
  const options = { env, stdout: (text: string) => output.push(JSON.parse(text)), stderr: (text: string) => errors.push(JSON.parse(text)) };
  try {
    assert.equal(await runCli(['history', 'list', '--json'], options), 0, JSON.stringify(errors));
    assert.deepEqual(output.at(-1), inventory);
    assert.deepEqual(requests, [{ method: 'GET', path: '/api/history', body: undefined }]);
    assert.equal(await runCli(['history', 'adopt', '--source', 'source', '--thread', 'thread', '--agent', 'pi', '--session', 'existing-gateway'], options), 1);
    assert.equal(requests.length, 1, 'the removed adoption command never reaches the API');
    const client = new AnywhereClient({ baseUrl: env.ANYWHERE_URL, token: env.ANYWHERE_TOKEN });
    responseOverride = { ...inventory, sessions: [{ ...inventory.sessions[0], key: 'pi:different' }] };
    await assert.rejects(client.historyInventory(), (error: unknown) => error instanceof AnywhereApiError && error.code === 'invalid_response');
    assert.equal('adoptHistory' in client, false);assert.equal('bindSession' in client, false);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
