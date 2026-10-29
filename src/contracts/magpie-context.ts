import { z } from 'zod';
import { IdSchema } from './primitives.js';

export const MagpieTranscriptPartSchema = z.object({
  role: z.enum(['user', 'assistant', 'tool', 'system']), text: z.string(),
  kind: z.string().optional(), name: z.string().optional(), cut: z.number().optional(),
});
export const MagpieContextHitSchema = z.object({
  agent: z.string().min(1).max(80), sessionId: IdSchema, source: z.enum(['gateway','native']),
  role: z.enum(['user', 'assistant', 'tool', 'system']), kind: z.string().min(1).max(80), excerpt: z.string().max(2400),
});
export const MagpieContextSearchSchema = z.object({
  hits: z.array(MagpieContextHitSchema).max(100), searched: z.number().int().nonnegative(), total: z.number().int().nonnegative(),
  cut: z.boolean(), unread: z.boolean(), notice: z.string().max(1000),
});
export const MagpieContextReadInputSchema = z.object({
  agent: z.string().min(1).max(80), sessionId: IdSchema, query: z.string().trim().max(4000).optional(),
});
export const MagpieContextReadSchema = z.object({
  agent: z.string().min(1).max(80), sessionId: IdSchema,
  parts: z.array(MagpieTranscriptPartSchema).max(10000), cut: z.boolean(), notice: z.string().max(1000),
});
export type MagpieContextHit = z.infer<typeof MagpieContextHitSchema>;
export type MagpieContextSearch = z.infer<typeof MagpieContextSearchSchema>;
export type MagpieContextReadInput = z.infer<typeof MagpieContextReadInputSchema>;
export type MagpieContextRead = z.infer<typeof MagpieContextReadSchema>;
