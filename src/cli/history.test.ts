import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { runCli } from './main.js';
import { AnywhereApiError, AnywhereClient } from '../client/index.js';

const inventory = { sessions: [{ agent: 'pi', id: 'existing-gateway', key: 'pi:existing-gateway', source: 'gateway', recording: false, retainedTextBytes: 0 }], limit: 5000, possiblyTruncated: true };
const input = { sourceId: 'source', projectId: 'project', threadId: 'thread', agent: 'pi', sessionId: 'existing-gateway' };
const result = { binding: { id: 'binding', ownerId: 'owner', sourceId: 'source', projectId: 'project', threadId: 'thread', agent: 'pi', nativeSessionId: 'existing-gateway', gatewaySessionId: 'existing-gateway', createdAt: '2026-10-16T00:00:00.000Z' }, sync: { imported: 0, bindings: 1, errors: ['binding: retained text is unavailable'] } };

test('history CLI and shared client preserve inventory limitations and send exact existing adoption identity once', async () => {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let responseOverride: unknown;
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer history-cli-token');
    let text = ''; for await (const chunk of req) text += chunk;
    requests.push({ method: req.method!, path: req.url!, body: text ? JSON.parse(text) : undefined });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(responseOverride ?? (req.method === 'GET' ? inventory : result)));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const env = { ANYWHERE_URL: `http://127.0.0.1:${address.port}`, ANYWHERE_TOKEN: 'history-cli-token' };
  const output: unknown[] = []; const errors: unknown[] = [];
  const options = { env, stdout: (text: string) => output.push(JSON.parse(text)), stderr: (text: string) => errors.push(JSON.parse(text)) };
  try {
    assert.equal(await runCli(['history', 'list', '--json'], options), 0, JSON.stringify(errors));
    assert.deepEqual(output.at(-1), inventory);
    assert.equal(await runCli(['history', 'adopt', '--source', 'source', '--project', 'project', '--thread', 'thread', '--agent', 'pi', '--session', 'existing-gateway', '--json'], options), 0, JSON.stringify(errors));
    assert.deepEqual(output.at(-1), result);
    assert.deepEqual(requests, [{ method: 'GET', path: '/api/history', body: undefined }, { method: 'POST', path: '/api/history/adopt', body: input }]);
    assert.equal(await runCli(['history', 'adopt', '--source', 'source'], options), 1);
    assert.equal(await runCli(['history', 'adopt', '--source', 'source', '--project', 'project', '--thread', 'thread', '--agent', 'pi', '--session', 'existing-gateway', '--gateway-session', 'replacement'], options), 1);
    assert.equal(requests.length, 2, 'invalid or replacement identity controls never reach the API');
    const client = new AnywhereClient({ baseUrl: env.ANYWHERE_URL, token: env.ANYWHERE_TOKEN });
    responseOverride = { ...inventory, sessions: [{ ...inventory.sessions[0], key: 'pi:different' }] };
    await assert.rejects(client.historyInventory(), (error: unknown) => error instanceof AnywhereApiError && error.code === 'invalid_response');
    responseOverride = { binding: result.binding, sync: { imported: -1, bindings: 1, errors: [] } };
    await assert.rejects(client.adoptHistory(input), (error: unknown) => error instanceof AnywhereApiError && error.code === 'invalid_response');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
