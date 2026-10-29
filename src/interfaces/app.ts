import { createHash, randomBytes } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { NativeHistoryAdoptInputSchema, HistoryAdoptInputSchema, CursorAckSchema, IdSchema, ResourceInputSchema, ResourceKindSchema, ResourceUpdateSchema, RunInputSchema, RuntimeResultSchema, SearchQuerySchema, SessionBindingInputSchema, SocialBindingInputSchema, TokenInputSchema, type Principal } from '../contracts/index.js';
import { AppError, type Store } from '../domain/ports.js';
import type { AnywhereService } from '../application/service.js';
import type { SocialControl } from './social-control.js';
import {WeChatPollSchema} from '../contracts/index.js';
import {ownerContract,simulateOwner,SimulationInputSchema} from './simulation.js';
import type {AttachmentStore} from '../infrastructure/attachments/index.js';
import {AttachmentInputSchema,TelegramCredentialInputSchema} from '../contracts/index.js';
import type {TerminalBroker} from '../application/terminals.js';
import {registerTerminalRoutes} from './terminals.js';

export type ApiService = Pick<AnywhereService, 'health' | 'syncArchive' | 'search' | 'createRun' | 'cancelRun' | 'embeddingStatus' | 'reindex' | 'historyInventory' | 'adoptHistory' | 'adoptNativeHistory'>;
export interface AppOptions { store: Store; service: ApiService; corsOrigins?: string[]; webRoot?: string; ssePollMs?: number; terminals?:TerminalBroker; attachments?:AttachmentStore; socialControl?:SocialControl; telegramWebhook?:(connectionId:string,secret:string|undefined,update:unknown)=>Promise<{status:number;code?:string}>; }
type Env = { Variables: { principal: Principal; tokenHash: string } };
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const terminal = new Set(['completed', 'failed', 'cancelled', 'unknown']);
const integerQuery = (input: string | undefined, fallback: number, min: number, max: number) => {
  if (input === undefined) return fallback;
  if (!/^\d+$/.test(input)) throw new AppError('INVALID_INPUT', 'Invalid numeric query parameter');
  return z.number().int().min(min).max(max).parse(Number(input));
};
async function body<T>(context: Context, schema: z.ZodType<T>): Promise<T> {
  let input: unknown; try { input = await context.req.json(); } catch { throw new AppError('INVALID_JSON', 'Request body must be valid JSON'); }
  return schema.parse(input);
}
function id(context: Context, key = 'id'): string { return IdSchema.parse(context.req.param(key)); }
function requireAdmin(principal: Principal) { if (!principal.admin) throw new AppError('FORBIDDEN', 'Administrator grant required', 403); }

