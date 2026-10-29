import { readFile, lstat } from 'node:fs/promises';

/** Isolated QA reuses a protected existing session; interactive login belongs to Nexora. */
export async function seedOpenWebUIQA(context, path, origin) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600 || info.size > 65536) throw new Error('Protected regular QA session file required');
  const session = JSON.parse(await readFile(path, 'utf8'));
  if (!session.token || typeof session.token !== 'string' || /\s/.test(session.token)) throw new Error('Existing QA session token required');
  if (session.base_url !== origin) throw new Error('QA session origin mismatch');
  const response = await context.request.get(origin + '/api/v1/auths/', { headers: { Authorization: `Bearer ${session.token}` }, maxRedirects: 0 });
  if (!response.ok()) throw new Error('Existing session unavailable; sign in through Nexora and refresh the protected QA session');
  const user = await response.json();
  if (user.id !== session.id || user.role !== 'admin') throw new Error('Unexpected QA session owner');
  await context.addInitScript(({ expected, token }) => { if (location.origin === expected) localStorage.setItem('token', token); }, { expected: origin, token: session.token });
}
