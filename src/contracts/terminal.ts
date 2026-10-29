import { z } from 'zod';
import { IdSchema } from './primitives.js';

export const TERMINAL_LIMITS = Object.freeze({
  maxSessions: 20, maxFrames: 256, maxFrameBytes: 256 * 1024, maxRingBytes: 2 * 1024 * 1024,
  maxCommands: 64, maxInputBytes: 64 * 1024, maxInputText: 8192,
  ttlMs: 15 * 60_000, idleMs: 30_000, heartbeatMs: 10_000,
  maxExchangeBodyBytes: 384 * 1024,
});
const sequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const cols = z.number().int().min(1).max(500);
const rows = z.number().int().min(1).max(200);
const base64 = z.string().max(4 * Math.ceil(TERMINAL_LIMITS.maxFrameBytes / 3))
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
  .refine(value => terminalFrameBytes(value) <= TERMINAL_LIMITS.maxFrameBytes, 'Frame exceeds the byte limit');
/** Decoded size of a schema-validated base64 frame; portable to browser clients. */
export function terminalFrameBytes(value: string): number { return value.length / 4 * 3 - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0); }
export const TerminalOpenInputSchema = z.object({
  requestId: IdSchema, projectId: IdSchema, threadId: IdSchema, targetId: IdSchema,
  mode: z.enum(['observe', 'control']), cols: cols.default(100), rows: rows.default(30),
}).strict();
export const TerminalSessionSchema = z.object({
  id: IdSchema, projectId: IdSchema, threadId: IdSchema, targetId: IdSchema, sourceId: IdSchema,
  mode: z.enum(['observe', 'control']), state: z.enum(['opening', 'active', 'closed', 'unknown']),
  cols, rows, cursor: sequence, error: z.string().max(256).optional(),
});
export const TerminalFrameSchema = z.object({
  seq: sequence.min(1), encoding: z.literal('ansi'), width: cols, height: rows, full: z.boolean(), bytes: base64,
}).strict();
export const TerminalCommandSchema = z.union([
  z.object({ seq: sequence.min(1), type: z.literal('input'), text: z.string().max(TERMINAL_LIMITS.maxInputText) }).strict(),
  z.object({ seq: sequence.min(1), type: z.literal('resize'), cols, rows }).strict(),
]);
// Plain union intentionally preserves the input shape for generated native clients.
export const TerminalInputSchema = z.union([
  z.object({ commandId: IdSchema, text: z.string().min(1).max(TERMINAL_LIMITS.maxInputText) }).strict(),
  z.object({ commandId: IdSchema, cols, rows }).strict(),
]);
const frames = z.array(TerminalFrameSchema).max(TERMINAL_LIMITS.maxFrames)
  .refine(value => value.reduce((size, frame) => size + terminalFrameBytes(frame.bytes), 0) <= TERMINAL_LIMITS.maxFrameBytes, 'Frame batch exceeds the byte limit');
export const TerminalPageSchema = z.object({ session: TerminalSessionSchema, frames, hasMore: z.boolean() });
export const TerminalTaskSchema = z.object({ session: TerminalSessionSchema, lease: z.string().min(1).max(256), nativeTargetId: IdSchema, after: sequence });
export const TerminalExchangeSchema = z.object({ lease: z.string().min(1).max(256), frames, afterCommand: sequence, closed: z.boolean().optional(), error: z.string().max(256).optional() }).strict();
export const TerminalExchangeResultSchema = z.object({ commands: z.array(TerminalCommandSchema).max(TERMINAL_LIMITS.maxCommands), closed: z.boolean() });
export type TerminalOpenInput = z.infer<typeof TerminalOpenInputSchema>;
export type TerminalSession = z.infer<typeof TerminalSessionSchema>;
export type TerminalFrame = z.infer<typeof TerminalFrameSchema>;
export type TerminalCommand = z.infer<typeof TerminalCommandSchema>;
export type TerminalInput = z.infer<typeof TerminalInputSchema>;
export type TerminalPage = z.infer<typeof TerminalPageSchema>;
export type TerminalTask = z.infer<typeof TerminalTaskSchema>;
export type TerminalExchange = z.infer<typeof TerminalExchangeSchema>;
export type TerminalExchangeResult = z.infer<typeof TerminalExchangeResultSchema>;
