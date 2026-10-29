import { z } from 'zod';
export * from './terminal.js';
export * from './history.js';
export * from './magpie-context.js';
export * from './native-history.js';
import { NativeHistoryAdoptInputSchema } from './native-history.js';
import { HistorySessionSchema, HistoryInventorySchema, HistoryAdoptInputSchema } from './history.js';
import { MagpieContextHitSchema, MagpieContextSearchSchema, MagpieContextReadInputSchema, MagpieContextReadSchema } from './magpie-context.js';
import {TerminalOpenInputSchema,TerminalSessionSchema,TerminalFrameSchema,TerminalCommandSchema,TerminalInputSchema,TerminalPageSchema,TerminalTaskSchema,TerminalExchangeSchema,TerminalExchangeResultSchema} from './terminal.js';

import {IdSchema} from './primitives.js';
export {IdSchema} from './primitives.js';
export const ResourceKindSchema = z.enum(['project', 'thread', 'device', 'source', 'workspace', 'social', 'deployment']);
export const ResourceInputSchema = z.object({
  kind: ResourceKindSchema,
  name: z.string().trim().min(1).max(160),
  parentId: IdSchema.optional(),
  enabled: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()).default({}),
  capabilities: z.array(z.string().min(1).max(100)).max(40).default([]),
});
export const ResourcePatchSchema = z.object({
  name: ResourceInputSchema.shape.name.optional(),
  parentId: IdSchema.optional(),
  enabled: ResourceInputSchema.shape.enabled.removeDefault().optional(),
  config: ResourceInputSchema.shape.config.removeDefault().optional(),
  capabilities: ResourceInputSchema.shape.capabilities.removeDefault().optional(),
});
export const ResourceSchema = ResourceInputSchema.extend({
  id: IdSchema, ownerId: IdSchema, revision: z.number().int().positive(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});
export const PrincipalSchema = z.object({
  ownerId: IdSchema, subjectId: IdSchema, admin: z.boolean(), projectIds: z.array(IdSchema), grantId: IdSchema.optional(),
});
export const SessionBindingInputSchema = z.object({
  sourceId: IdSchema, projectId: IdSchema, threadId: IdSchema,
  agent: z.string().min(1).max(80), nativeSessionId: IdSchema,
});
export const SessionBindingSchema = SessionBindingInputSchema.extend({
  id: IdSchema, ownerId: IdSchema, gatewaySessionId: IdSchema, createdAt: z.iso.datetime(),
});
export const ContextItemSchema = z.object({
  id: IdSchema, ownerId: IdSchema, projectId: IdSchema, threadId: IdSchema,
  sourceId: IdSchema, nativeSessionId: IdSchema, archiveId: IdSchema,
  role: z.enum(['user', 'assistant', 'tool', 'system']), text: z.string(),
  occurredAt: z.iso.datetime(), sequence: z.number().int().nonnegative(),
  cut: z.boolean(), metadata: z.record(z.string(), z.unknown()),
});
export const SearchQuerySchema = z.object({
  query: z.string().trim().min(1).max(4000), projectId: IdSchema.optional(),
  limit: z.number().int().min(1).max(50).default(12),
  mode: z.enum(['lexical', 'semantic', 'hybrid']).default('hybrid'),
});
export const SearchHitSchema = z.object({ item: ContextItemSchema, score: z.number(), methods: z.array(z.string()) });
export const SearchResultSchema = z.object({ hits: z.array(SearchHitSchema), semantic: z.enum(['ready', 'unavailable', 'not_requested']), notice: z.string().optional() });
export const EmbeddingStatusSchema=z.object({model:z.string(),total:z.number().int().nonnegative(),indexed:z.number().int().nonnegative(),pending:z.number().int().nonnegative(),failed:z.number().int().nonnegative()});
export const ReindexResultSchema=z.object({queued:z.number().int().nonnegative()});
export const ContextPageSchema = z.object({ items: z.array(ContextItemSchema), cursor: z.number().int().nonnegative(), hasMore: z.boolean() });
export const AttachmentIdsSchema=z.array(IdSchema).max(8);
export const TelegramCredentialInputSchema=z.object({token:z.string().trim().min(10).max(256).regex(/^[0-9]+:[A-Za-z0-9_-]+$/)}).strict();
export const AttachmentInputSchema = z.object({projectId:IdSchema,threadId:IdSchema,name:z.string().min(1).max(240).refine(v=>!/[\\/\\\\\x00-\x1f]/.test(v)&&v!=='.'&&v!=='..','A safe filename is required'),mimeType:z.enum(['text/plain','text/markdown','application/json','application/pdf','image/png','image/jpeg','audio/mpeg','audio/mp4','audio/wav','audio/ogg'])});
export const AttachmentSchema = AttachmentInputSchema.extend({id:IdSchema,ownerId:IdSchema,size:z.number().int().nonnegative(),sha256:z.string(),createdAt:z.iso.datetime(),text:z.string().optional(),extraction:z.enum(['text','unsupported']),extractionInfo:z.object({method:z.enum(['utf8','pdf','ocr','speech']),truncated:z.boolean(),notice:z.string().optional()}).optional()});
export const RunInputSchema = z.object({
  projectId: IdSchema, threadId: IdSchema, input: z.string().trim().min(1).max(100000),
  requestId: IdSchema, mode: z.enum(['discuss', 'work', 'attach']).default('discuss'),
  targetId: IdSchema.optional(), attachmentIds:AttachmentIdsSchema.optional(),
}).strip().refine(v => v.mode === 'attach' ? !!v.targetId : v.mode !== 'discuss' || v.targetId === undefined, { message: 'Attach requires a native target; Discuss has no execution target', path: ['targetId'] });
export const RunSchema = z.object({
  id: IdSchema, ownerId: IdSchema, projectId: IdSchema, threadId: IdSchema,
  requestId: IdSchema, input: z.string(), output: z.string(),
  mode: z.enum(['discuss', 'work', 'attach']), targetId: IdSchema.optional(), attachmentIds:AttachmentIdsSchema.optional(),
  state: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'unknown']),
  error: z.string().optional(), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});