export function createApp(options: AppOptions) {
  const { store, service } = options;
  const app = new Hono<Env>();
  const origins = new Set(options.corsOrigins ?? []);
  app.use('/api/*', cors({ origin: origin => origins.has(origin) ? origin : undefined, allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'], allowHeaders: ['Authorization', 'Content-Type', 'Last-Event-ID'], exposeHeaders: [], credentials: false }));
  app.use('/api/*', bodyLimit({ maxSize: 11 * 1024 * 1024, onError: c => c.json({ error: { code: 'BODY_TOO_LARGE', message: 'Request exceeds the API size limit' } }, 413) }));
  app.use('/channels/*',bodyLimit({maxSize:1024*1024,onError:c=>c.json({error:{code:'BODY_TOO_LARGE',message:'Platform update exceeds the intake limit'}},413)}));
  app.post('/channels/telegram/:connectionId/webhook',async c=>{
    if(!options.telegramWebhook)return c.json({error:{code:'CHANNEL_UNCONFIGURED',message:'Social transports are not configured'}},503);
    const update=await body(c,z.unknown());const result=await options.telegramWebhook(IdSchema.parse(c.req.param('connectionId')),c.req.header('X-Telegram-Bot-Api-Secret-Token'),update);
    return c.json(result.code?{error:{code:result.code,message:'Platform update was not accepted'}}:{ok:true},result.status as 200);
  });
  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/health' && c.req.method === 'GET') return next();
    const match = /^Bearer ([^\s]+)$/.exec(c.req.header('Authorization') ?? '');
    const tokenHash = match?.[1] ? hashToken(match[1]) : '';
    const principal = tokenHash ? await store.authenticate(tokenHash) : null;
    if (!principal) throw new AppError('UNAUTHORIZED', 'A valid Anywhere bearer token is required', 401);
    c.set('principal', principal); c.set('tokenHash', tokenHash); await next();
  });
  app.onError((error, c) => {
    if (error instanceof z.ZodError) return c.json({ error: { code: 'INVALID_INPUT', message: 'Request does not match the API contract' } }, 400);
    if (error instanceof AppError) return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
    return c.json({ error: { code: 'INTERNAL_ERROR', message: 'The operation failed' } }, 500);
  });
  app.get('/api/health', async c => c.json(await service.health()));
  app.get('/api/me', c => c.json(c.get('principal')));
  app.get('/api/simulation/contract',c=>{requireAdmin(c.get('principal'));return c.json(ownerContract());});
  app.post('/api/simulation/execute',async c=>{requireAdmin(c.get('principal'));return c.json(simulateOwner(await body(c,SimulationInputSchema)));});
  app.post('/api/attachments',async c=>{if(!options.attachments)throw new AppError('ATTACHMENTS_UNCONFIGURED','Private file storage is not configured',503);const form=await c.req.formData();const file=form.get('file');if(!(file instanceof File))throw new AppError('INVALID_ATTACHMENT','A file is required');const input=AttachmentInputSchema.parse({projectId:form.get('projectId'),threadId:form.get('threadId'),name:file.name,mimeType:file.type||'text/plain'});const result=await options.attachments.create(c.get('principal'),input,Buffer.from(await file.arrayBuffer()),{signal:c.req.raw.signal,authorize:async()=>{const live=await store.authenticate(c.get('tokenHash'));if(!live)throw new AppError('UNAUTHORIZED','Token is no longer authorized',401);return live;}});return c.json(result,201);});
  app.get('/api/attachments/:id',async c=>{if(!options.attachments)throw new AppError('ATTACHMENTS_UNCONFIGURED','Private file storage is not configured',503);return c.json(await options.attachments.metadata(c.get('principal'),id(c)));});
  app.get('/api/attachments/:id/file',async c=>{if(!options.attachments)throw new AppError('ATTACHMENTS_UNCONFIGURED','Private file storage is not configured',503);const file=await options.attachments.read(c.get('principal'),id(c));c.header('Content-Type','application/octet-stream');c.header('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(file.metadata.name)}`);c.header('X-Content-Type-Options','nosniff');return c.body(file.bytes);});
  app.get('/api/resources', async c => c.json(await store.listResources(c.get('principal'), c.req.query('kind') === undefined ? undefined : ResourceKindSchema.parse(c.req.query('kind')))));
  app.get('/api/resources/:id', async c => c.json(await store.getResource(c.get('principal'), id(c))));
  app.post('/api/resources', async c => c.json(await store.createResource(c.get('principal'), await body(c, ResourceInputSchema)), 201));
  app.patch('/api/resources/:id', async c => { const input = await body(c, ResourceUpdateSchema); return c.json(await store.updateResource(c.get('principal'), id(c), input.patch, input.revision)); });
  app.delete('/api/resources/:id', async c => { await store.removeResource(c.get('principal'), id(c)); return c.json({ ok: true }); });
  app.get('/api/bindings', async c => c.json(await store.listBindings(c.get('principal'))));
  app.post('/api/bindings', async c => c.json(await store.createBinding(c.get('principal'), await body(c, SessionBindingInputSchema)), 201));
  app.get('/api/history', async c => { requireAdmin(c.get('principal')); c.header('Cache-Control', 'no-store'); return c.json(await service.historyInventory(c.get('principal'))); });
  app.post('/api/history/adopt', async c => { requireAdmin(c.get('principal')); c.header('Cache-Control', 'no-store'); return c.json(await service.adoptHistory(c.get('principal'), await body(c, HistoryAdoptInputSchema))); });
  app.post('/api/sources/:id/history/adopt', async c => { c.header('Cache-Control', 'no-store'); return c.json(await service.adoptNativeHistory(c.get('principal'), id(c), await body(c, NativeHistoryAdoptInputSchema))); });
  app.post('/api/archive/sync', async c => { requireAdmin(c.get('principal')); return c.json(await service.syncArchive(c.get('principal'))); });
  app.post('/api/context/search', async c => c.json(await service.search(c.get('principal'), await body(c, SearchQuerySchema))));
  app.get('/api/context/index/status',async c=>c.json(await service.embeddingStatus(c.get('principal'),IdSchema.parse(c.req.query('projectId')))));
  app.post('/api/context/index/rebuild',async c=>{const input=await body(c,z.object({projectId:IdSchema}));return c.json(await service.reindex(c.get('principal'),input.projectId));});
  app.get('/api/context/catchup', async c => {
    const principal = c.get('principal'), projectId = IdSchema.parse(c.req.query('projectId')), consumer = IdSchema.parse(c.req.query('consumer'));
    const limit = integerQuery(c.req.query('limit'), 30, 1, 100);
    return c.json(await store.listContext(principal, projectId, await store.getCursor(principal, consumer, projectId), limit));
  });
  app.get('/api/context/:id', async c => c.json(await store.fetchContext(c.get('principal'), id(c), integerQuery(c.req.query('neighbors'), 2, 0, 20))));
  app.post('/api/context/ack', async c => { const input = await body(c, CursorAckSchema); return c.json({ cursor: await store.ackCursor(c.get('principal'), input.consumer, input.projectId, input.through) }); });
  app.get('/api/runs', async c => c.json(await store.listRuns(c.get('principal'), IdSchema.optional().parse(c.req.query('threadId')), IdSchema.optional().parse(c.req.query('requestId')))));
  app.post('/api/runs', async c => c.json(await service.createRun(c.get('principal'), await body(c, RunInputSchema)), 202));
  app.get('/api/runs/:id', async c => c.json(await store.getRun(c.get('principal'), id(c))));
  app.post('/api/runs/:id/cancel', async c => c.json(await service.cancelRun(c.get('principal'), id(c))));
  app.get('/api/runs/:id/events', async c => {
    const principal = c.get('principal'), runId = id(c), initial = await store.getRun(principal, runId);
    c.header('Cache-Control', 'no-cache, no-transform'); c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async stream => {
      let current = initial, serialized = JSON.stringify(initial), count = 0;
      // Current durable state always goes first, including on reconnect with Last-Event-ID.
      await stream.writeSSE({ event: 'state', data: serialized, id: `${current.id}:${current.updatedAt}` });
      while (!terminal.has(current.state) && !stream.aborted) {
        await stream.sleep(options.ssePollMs ?? 1000); if (stream.aborted) break;
        // Revalidate revocation and scope; no token or grant is kept alive by the stream.
        const livePrincipal = await store.authenticate(c.get('tokenHash'));
        if (!livePrincipal) { await stream.writeSSE({ event: 'error', data: JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Token is no longer authorized' } }) }); break; }
        try { current = await store.getRun(livePrincipal, runId); }
        catch { await stream.writeSSE({ event: 'error', data: JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Run is no longer accessible' } }) }); break; }
        const next = JSON.stringify(current);
        if (next !== serialized) { serialized = next; await stream.writeSSE({ event: 'state', data: next, id: `${current.id}:${current.updatedAt}` }); }
        else if (++count % 15 === 0) await stream.writeSSE({ event: 'heartbeat', data: '{}' });
      }
    });
  });
  app.post('/api/socials/bindings', async c => c.json(await store.bindSocial(c.get('principal'), await body(c, SocialBindingInputSchema)), 201));
  const social=()=>{if(!options.socialControl)throw new AppError('CHANNEL_UNCONFIGURED','Social transport storage is not configured',503);return options.socialControl;};
  app.get('/api/socials/:id/status',async c=>c.json(await social().status(c.get('principal'),id(c))));
  app.post('/api/socials/:id/reconnect',async c=>c.json(await social().reconnect(c.get('principal'),id(c))));
  app.post('/api/socials/:id/wechat/login',async c=>{c.header('Cache-Control','no-store');return c.json(await social().begin(c.get('principal'),id(c)));});
  app.post('/api/socials/:id/telegram/credential',async c=>{c.header('Cache-Control','no-store');const input=await body(c,TelegramCredentialInputSchema);return c.json(await social().credential(c.get('principal'),id(c),input.token));});
  app.post('/api/socials/:id/wechat/cancel',async c=>{const input=await body(c,z.object({loginId:IdSchema}));await social().cancel(c.get('principal'),id(c),input.loginId);return c.json({ok:true});});
  app.post('/api/socials/:id/wechat/poll',async c=>{const input=await body(c,WeChatPollSchema);c.header('Cache-Control','no-store');return c.json(await social().poll(c.get('principal'),id(c),input.loginId,input.verifyCode));});
  if(options.terminals)registerTerminalRoutes(app,options.terminals);
  app.post('/api/runtime/:sourceId/claim', async c => c.json(await store.claimRuntime(c.get('principal'), id(c, 'sourceId'))));
  app.post('/api/runtime/:sourceId/tasks/:taskId/complete', async c => c.json(await store.completeRuntime(c.get('principal'), id(c, 'sourceId'), id(c, 'taskId'), await body(c, RuntimeResultSchema))));
  app.post('/api/tokens', async c => {
    const principal = c.get('principal'); requireAdmin(principal); const input = await body(c, TokenInputSchema);
    const token = randomBytes(32).toString('base64url');
    const tokenId = await store.issueScopedToken(principal, { ownerId: principal.ownerId, subjectId: input.subjectId, admin: false, projectIds: input.projectIds }, hashToken(token), input.label);
    c.header('Cache-Control', 'no-store'); return c.json({ id: tokenId, token }, 201);
  });
  app.delete('/api/tokens/:id', async c => { requireAdmin(c.get('principal')); await store.revokeToken(c.get('principal'), id(c)); return c.json({ ok: true }); });
  app.notFound(c => c.json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, 404));
  if (options.webRoot) app.get('*', async (c, next) => {
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) return next();
    let path: string; try { path = decodeURIComponent(c.req.path); } catch { return next(); }
    if (path.includes('\0') || path.includes('\\') || path.split('/').some(part => part === '..' || part.startsWith('.'))) return next();
    const root = await realpath(options.webRoot!);
    const inside = (target: string) => { const rel = relative(root, target); return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`); };
    let file = resolve(root, `.${path}`);
    try { file = await realpath(file); if (!inside(file) || !(await stat(file)).isFile()) throw new Error('not a file'); }
    catch { if (extname(path)) return next(); try { file = await realpath(resolve(root, 'index.html')); if (!inside(file)) return next(); } catch { return next(); } }
    const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
    const content = await readFile(file); c.header('Content-Type', types[extname(file)] ?? 'application/octet-stream'); c.header('X-Content-Type-Options', 'nosniff');
    return c.body(content);
  });
  return app;
}
