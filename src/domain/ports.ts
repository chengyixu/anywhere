import type { ArchiveExchange, ContextItem, ContextPage, Principal, Resource, ResourceInput, ResourceKind, ResourcePatch, Run, RunInput, SearchHit, SessionBinding, SessionBindingInput, SocialBindingInput, SocialInput } from '../contracts/index.js';

export class AppError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); this.name = 'AppError'; }
}
export interface ProjectionInput { binding: SessionBinding; exchange: ArchiveExchange; parts: Array<{ role: ContextItem['role']; text: string; ordinal: number }>; }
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
  createBinding(principal: Principal, input: SessionBindingInput): Promise<SessionBinding>;
  listBindings(principal: Principal): Promise<SessionBinding[]>;
  getBindingByGateway(agent: string, sessionId: string): Promise<SessionBinding | null>;
  projectExchange(input: ProjectionInput): Promise<number>;
  listContext(principal: Principal, projectId: string, after: number, limit: number): Promise<ContextPage>;
  fetchContext(principal: Principal, id: string, neighbors: number): Promise<ContextItem[]>;
  searchLexical(principal: Principal, query: string, projectId: string | undefined, limit: number): Promise<SearchHit[]>;
  searchVector(principal: Principal, vector: number[], model: string, projectId: string | undefined, limit: number): Promise<SearchHit[]>;
  pendingEmbeddings(limit: number): Promise<ContextItem[]>;
  saveEmbedding(id: string, model: string, vector: number[]): Promise<void>;
  getCursor(principal: Principal, consumer: string, projectId: string): Promise<number>;
  ackCursor(principal: Principal, consumer: string, projectId: string, through: number): Promise<number>;
  createRun(principal: Principal, input: RunInput): Promise<{run: Run; duplicate: boolean}>;
  listRuns(principal: Principal, threadId?: string): Promise<Run[]>;
  getRun(principal: Principal, id: string): Promise<Run>;
  claimRun(): Promise<Run | null>;
  updateRun(id: string, state: Run['state'], output: string, error?: string): Promise<Run>;
  recoverRuns(): Promise<number>;
  bindSocial(principal: Principal, input: SocialBindingInput): Promise<Resource>;
  authorizeSocial(input: Pick<SocialInput, 'connectionId' | 'platform' | 'senderId' | 'chatId' | 'topicId' | 'topicKind'>): Promise<boolean>;
  admitSocial(input: SocialInput): Promise<SocialAdmission>;
  pendingDeliveries(): Promise<Array<{id: string; connectionId: string; chatId: string; run: Run; replyState: Record<string, unknown>}>>;
  finishDelivery(id: string, state: 'accepted' | 'failed' | 'unknown', externalId?: string, error?: string): Promise<void>;
  enqueueRuntime(run: Run): Promise<void>;
  claimRuntime(principal: Principal, sourceId: string): Promise<RuntimeTask | null>;
  completeRuntime(principal: Principal, sourceId: string, taskId: string, result: RuntimeResult): Promise<Run>;
}
export interface ArchiveReader { read(binding: SessionBinding): Promise<ArchiveExchange[]>; }
export interface Embeddings { readonly model: string; embed(texts: string[], purpose: 'query' | 'document'): Promise<number[][]>; }
export interface AgentRunner { run(run: Run, tools: AgentTools, onText?: (text: string) => void): Promise<string>; cancel?(runId: string): Promise<void>; }
export interface AgentTools { readonly gatewaySessionId?: string; search(query: string, projectId: string): Promise<SearchHit[]>; fetch(id: string): Promise<ContextItem[]>; }
