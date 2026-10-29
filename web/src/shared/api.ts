import { z } from 'zod';
import {
  ResourceSchema,
  ResourceInputSchema,
  ResourcePatchSchema,
  PrincipalSchema,
  HealthSchema,
  SessionBindingSchema,
  SessionBindingInputSchema,
  SearchQuerySchema,
  SearchResultSchema,
  EmbeddingStatusSchema,
  ReindexResultSchema,
  ContextItemSchema,
  ContextPageSchema,
  RunInputSchema,
  RunSchema,
  AttachmentInputSchema,
  AttachmentSchema,
  type AttachmentInput,
  SocialBindingInputSchema,
  ErrorSchema,
  ArchiveSyncResultSchema,
  CursorAckSchema,
  CursorResultSchema,
  OkSchema,
  TokenInputSchema,
  TokenResponseSchema,
  SocialStatusSchema,WeChatLoginSchema,WeChatPollSchema,
  IdSchema,
  type TokenInput,
  type Resource,
  type ResourceKind,
  type ResourceInput,
  type ResourcePatch,
  type RunInput,
  type SessionBindingInput,
  type SearchQuery,
  type SocialBindingInput,
  type Run,
} from '../../../src/contracts/index.js';

export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 0,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
export function normalizeOrigin(value: string): string {
  if (!value.trim()) return '';
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(
      'Enter a complete core origin, such as https://core.example.',
    );
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Core must be an HTTPS origin without paths, credentials, queries, or fragments. Localhost HTTP is allowed for development.',
    );
  }
  return url.origin;
}

export type AttachmentScope = Pick<AttachmentInput, 'projectId' | 'threadId'>;
export const attachmentAccept = AttachmentInputSchema.shape.mimeType.options.join(',');
const fileMediaTypes: Record<string, AttachmentInput['mimeType']> = {
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', json: 'application/json',
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg',
};
export function attachmentInput(scope: AttachmentScope, file: File): AttachmentInput {
  if (!file.size || file.size > 10 * 1024 * 1024)
    throw new ApiError('ATTACHMENT_SIZE', 'Files must be nonempty and no larger than 10 MiB.');
  return AttachmentInputSchema.parse({
    ...scope,
    name: file.name,
    mimeType: file.type || fileMediaTypes[file.name.split('.').at(-1)?.toLowerCase() ?? ''],
  });
}

export function confirmsRun(run: Run, input: RunInput): boolean {
  const expected = input.attachmentIds ?? [];
  const actual = run.attachmentIds ?? [];
  return run.projectId === input.projectId && run.threadId === input.threadId &&
    run.requestId === input.requestId && actual.length === expected.length &&
    actual.every((id, index) => id === expected[index]);
}

import {TerminalOpenInputSchema,TerminalSessionSchema,TerminalPageSchema,TerminalInputSchema,TelegramCredentialInputSchema} from '../../../src/contracts/index.js';

