import { z } from 'zod';
import { CursorAckSchema, IdSchema, SearchQuerySchema } from '../contracts/index.js';
import { AnywhereApiError, AnywhereClient } from './index.js';

export const RecallScopeSchema = z.object({ projectId: IdSchema, consumer: IdSchema }).strict();
export type RecallScope = z.infer<typeof RecallScopeSchema>;
export const RecallSearchSchema = SearchQuerySchema.omit({ projectId: true }).strict();
export const RecallFetchSchema = z.object({ id: IdSchema, neighbors: z.number().int().min(0).max(20).default(2) }).strict();
export const RecallCatchupSchema = z.object({ limit: z.number().int().min(1).max(100).default(30) }).strict();
export const RecallAckSchema = CursorAckSchema.pick({ through: true }).strict();
export const RecallEmptySchema = z.object({}).strict();

/** Native recall has a fixed local scope. The server independently enforces token grants. */
export class ScopedRecall {
  readonly scope: RecallScope;
  constructor(readonly client: AnywhereClient, scope: RecallScope) { this.scope = RecallScopeSchema.parse(scope); }
  #check(items: Array<{ projectId: string }>) {
    if (items.some(item => item.projectId !== this.scope.projectId)) throw new AnywhereApiError('forbidden', 'Evidence is outside the configured project', 403);
  }
  async search(input: z.input<typeof RecallSearchSchema>) {
    const result = await this.client.search({ ...RecallSearchSchema.parse(input), projectId: this.scope.projectId });
    this.#check(result.hits.map(hit => hit.item)); return result;
  }
  async fetch(input: z.input<typeof RecallFetchSchema>) {
    const { id, neighbors } = RecallFetchSchema.parse(input); const items = await this.client.fetchContext(id, neighbors);
    this.#check(items); return { items };
  }
  async catchup(input: z.input<typeof RecallCatchupSchema> = {}) {
    const { limit } = RecallCatchupSchema.parse(input); const page = await this.client.catchup(this.scope.projectId, this.scope.consumer, limit);
    this.#check(page.items); return page;
  }
  async ack(input: z.input<typeof RecallAckSchema>) { return this.client.ack({ ...this.scope, ...RecallAckSchema.parse(input) }); }
  async status() {
    const page = await this.catchup({ limit: 1 });
    return { ...this.scope, cursor: page.cursor, hasMore: page.hasMore, pending: page.items.length > 0 };
  }
}
