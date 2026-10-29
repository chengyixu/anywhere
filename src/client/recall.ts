import { z } from 'zod';
import { CursorAckSchema, IdSchema, SearchQuerySchema } from '../contracts/index.js';
import { AnywhereClient } from './index.js';

export const RecallSearchSchema = SearchQuerySchema.strict();
export const RecallFetchSchema = z.object({ id: IdSchema, neighbors: z.number().int().min(0).max(20).default(2) }).strict();
export const RecallCatchupSchema = z.object({ limit: z.number().int().min(1).max(100).default(30) }).strict();
export const RecallAckSchema = CursorAckSchema.pick({ through: true }).strict();
export const RecallEmptySchema = z.object({}).strict();

/** Owner-wide recall for one named consumer. The server independently enforces token grants. */
export class Recall {
  constructor(readonly client: AnywhereClient, readonly consumer: string) { IdSchema.parse(consumer); }
  async search(input: z.input<typeof RecallSearchSchema>) { return this.client.search(RecallSearchSchema.parse(input)); }
  async fetch(input: z.input<typeof RecallFetchSchema>) {
    const { id, neighbors } = RecallFetchSchema.parse(input);
    return { items: await this.client.fetchContext(id, neighbors) };
  }
  async catchup(input: z.input<typeof RecallCatchupSchema> = {}) {
    const { limit } = RecallCatchupSchema.parse(input);
    return this.client.catchup(this.consumer, limit);
  }
  async ack(input: z.input<typeof RecallAckSchema>) { return this.client.ack({ consumer: this.consumer, ...RecallAckSchema.parse(input) }); }
  async status() {
    const page = await this.catchup({ limit: 1 });
    return { consumer: this.consumer, cursor: page.cursor, hasMore: page.hasMore, pending: page.items.length > 0 };
  }
}