export class AnywhereApi {
  readonly origin: string;
  constructor(
    origin: string,
    private readonly token: string,
    private readonly transport: typeof fetch = (input, init) =>
      fetch(input, init),
  ) {
    this.origin = normalizeOrigin(origin);
  }
  private async response(
    path: string,
    init: RequestInit = {},
    auth = true,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (!headers.has('accept')) headers.set('accept', 'application/json');
    if (auth) headers.set('authorization', `Bearer ${this.token}`);
    if (typeof init.body === 'string' && !headers.has('content-type'))
      headers.set('content-type', 'application/json');
    let response: Response;
    try {
      response = await this.transport(`${this.origin}/api${path}`, {
        ...init,
        headers,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw new ApiError(
        'network_unavailable',
        'Cannot reach the core. Check its origin, network, and allowed browser origins.',
      );
    }
    if (!response.ok) {
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      const parsed = ErrorSchema.safeParse(body);
      throw new ApiError(
        parsed.success ? parsed.data.error.code : 'http_error',
        parsed.success
          ? parsed.data.error.message
          : `Core request failed (${response.status}).`,
        response.status,
      );
    }
    return response;
  }
  private async json<T>(
    path: string,
    schema: z.ZodType<T>,
    init?: RequestInit,
    auth = true,
  ): Promise<T> {
    const response = await this.response(path, init, auth);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ApiError(
        'invalid_response',
        'Core returned an invalid JSON response.',
      );
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success)
      throw new ApiError(
        'invalid_response',
        'Core returned an invalid contract response.',
      );
    return parsed.data;
  }
  me() {
    return this.json('/me', PrincipalSchema);
  }
  openTerminal(input:z.input<typeof TerminalOpenInputSchema>){return this.json('/terminals',TerminalSessionSchema,{method:'POST',body:JSON.stringify(TerminalOpenInputSchema.parse(input))});}
  terminalPage(id:string,after=0,signal?:AbortSignal){return this.json(`/terminals/${encodeURIComponent(IdSchema.parse(id))}?after=${z.number().int().nonnegative().parse(after)}`,TerminalPageSchema,{signal});}
  terminalInput(id:string,input:z.input<typeof TerminalInputSchema>){return this.json(`/terminals/${encodeURIComponent(IdSchema.parse(id))}/input`,TerminalSessionSchema,{method:'POST',body:JSON.stringify(TerminalInputSchema.parse(input))});}
  closeTerminal(id:string){return this.json(`/terminals/${encodeURIComponent(IdSchema.parse(id))}/close`,TerminalSessionSchema,{method:'POST'});}
  saveTelegramCredential(id:string,token:string){return this.json(`/socials/${encodeURIComponent(id)}/telegram/credential`,ResourceSchema,{method:'POST',body:JSON.stringify(TelegramCredentialInputSchema.parse({token}))});}
  cancelWeChat(id:string,loginId:string){return this.json(`/socials/${encodeURIComponent(id)}/wechat/cancel`,OkSchema,{method:'POST',body:JSON.stringify({loginId:IdSchema.parse(loginId)})});}
  socialStatus(id:string){return this.json(`/socials/${encodeURIComponent(id)}/status`,SocialStatusSchema);}
  reconnectSocial(id:string){return this.json(`/socials/${encodeURIComponent(id)}/reconnect`,SocialStatusSchema,{method:'POST'});}
  beginWeChat(id:string){return this.json(`/socials/${encodeURIComponent(id)}/wechat/login`,WeChatLoginSchema,{method:'POST'});}
  pollWeChat(id:string,loginId:string,verifyCode?:string){return this.json(`/socials/${encodeURIComponent(id)}/wechat/poll`,WeChatLoginSchema,{method:'POST',body:JSON.stringify(WeChatPollSchema.parse({loginId,verifyCode}))});}
  health() {
    return this.json('/health', HealthSchema, undefined, false);
  }
  resources(kind?: ResourceKind) {
    return this.json(
      `/resources${kind ? `?kind=${kind}` : ''}`,
      z.array(ResourceSchema),
    );
  }
  createResource(input: ResourceInput) {
    return this.json('/resources', ResourceSchema, {
      method: 'POST',
      body: JSON.stringify(ResourceInputSchema.parse(input)),
    });
  }
  updateResource(resource: Resource, patch: ResourcePatch) {
    return this.json(
      `/resources/${encodeURIComponent(resource.id)}`,
      ResourceSchema,
      {
        method: 'PATCH',
        body: JSON.stringify({
          patch: ResourcePatchSchema.parse(patch),
          revision: resource.revision,
        }),
      },
    );
  }
  removeResource(id: string) {
    return this.json(`/resources/${encodeURIComponent(id)}`, OkSchema, {
      method: 'DELETE',
    });
  }
  bindings() {
    return this.json('/bindings', z.array(SessionBindingSchema));
  }
  createBinding(input: SessionBindingInput) {
    return this.json('/bindings', SessionBindingSchema, {
      method: 'POST',
      body: JSON.stringify(SessionBindingInputSchema.parse(input)),
    });
  }
  syncArchive() {
    return this.json('/archive/sync', ArchiveSyncResultSchema, {
      method: 'POST',
    });
  }
  search(input: SearchQuery) {
    return this.json('/context/search', SearchResultSchema, {
      method: 'POST',
      body: JSON.stringify(SearchQuerySchema.parse(input)),
    });
  }
  indexStatus(projectId: string) {
    return this.json(
      `/context/index/status?${new URLSearchParams({ projectId: IdSchema.parse(projectId) })}`,
      EmbeddingStatusSchema,
    );
  }
  rebuildIndex(projectId: string) {
    return this.json('/context/index/rebuild', ReindexResultSchema, {
      method: 'POST',
      body: JSON.stringify({ projectId: IdSchema.parse(projectId) }),
    });
  }
  fetchContext(id: string) {
    return this.json(
      `/context/${encodeURIComponent(id)}?neighbors=2`,
      z.array(ContextItemSchema),
    );
  }
  catchup(projectId: string, consumer: string) {
    return this.json(
      `/context/catchup?${new URLSearchParams({ projectId, consumer, limit: '30' })}`,
      ContextPageSchema,
    );
  }
  ack(projectId: string, consumer: string, through: number) {
    return this.json('/context/ack', CursorResultSchema, {
      method: 'POST',
      body: JSON.stringify(
        CursorAckSchema.parse({ projectId, consumer, through }),
      ),
    });
  }
  issueToken(input: TokenInput) {
    return this.json('/tokens', TokenResponseSchema, {
      method: 'POST',
      body: JSON.stringify(TokenInputSchema.parse(input)),
    });
  }
  revokeToken(id: string) {
    return this.json(
      `/tokens/${encodeURIComponent(IdSchema.parse(id))}`,
      OkSchema,
      { method: 'DELETE' },
    );
  }
  runs(threadId: string) {
    return this.json(
      `/runs?${new URLSearchParams({ threadId })}`,
      z.array(RunSchema),
    );
  }
  uploadAttachment(scope: AttachmentScope, file: File) {
    const input = attachmentInput(scope, file);
    const form = new FormData();
    form.set('projectId', input.projectId);
    form.set('threadId', input.threadId);
    form.set('file', file.type === input.mimeType ? file : new File([file], file.name, { type: input.mimeType }));
    return this.json('/attachments', AttachmentSchema, { method: 'POST', body: form }).then(attachment => {
      if (attachment.projectId !== input.projectId || attachment.threadId !== input.threadId)
        throw new ApiError('invalid_response', 'Core returned an attachment outside the requested conversation.');
      return attachment;
    });
  }
  attachment(scope: AttachmentScope, id: string, signal?: AbortSignal) {
    const attachmentId = IdSchema.parse(id);
    const projectId = IdSchema.parse(scope.projectId);
    const threadId = IdSchema.parse(scope.threadId);
    return this.json(`/attachments/${encodeURIComponent(attachmentId)}`, AttachmentSchema, { signal }).then(attachment => {
      if (attachment.id !== attachmentId || attachment.projectId !== projectId || attachment.threadId !== threadId)
        throw new ApiError('invalid_response', 'Core returned an attachment outside the requested conversation.');
      return attachment;
    });
  }
  async downloadAttachment(id: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.response(`/attachments/${encodeURIComponent(IdSchema.parse(id))}/file`, {
      signal, headers: { accept: 'application/octet-stream' },
    });
    return response.blob();
  }
  submitRun(input: RunInput) {
    const value = RunInputSchema.parse(input);
    return this.json('/runs', RunSchema, {
      method: 'POST',
      body: JSON.stringify(value),
    }).then(run => {
      if (!confirmsRun(run, value))
        throw new ApiError('invalid_response', 'Core returned a run that does not confirm this request and its attachments.');
      return run;
    });
  }
  run(id: string) {
    return this.json(`/runs/${encodeURIComponent(id)}`, RunSchema);
  }
  cancelRun(id: string) {
    return this.json(`/runs/${encodeURIComponent(id)}/cancel`, RunSchema, {
      method: 'POST',
    });
  }
  bindSocial(input: SocialBindingInput) {
    return this.json('/socials/bindings', ResourceSchema, {
      method: 'POST',
      body: JSON.stringify(SocialBindingInputSchema.parse(input)),
    });
  }
  async streamRun(
    id: string,
    signal: AbortSignal,
    onRun: (run: Run) => void,
  ): Promise<void> {
    const response = await this.response(
      `/runs/${encodeURIComponent(id)}/events`,
      { signal, headers: { accept: 'text/event-stream' } },
    );
    if (
      !response.headers.get('content-type')?.includes('text/event-stream') ||
      !response.body
    )
      throw new ApiError(
        'invalid_stream',
        'Core did not return a run event stream.',
      );
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(
          /\r\n/g,
          '\n',
        );
        if (buffer.length > 2_000_000)
          throw new ApiError(
            'invalid_stream',
            'Run event exceeds the supported size.',
          );
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const lines = frame.split('\n');
          if (!lines.some((line) => line.trim() === 'event: state')) continue;
          const data = lines
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          let body: unknown;
          try {
            body = JSON.parse(data);
          } catch {
            throw new ApiError(
              'invalid_stream',
              'Core returned an invalid run event.',
            );
          }
          const parsed = RunSchema.safeParse(body);
          if (!parsed.success || parsed.data.id !== id)
            throw new ApiError(
              'invalid_stream',
              'Core returned an invalid run event contract.',
            );
          onRun(parsed.data);
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return `${error.message} (${error.code})`;
  if (error instanceof z.ZodError)
    return error.issues.map((issue) => issue.message).join(' ');
  return error instanceof Error
    ? error.message
    : 'The request could not be completed.';
}
