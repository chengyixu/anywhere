import { z } from 'zod';
import { IdSchema } from './primitives.js';
import { HistorySessionSchema } from './history.js';

/** Native runtime metadata only; ownership comes from registered source/workspace resources. */
export const NativeSessionIdentitySchema = z.object({
  source: z.string().min(1), agent: HistorySessionSchema.shape.agent,
  kind: z.enum(['id', 'path']), value: z.string().min(1),
}).strict();
export const NativeHistoryAdoptInputSchema = z.object({
  nativeWorkspaceId: IdSchema,
  agent: HistorySessionSchema.shape.agent, sessionId: HistorySessionSchema.shape.id,
}).strict();
export type NativeSessionIdentity = z.infer<typeof NativeSessionIdentitySchema>;
export type NativeHistoryAdoptInput = z.infer<typeof NativeHistoryAdoptInputSchema>;
