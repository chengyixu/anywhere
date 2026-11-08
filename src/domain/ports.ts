import type { ArchiveExchange, ContextItem, ContextPage, Principal, Resource, ResourceInput, ResourceKind, ResourcePatch, Run, RunInput, SearchHit, SearchResult, SessionBinding, SocialBindingInput, SocialInput, HistoryInventory, MagpieContextSearch, MagpieContextRead, MagpieContextReadInput, Attachment } from '../contracts/index.js';

export class AppError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); this.name = 'AppError'; }
}
export interface ProjectionInput { binding: SessionBinding; exchange: ArchiveExchange; parts: Array<{ role: ContextItem['role']; text: string; ordinal: number; kind?: string; name?: string; cut?: number }>; }
/** One Magpie gateway session seen in the inventory; the signature changes whenever its recorded text changes. */
export interface IngestCandidate { agent: string; id: string; title?: string; cwd?: string; signature: string; }
export interface SocialAdmission { run: Run; duplicate: boolean; }
export type { RuntimeTask, RuntimeResult } from '../contracts/index.js';
import type { RuntimeTask, RuntimeResult } from '../contracts/index.js';
export interface Store {
  health(): Promise<boolean>;
  close(): Promise<void>;
  authenticate(tokenHash: string): Promise<Principal | null>;
  ownerPrincipals(): Promise<Principal[]>;
  authorizeRun(runId: string): Promise<Principal>;
  issueToken(principal: Principal, hash: string, label: string): Promise<string>;
  issueScopedToken(admin: Principal, claims: Principal, hash: string, label: string): Promise<string>;
  revokeToken(principal: Principal, id: string): Promise<void>;
  listResources(principal: Principal, kind?: ResourceKind): Promise<Resource[]>;
  getResource(principal: Principal, id: string): Promise<Resource>;
  createResource(principal: Principal, input: ResourceInput): Promise<Resource>;
  updateResource(principal: Principal, id: string, input: ResourcePatch, revision: number): Promise<Resource>;
  removeResource(principal: Principal, id: string): Promise<void>;
  listBindings(principal: Principal): Promise<SessionBinding[]>;
  /** Bind every inventoried gateway session to a thread; returns the bindings whose recorded text must be re-read. */
  ingestSessions(principal: Principal, candidates: IngestCandidate[]): Promise<Array<{ binding: SessionBinding; signature: string }>>;
  markSynced(principal: Principal, bindingId: string, signature: string): Promise<void>;
  projectExchange(input: ProjectionInput): Promise<number>;
  listContext(principal: Principal, after: number, limit: number): Promise<ContextPage>;
  recentContext(principal:Principal,limit:number):Promise<ContextItem[]>;
  fetchContext(principal: Principal, id: string, neighbors: number): Promise<ContextItem[]>;
  searchLexical(principal: Principal, query: string, limit: number): Promise<SearchHit[]>;
  searchVector(principal: Principal, vector: number[], model: string, limit: number): Promise<SearchHit[]>;
  pendingEmbeddings(limit: number, model?: string): Promise<ContextItem[]>;
  saveEmbedding(id: string, model: string, vector: number[]): Promise<void>;
  saveEmbeddingChunks(id: string, model: string, chunks: EmbeddingChunk[]): Promise<void>;
  failEmbedding(id: string, code: string): Promise<void>;
  embeddingStatus(principal: Principal, model: string): Promise<{model:string;total:number;indexed:number;pending:number;failed:number}>;
  requeueEmbeddings(principal: Principal, model: string): Promise<number>;
  getCursor(principal: Principal, consumer: string): Promise<number>;
  ackCursor(principal: Principal, consumer: string, through: number): Promise<number>;
  createRun(principal: Principal, input: RunInput): Promise<{run: Run; duplicate: boolean}>;
  listRuns(principal: Principal, threadId?: string, requestId?: string): Promise<Run[]>;
  getRun(principal: Principal, id: string): Promise<Run>;
  claimRun(): Promise<Run | null>;
  updateRun(id: string, state: Run['state'], output: string, error?: string): Promise<Run>;
  recoverRuns(): Promise<number>;
  bindSocial(principal: Principal, input: SocialBindingInput): Promise<Resource>;
  resolveSocialScope(input:Pick<SocialInput,'connectionId'|'platform'|'senderId'|'chatId'|'topicId'|'topicKind'>):Promise<{principal:Principal;threadId:string}>;
  authorizeSocial(input: Pick<SocialInput, 'connectionId' | 'platform' | 'senderId' | 'chatId' | 'topicId' | 'topicKind'>): Promise<boolean>;
  admitSocial(input: SocialInput): Promise<SocialAdmission>;
  pendingDeliveries(): Promise<Array<{id: string; connectionId: string; chatId: string; run: Run; replyState: Record<string, unknown>}>>;
  finishDelivery(id: string, state: 'accepted' | 'failed' | 'unknown', externalId?: string, error?: string): Promise<void>;
  enqueueRuntime(run: Run, preparedInput?: string): Promise<void>;
  claimRuntime(principal: Principal, sourceId: string): Promise<RuntimeTask | null>;
  completeRuntime(principal: Principal, sourceId: string, taskId: string, result: RuntimeResult): Promise<Run>;
}
/** Official server-side Magpie metadata and owner-authorized session context. */
export interface HistoryReader { list(): Promise<HistoryInventory>; }
export interface MagpieContextReader {
  search(ownerId: string, query: string): Promise<MagpieContextSearch>;
  read(ownerId: string, input: MagpieContextReadInput): Promise<MagpieContextRead>;
}
export interface ArchiveReader { read(binding: SessionBinding): Promise<ArchiveExchange[]>; }
export interface EmbeddingChunk { ordinal:number; start:number; end:number; vector:number[]; }
export interface Embeddings { readonly model: string; embed(texts: string[], purpose: 'query' | 'document'): Promise<number[][]>; /** Longest leading part of a query that fits one embedding request; measured, never estimated. */ fitQuery?(text:string):Promise<string>; embedChunks?(text:string,signal?:AbortSignal):Promise<EmbeddingChunk[]>; }
export interface AgentRunner { run(run: Run, tools: AgentTools, onText?: (text: string) => void): Promise<string>; cancel?(runId: string): Promise<void>; }
export interface AgentTools { search(query: string): Promise<SearchResult>; fetch(id: string): Promise<ContextItem[]>; recent?():Promise<ContextItem[]>; authorize?():Promise<void>; preparedMemory?:{items:ContextItem[];notice:string;native?:MagpieContextSearch}; nativeSearch?(query:string):Promise<MagpieContextSearch>; nativeRead?(input:MagpieContextReadInput):Promise<MagpieContextRead>; readAttachment?(id:string):Promise<Attachment>; }
