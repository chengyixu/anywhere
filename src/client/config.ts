import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { AnywhereApiError, validateClientConfig, type ClientConfig } from './index.js';

const FileConfigSchema = z.object({ baseUrl: z.string().optional(), url: z.string().optional(), token: z.string().optional(), timeoutMs: z.number().int().positive().max(300_000).optional() });
export const defaultConfigPath = () => join(homedir(), '.config', 'anywhere', 'config.json');

/** Open once, without following symlinks; only a current-user private regular file may hold credentials. */
export async function readProtectedJson(path: string): Promise<unknown> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') throw error;
    throw new AnywhereApiError('configuration', 'Cannot open protected configuration file');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 64 * 1024) {
      throw new AnywhereApiError('configuration', 'Configuration must be a private regular file owned by the current user (permissions 0600 or 0400, at most 64 KiB)');
    }
    const text = await handle.readFile('utf8');
    try { return JSON.parse(text); } catch { throw new AnywhereApiError('configuration', 'Configuration file must contain valid JSON'); }
  } finally { await handle.close(); }
}
export async function loadClientConfig(env: NodeJS.ProcessEnv = process.env, path = env.ANYWHERE_CONFIG ?? defaultConfigPath()): Promise<ClientConfig> {
  if (env.ANYWHERE_URL && env.ANYWHERE_TOKEN) return validateClientConfig({ baseUrl: env.ANYWHERE_URL, token: env.ANYWHERE_TOKEN });
  let file: z.infer<typeof FileConfigSchema> = {};
  try {
    const parsed = FileConfigSchema.safeParse(await readProtectedJson(path));
    if (!parsed.success || (parsed.data.baseUrl && parsed.data.url && parsed.data.baseUrl !== parsed.data.url)) throw new AnywhereApiError('configuration', 'Invalid Anywhere configuration fields');
    file = parsed.data;
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const baseUrl = env.ANYWHERE_URL ?? file.baseUrl ?? file.url;
  const token = env.ANYWHERE_TOKEN ?? file.token;
  const timeoutMs = file.timeoutMs;
  if (!baseUrl || !token) throw new AnywhereApiError('configuration', 'Set ANYWHERE_URL and ANYWHERE_TOKEN, or provide a protected per-user Anywhere configuration file');
  return validateClientConfig({ baseUrl, token, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

export function safeError(error: unknown): { error: { code: string; message: string; status?: number } } {
  if (error instanceof AnywhereApiError) return { error: { code: error.code, message: error.message, ...(error.status ? { status: error.status } : {}) } };
  return { error: { code: 'invalid_input', message: 'Invalid command arguments or contract fields' } };
}
