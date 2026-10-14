import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('configuration requires protected per-user credentials and supports explicit environment overrides', async t => {
  const pathToModule = './config.js';
  const module = await import(pathToModule).catch(() => undefined);
  assert.ok(module?.loadClientConfig, 'protected configuration loader exists');
  const dir = await mkdtemp(join(tmpdir(), 'anywhere-client-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ url: 'https://core.example', token: 'secret1' }), { mode: 0o600 });
  const config = await module.loadClientConfig({ ANYWHERE_CONFIG: path });
  assert.equal(config.token, 'secret1'); assert.equal(config.baseUrl, 'https://core.example');
  const explicit = await module.loadClientConfig({ ANYWHERE_URL: 'https://other.example', ANYWHERE_TOKEN: 'secret2', ANYWHERE_CONFIG: join(dir, 'missing') });
  assert.equal(explicit.token, 'secret2');
  await chmod(path, 0o644);
  await assert.rejects(module.loadClientConfig({ ANYWHERE_CONFIG: path }), /permissions/i);
  await chmod(path, 0o600);
  const link = join(dir, 'link'); await symlink(path, link);
  await assert.rejects(module.loadClientConfig({ ANYWHERE_CONFIG: link }), /configuration/i);
  await assert.rejects(module.loadClientConfig({ ANYWHERE_CONFIG: join(dir, 'absent') }), /ANYWHERE_URL/);
  await writeFile(path, '{bad private-secret1');
  await assert.rejects(module.loadClientConfig({ ANYWHERE_CONFIG: path }), (error: Error) => !error.message.includes('private-secret1'));
  await assert.rejects(module.loadClientConfig({ ANYWHERE_URL: 'http://remote.example', ANYWHERE_TOKEN: 'secret2' }), /HTTPS/);
});
