import { createHash } from 'node:crypto';
import type { Principal } from '../../contracts/index.js';
import type { Store } from '../../domain/ports.js';
import { SocialStore } from './social.js';

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');
export class PostgresStore extends SocialStore implements Store {}
export async function bootstrapToken(store: PostgresStore, principal: Principal, token: string, label = 'Bootstrap administrator'): Promise<string> {
  if (token.length < 32 || /\s/.test(token)) throw new Error('Bootstrap token must contain at least 32 non-whitespace characters');
  return store.bootstrapToken(principal, hashToken(token), label);
}
export { migrate } from './migrations.js';
