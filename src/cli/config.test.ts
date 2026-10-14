import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadClientConfig, readProtectedJson } from './config.js';

test('explicit URL and token environment wins without reading an unrelated config file', async () => {
  assert.deepEqual(await loadClientConfig({ ANYWHERE_URL: 'https://core.example.test/', ANYWHERE_TOKEN: 'token' }, '/missing/config.json'), { baseUrl: 'https://core.example.test', token: 'token' });
});

test('private per-user file is used with field-level environment overrides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-config-')); const path = join(root, 'config.json');
  try {
    await writeFile(path, JSON.stringify({ baseUrl: 'https://core.example.test', token: 'file-token', timeoutMs: 1500 }), { mode: 0o600 });
    assert.deepEqual(await loadClientConfig({ ANYWHERE_TOKEN: 'override-token' }, path), { baseUrl: 'https://core.example.test', token: 'override-token', timeoutMs: 1500 });
    assert.deepEqual(await readProtectedJson(path), { baseUrl: 'https://core.example.test', token: 'file-token', timeoutMs: 1500 });
    await chmod(path, 0o644);
    await assert.rejects(loadClientConfig({}, path), /private|permissions/i);
    await chmod(path, 0o600); const link = join(root, 'link.json'); await symlink(path, link);
    await assert.rejects(readProtectedJson(link));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('configuration is required and unsafe origins and invalid tokens fail without printing secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-config-'));
  try {
    await assert.rejects(loadClientConfig({}, join(root, 'missing')), /ANYWHERE_URL|configuration/i);
    await assert.rejects(loadClientConfig({ ANYWHERE_URL: 'http://remote.example.test', ANYWHERE_TOKEN: 'secret' }), error => error instanceof Error && !error.message.includes('secret'));
    const directory = join(root, 'dir'); await mkdir(directory); await assert.rejects(readProtectedJson(directory));
    const path = join(root, 'bad.json'); await writeFile(path, 'credential-secret malformed', { mode: 0o600 });
    await assert.rejects(readProtectedJson(path), error => error instanceof Error && !error.message.includes('credential-secret'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