export const ArchivePartSchema = z.object({ role: z.enum(['user', 'assistant', 'tool', 'system']), text: z.string(), kind: z.string().optional(), name: z.string().optional(), cut: z.number().optional() });
export const ArchiveExchangeSchema = z.object({
  archiveId: IdSchema, agent: z.string().min(1), sessionId: IdSchema,
  occurredAt: z.iso.datetime(), input: z.array(ArchivePartSchema), output: z.array(ArchivePartSchema),
  cut: z.boolean(), metadata: z.record(z.string(), z.unknown()).default({}),
});
export const SocialInputSchema = z.object({
  connectionId: IdSchema, platform: z.enum(['telegram', 'wechat']), eventId: IdSchema,
  messageId: IdSchema, senderId: IdSchema, chatId: IdSchema,
  topicId: IdSchema.optional(), topicKind: z.string().optional(),
  text: z.string().max(100000), attachmentIds:AttachmentIdsSchema.optional(), occurredAt: z.iso.datetime(),
  replyState: z.record(z.string(), z.unknown()).default({}),
}).refine(v=>!!v.text.trim()||!!v.attachmentIds?.length,{message:'Social input requires text or attachments'});
export const SocialExecutionSchema = z.object({
  mode: z.enum(['discuss', 'work']).default('discuss'), targetId: IdSchema.optional(),
}).strict().refine(value => value.mode === 'work' || value.targetId === undefined, { message: 'Discussion has no execution target; Work defaults to hosted Pi', path: ['targetId'] });
export const SocialBindingInputSchema = z.object({
  connectionId: IdSchema, senderId: IdSchema, chatId: IdSchema,
  topicId: IdSchema.optional(), topicKind: z.string().optional(),
  projectId: IdSchema, threadId: IdSchema, execution: SocialExecutionSchema.optional(),
});
export const ErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
export const HealthSchema = z.object({
  status: z.enum(['ok', 'degraded']), version: z.string(), database: z.enum(['ready', 'unavailable']),
  agent: z.enum(['ready', 'unconfigured']), archive: z.enum(['ready', 'unconfigured']),
  embeddings: z.enum(['ready', 'unconfigured']),
});
export const ResourceUpdateSchema = z.object({ patch: ResourcePatchSchema, revision: z.number().int().positive() });
export const SocialStatusSchema = z.object({ connectionId: IdSchema, platform: z.enum(['telegram','wechat']), state: z.enum(['disabled','connecting','ready','degraded','reconnect_required']), capabilities: z.array(z.string()), accountId: z.string().optional(), lastEventAt: z.number().optional(), code: z.string().optional() });
export const WeChatLoginSchema = z.object({ loginId: IdSchema, status: z.enum(['wait','scaned','confirmed','expired','scaned_but_redirect','need_verifycode','verify_code_blocked','binded_redirect']), qrcodeUrl: z.string().optional(), credentialRef: z.string().optional(), accountId: z.string().optional(), baseUrl: z.string().optional(), scannerId: z.string().optional() });
export const WeChatPollSchema = z.object({ loginId: IdSchema, verifyCode: z.string().regex(/^\d{1,12}$/).optional() });
export const MAGPIE_SESSION_HEADER = 'X-Magpie-Session';
export const RuntimeTaskSchema = z.object({ id: IdSchema, runId: IdSchema, targetId: IdSchema, input: z.string(), mode: z.enum(['work', 'attach']) });
export const RuntimeResultSchema = z.object({ state: z.enum(['completed', 'failed', 'unknown']), output: z.string(), error: z.string().optional() });
export const CursorAckSchema = z.object({ projectId: IdSchema, consumer: IdSchema, through: z.number().int().nonnegative() });
export const CursorResultSchema = z.object({ cursor: z.number().int().nonnegative() });
export const ArchiveSyncResultSchema = z.object({ imported: z.number().int().nonnegative(), bindings: z.number().int().nonnegative(), errors: z.array(z.string()) });
export const HistoryAdoptResultSchema = z.object({ binding: SessionBindingSchema, sync: ArchiveSyncResultSchema });
export type HistoryAdoptResult = z.infer<typeof HistoryAdoptResultSchema>;
export const OkSchema = z.object({ ok: z.literal(true) });
export const TokenInputSchema = z.object({ subjectId: IdSchema, projectIds: z.array(IdSchema), label: z.string().trim().min(1).max(160) });
export const TokenResponseSchema = z.object({ id: IdSchema, token: z.string().min(32) });
export const schemas = { NativeHistoryAdoptInput: NativeHistoryAdoptInputSchema, MagpieContextHit: MagpieContextHitSchema, MagpieContextSearch: MagpieContextSearchSchema, MagpieContextReadInput: MagpieContextReadInputSchema, MagpieContextRead: MagpieContextReadSchema, HistorySession: HistorySessionSchema, HistoryInventory: HistoryInventorySchema, HistoryAdoptInput: HistoryAdoptInputSchema, HistoryAdoptResult: HistoryAdoptResultSchema, TerminalOpenInput:TerminalOpenInputSchema,TerminalSession:TerminalSessionSchema,TerminalFrame:TerminalFrameSchema,TerminalCommand:TerminalCommandSchema,TerminalInput:TerminalInputSchema,TerminalPage:TerminalPageSchema,TerminalTask:TerminalTaskSchema,TerminalExchange:TerminalExchangeSchema,TerminalExchangeResult:TerminalExchangeResultSchema,TelegramCredentialInput:TelegramCredentialInputSchema,EmbeddingStatus:EmbeddingStatusSchema,ReindexResult:ReindexResultSchema,AttachmentInput:AttachmentInputSchema,Attachment:AttachmentSchema,SocialStatus: SocialStatusSchema, WeChatLogin: WeChatLoginSchema, WeChatPoll: WeChatPollSchema, ResourceUpdate: ResourceUpdateSchema, RuntimeTask: RuntimeTaskSchema, RuntimeResult: RuntimeResultSchema, CursorAck: CursorAckSchema, CursorResult: CursorResultSchema, ArchiveSyncResult: ArchiveSyncResultSchema, Ok: OkSchema, TokenInput: TokenInputSchema, TokenResponse: TokenResponseSchema, ResourceInput: ResourceInputSchema, ResourcePatch: ResourcePatchSchema, Resource: ResourceSchema, Principal: PrincipalSchema, SessionBindingInput: SessionBindingInputSchema, SessionBinding: SessionBindingSchema, ContextItem: ContextItemSchema, ContextPage: ContextPageSchema, SearchQuery: SearchQuerySchema, SearchHit: SearchHitSchema, SearchResult: SearchResultSchema, RunInput: RunInputSchema, Run: RunSchema, ArchivePart: ArchivePartSchema, ArchiveExchange: ArchiveExchangeSchema, SocialInput: SocialInputSchema, SocialExecution: SocialExecutionSchema, SocialBindingInput: SocialBindingInputSchema, ApiError: ErrorSchema, Health: HealthSchema };
export type AttachmentInput=z.infer<typeof AttachmentInputSchema>;
export type Attachment=z.infer<typeof AttachmentSchema>;
export type ResourceKind = z.infer<typeof ResourceKindSchema>;
export type ResourceInput = z.infer<typeof ResourceInputSchema>;
export type ResourcePatch = z.infer<typeof ResourcePatchSchema>;
export type ResourceUpdate = z.infer<typeof ResourceUpdateSchema>;
export type Resource = z.infer<typeof ResourceSchema>;
export type Principal = z.infer<typeof PrincipalSchema>;
export type SessionBindingInput = z.infer<typeof SessionBindingInputSchema>;
export type SessionBinding = z.infer<typeof SessionBindingSchema>;
export type ContextItem = z.infer<typeof ContextItemSchema>;
export type ContextPage = z.infer<typeof ContextPageSchema>;
export type SearchQuery = z.infer<typeof SearchQuerySchema>;
export type SearchResult = z.infer<typeof SearchResultSchema>;
export type SearchHit = z.infer<typeof SearchHitSchema>;
export type RunInput = z.infer<typeof RunInputSchema>;
export type Run = z.infer<typeof RunSchema>;
export type ArchivePart = z.infer<typeof ArchivePartSchema>;
export type ArchiveExchange = z.infer<typeof ArchiveExchangeSchema>;
export type SocialInput = z.infer<typeof SocialInputSchema>;
export type SocialBindingInput = z.infer<typeof SocialBindingInputSchema>;
export type SocialExecution = z.infer<typeof SocialExecutionSchema>;
export type Health = z.infer<typeof HealthSchema>;
export type RuntimeTask = z.infer<typeof RuntimeTaskSchema>;
export type RuntimeResult = z.infer<typeof RuntimeResultSchema>;
export type CursorAck = z.infer<typeof CursorAckSchema>;
export type CursorResult = z.infer<typeof CursorResultSchema>;
export type ArchiveSyncResult = z.infer<typeof ArchiveSyncResultSchema>;
export type TokenInput = z.infer<typeof TokenInputSchema>;
export type TokenResponse = z.infer<typeof TokenResponseSchema>;
