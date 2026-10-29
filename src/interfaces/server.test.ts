import assert from 'node:assert/strict';
import { test } from 'node:test';

const baseEnv = { ANYWHERE_DATABASE_URL: 'postgresql://user:pass@localhost/anywhere', ANYWHERE_HOST: '127.0.0.1', ANYWHERE_PORT: '3456' };
test('server startup config owner identity comes only from a successfully persisted admin principal', async () => {
  const { readServerConfig } = await import('./server.js');
  const config=readServerConfig({...baseEnv,ANYWHERE_OWNER_ID:'owner'});
  assert.equal(config.bootstrap,undefined);
});

test('server config rejects incomplete credentials, implicit bootstrap and invalid origins without reading ambient provider env', async () => {
  const { readServerConfig } = await import('./server.js');
  assert.throws(() => readServerConfig({}), { code: 'SERVER_UNCONFIGURED' });
  const config = readServerConfig({ ...baseEnv, OPENAI_API_KEY: 'ambient-vendor', ANTHROPIC_API_KEY: 'ambient-vendor' });
  assert.equal(config.agent, undefined); assert.equal(config.archive, undefined); assert.equal(config.embeddings, undefined); assert.equal(config.bootstrap, undefined);
  assert.equal(config.host, '127.0.0.1'); assert.equal(config.port, 3456);
  assert.throws(() => readServerConfig({ ...baseEnv, MAGPIE_API_URL: 'https://gateway.test/v1' }), { code: 'SERVER_UNCONFIGURED' });
  assert.throws(() => readServerConfig({ ...baseEnv, ANYWHERE_BOOTSTRAP_TOKEN: 'x'.repeat(32) }), { code: 'SERVER_UNCONFIGURED' });
  assert.throws(() => readServerConfig({ ...baseEnv, ANYWHERE_ALLOWED_ORIGINS: '*' }), { code: 'INVALID_CONFIG' });
  const full = readServerConfig({ ...baseEnv, MAGPIE_API_URL: 'https://gateway.test/v1', MAGPIE_API_KEY: 'protected', MAGPIE_MODEL: 'selected', ANYWHERE_STATE_DIR: '/explicit/state', ANYWHERE_BOOTSTRAP_TOKEN: 'x'.repeat(32), ANYWHERE_OWNER_ID: 'owner', ANYWHERE_ALLOWED_ORIGINS: 'https://one.test,http://localhost:5173', GEMMA_EMBEDDINGS_URL: 'https://embeddings.test/v1/embeddings', GEMMA_MODEL: 'embeddinggemma-pinned', GEMMA_DIMENSIONS: '768', GEMMA_API_KEY: 'protected-embedding' });
  assert.equal(full.agent?.model, 'selected'); assert.equal(full.agent?.sessionDir, '/explicit/state/pi-sessions'); assert.equal(full.bootstrap?.principal.admin, true);
  assert.equal(full.embeddings?.model, 'embeddinggemma-pinned'); assert.equal(full.embeddings?.dimensions, 768);
  const blankOptional = readServerConfig({ ...baseEnv, MAGPIE_API_URL: '', MAGPIE_API_KEY: '', MAGPIE_MODEL: '', MAGPIE_ADMIN_URL: '', MAGPIE_ADMIN_KEY: '', GEMMA_EMBEDDINGS_URL: '', GEMMA_MODEL: '', GEMMA_DIMENSIONS: '768', GEMMA_API_KEY: '' });
  assert.equal(blankOptional.agent, undefined); assert.equal(blankOptional.embeddings, undefined);
  assert.deepEqual(full.corsOrigins, ['https://one.test', 'http://localhost:5173']);
});

test('server selects one explicit read-only archive transport and validates its SSH target',async()=>{
  const{readServerConfig}=await import('./server.js');
  const ssh=readServerConfig({...baseEnv,MAGPIE_ARCHIVE_SSH_HOST:'your-host'});
  assert.deepEqual(ssh.archiveSsh,{host:'your-host',container:'magpie-prod'});
  assert.throws(()=>readServerConfig({...baseEnv,MAGPIE_ARCHIVE_SSH_HOST:'bad;command'}),{code:'INVALID_CONFIG'});
  assert.throws(()=>readServerConfig({...baseEnv,MAGPIE_ARCHIVE_SSH_HOST:'your-host',MAGPIE_ADMIN_URL:'https://admin.test',MAGPIE_ADMIN_KEY:'protected'}),{code:'INVALID_CONFIG'});
});

test('HTTP shutdown closes active event streams without waiting for a client disconnect', async () => {
  const { closeHttpServer } = await import('./server.js');
  const { serve } = await import('@hono/node-server');
  const { Hono } = await import('hono'); const { streamSSE } = await import('hono/streaming');
  const app = new Hono(); app.get('/events', c => streamSSE(c, async stream => {
    await stream.writeSSE({ event: 'state', data: '{"state":"running"}' });
    while (!stream.aborted) await stream.sleep(5);
  }));
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>(r => server.once('listening', r));
  const a = server.address(); assert.ok(a && typeof a !== 'string');
  const response = await fetch(`http://127.0.0.1:${a.port}/events`); const reader = response.body!.getReader(); await reader.read();
  try { await closeHttpServer(server); assert.equal(server.listening, false); }
  finally { await reader.cancel().catch(() => {}); if (server.listening && 'closeAllConnections' in server) server.closeAllConnections(); }
});

test('worker supervisor recovers once, serializes ticks, reports failures and stops cleanly', async () => {
  const { startWorkerSupervisor } = await import('./worker.js');
  let recovered = 0, active = 0, calls = 0, maxActive = 0, errors = 0;
  let notify!: () => void;
  const observed = new Promise<void>(r => { notify = r; });
  const supervisor = startWorkerSupervisor({
    recover: async () => { recovered++; return 0; },
    tick: async () => { calls++; active++; maxActive = Math.max(maxActive, active); await new Promise(r => setTimeout(r, 3)); active--; if (calls === 1) throw new Error('controlled failure'); if (calls >= 3) notify(); return false; },
  }, { intervalMs: 2, onError: () => { errors++; } });
  await observed; await supervisor.stop(); const before = calls;
  await new Promise(r => setTimeout(r, 10));
  assert.equal(recovered, 1); assert.equal(maxActive, 1); assert.equal(errors, 1); assert.equal(calls, before);
});

test('worker does not claim runs when startup recovery fails', async () => {
  const { startWorkerSupervisor } = await import('./worker.js'); let ticks = 0, errors = 0;
  const worker = startWorkerSupervisor({ recover: async () => { throw new Error('DB unavailable'); }, tick: async () => { ticks++; return false; } }, { intervalMs: 1, onError: () => { errors++; } });
  await worker.done; await worker.stop(); assert.equal(ticks, 0); assert.equal(errors, 1);
});
