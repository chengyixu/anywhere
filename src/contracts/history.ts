import { z } from 'zod';
import { IdSchema } from './primitives.js';

export const HISTORY_SESSION_LIMIT = 5000;
/** Metadata only. A gateway listing does not prove that conversation text is retained. */
export const HistorySessionSchema = z.object({
  agent: z.string().min(1).max(80), id: IdSchema,
  key: z.string().min(1).max(337), source: z.enum(['gateway', 'native', 'unknown']),
  title: z.string().optional(), cwd: z.string().optional(), updatedAt: z.iso.datetime({ offset: true }).optional(),
  recording: z.boolean().optional(), retainedTextBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict().refine(value => value.key === `${value.agent}:${value.id}`, { message: 'History key must match the existing agent and session ID', path: ['key'] });
export const HistoryInventorySchema = z.object({
  sessions: z.array(HistorySessionSchema).max(HISTORY_SESSION_LIMIT),
  limit: z.literal(HISTORY_SESSION_LIMIT), possiblyTruncated: z.boolean(),
}).strict();
/** Select an existing Magpie identity; adoption never allocates a replacement session ID. */
export const HistoryAdoptInputSchema = z.object({
  sourceId: IdSchema, projectId: IdSchema, threadId: IdSchema,
  agent: HistorySessionSchema.shape.agent, sessionId: HistorySessionSchema.shape.id,
}).strict();
export type HistorySession = z.infer<typeof HistorySessionSchema>;
export type HistoryInventory = z.infer<typeof HistoryInventorySchema>;
export type HistoryAdoptInput = z.infer<typeof HistoryAdoptInputSchema>;
