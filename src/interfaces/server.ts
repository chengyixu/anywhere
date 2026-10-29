import { isAbsolute, resolve } from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {Api} from 'grammy';
import {TerminalBroker} from '../application/terminals.js';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { Pool } from 'pg';
import { AnywhereService } from '../application/service.js';
import { PrincipalSchema, type Principal } from '../contracts/index.js';
import { AppError, type Store } from '../domain/ports.js';
import { PostgresStore, bootstrapToken, migrate } from '../infrastructure/postgres/store.js';
import { GemmaEmbeddings, type GemmaConfig } from '../infrastructure/embeddings/gemma.js';
import { MagpieArchiveReader, type MagpieArchiveConfig } from '../infrastructure/magpie/archive.js';
import { MagpieHistoryReader } from '../infrastructure/magpie/history.js';
import { PiAgentRunner, type PiAgentConfig } from '../infrastructure/pi/runner.js';
import { createApp } from './app.js';
import { startWorkerSupervisor } from './worker.js';
import { startMaintenance } from './maintenance.js';
import {startIndexSupervisor} from './indexer.js';
import { ChannelManager } from '../channels/manager.js';
import { PostgresChannelState, PostgresChannelSecrets } from '../infrastructure/channel-state/index.js';
import { createSocialSupervisor } from '../infrastructure/channel-state/supervisor.js';
import {SocialControl} from './social-control.js';
import {WeixinQrLogin} from '../channels/weixin-qr.js';
import {AttachmentStore,LocalMediaExtractor,type LocalMediaExtractorOptions} from '../infrastructure/attachments/index.js';
import {loadServerEnvironment} from './secrets.js';
import {createSocialMedia} from '../infrastructure/attachments/social.js';
import {SshMagpieArchiveReader,type SshMagpieArchiveConfig} from '../infrastructure/magpie/ssh-archive.js';

export interface ServerConfig {
  databaseUrl: string; schema?: string; host: string; port: number; corsOrigins: string[]; webRoot?: string;
  migrate: boolean; worker: boolean; workerIntervalMs: number;
  bootstrap?: { principal: Principal; token: string };
  channelKey?: Buffer; channelOwnerId?: string; stateDir?:string; extractor?:LocalMediaExtractorOptions;
  agent?: Omit<PiAgentConfig, 'store'>; archive?: MagpieArchiveConfig; archiveSsh?:SshMagpieArchiveConfig; embeddings?: GemmaConfig;
}
export interface ServerRuntime { store: Store; service: AnywhereService; config: ServerConfig; }
export interface ServerExtension { stop(): Promise<void>; }
/** Main may attach durable channel state/social supervision at this explicit boundary. */
export interface ServerHooks { start?: (runtime: ServerRuntime) => Promise<ServerExtension>; }
function requiredGroup(env: NodeJS.ProcessEnv, keys: string[]): boolean {
  if (!keys.some(key => env[key]?.trim())) return false;
  if (keys.some(key => !env[key]?.trim())) throw new AppError('SERVER_UNCONFIGURED', `Complete configuration is required for ${keys.join(', ')}`, 503);
  return true;
}
function number(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  if (env[key] === undefined) return fallback;
  if (!/^\d+$/.test(env[key]!)) throw new AppError('INVALID_CONFIG', `${key} must be an integer`);
  const value = Number(env[key]); if (!Number.isSafeInteger(value) || value < min || value > max) throw new AppError('INVALID_CONFIG', `${key} exceeds its supported bounds`);
  return value;
}
function url(input: string, name: string) {
  try { const value = new URL(input); if (!['http:', 'https:'].includes(value.protocol) || value.username || value.password || value.hash) throw new Error(); }
  catch { throw new AppError('INVALID_CONFIG', `${name} must be an HTTP URL without embedded credentials`); }
  return input;
}
function flag(env: NodeJS.ProcessEnv, key: string, fallback = false): boolean {
  if (env[key] === undefined) return fallback;
  if (!['0', '1'].includes(env[key]!)) throw new AppError('INVALID_CONFIG', `${key} must be 0 or 1`);
  return env[key] === '1';
}
export function readServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
  if (!env.ANYWHERE_DATABASE_URL) throw new AppError('SERVER_UNCONFIGURED', 'ANYWHERE_DATABASE_URL must be explicitly configured', 503);
  try { if (!['postgres:', 'postgresql:'].includes(new URL(env.ANYWHERE_DATABASE_URL).protocol)) throw new Error(); }
  catch { throw new AppError('INVALID_CONFIG', 'ANYWHERE_DATABASE_URL must be a PostgreSQL URL'); }
  if (env.ANYWHERE_DB_SCHEMA && !/^[a-z][a-z0-9_]{0,62}$/.test(env.ANYWHERE_DB_SCHEMA)) throw new AppError('INVALID_CONFIG', 'Invalid database schema');
  const corsOrigins = (env.ANYWHERE_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  for (const origin of corsOrigins) { url(origin, 'CORS origin'); if (new URL(origin).origin !== origin) throw new AppError('INVALID_CONFIG', 'CORS requires exact origins'); }
  if (env.ANYWHERE_WEB_ROOT && !isAbsolute(env.ANYWHERE_WEB_ROOT)) throw new AppError('INVALID_CONFIG', 'ANYWHERE_WEB_ROOT must be absolute');
  const config: ServerConfig = { databaseUrl: env.ANYWHERE_DATABASE_URL, schema: env.ANYWHERE_DB_SCHEMA, host: env.ANYWHERE_HOST ?? '127.0.0.1', port: number(env, 'ANYWHERE_PORT', 4875, 0, 65535), corsOrigins, webRoot: env.ANYWHERE_WEB_ROOT ?? fileURLToPath(new URL('../../web/dist', import.meta.url)), migrate: flag(env, 'ANYWHERE_MIGRATE'), worker: flag(env, 'ANYWHERE_WORKER_ENABLED', true), workerIntervalMs: number(env, 'ANYWHERE_WORKER_INTERVAL_MS', 1000, 1, 60000) };
  if (env.ANYWHERE_BOOTSTRAP_TOKEN?.trim()) {
    requiredGroup(env, ['ANYWHERE_BOOTSTRAP_TOKEN', 'ANYWHERE_OWNER_ID']);
    if (env.ANYWHERE_BOOTSTRAP_TOKEN.length < 32 || /\s/.test(env.ANYWHERE_BOOTSTRAP_TOKEN)) throw new AppError('INVALID_CONFIG', 'Bootstrap token must contain at least 32 non-whitespace characters');
    config.bootstrap = { token: env.ANYWHERE_BOOTSTRAP_TOKEN, principal: PrincipalSchema.parse({ ownerId: env.ANYWHERE_OWNER_ID, subjectId: env.ANYWHERE_BOOTSTRAP_SUBJECT_ID ?? env.ANYWHERE_OWNER_ID, admin: true, projectIds: [] }) };
  }
  if (requiredGroup(env, ['MAGPIE_API_URL', 'MAGPIE_API_KEY', 'MAGPIE_MODEL'])) {
    if (!env.ANYWHERE_STATE_DIR?.trim()) throw new AppError('SERVER_UNCONFIGURED', 'ANYWHERE_STATE_DIR is required for persistent Pi sessions', 503);
    config.agent = { apiUrl: url(env.MAGPIE_API_URL!, 'MAGPIE_API_URL'), apiKey: env.MAGPIE_API_KEY!, model: env.MAGPIE_MODEL!, sessionDir: resolve(env.ANYWHERE_STATE_DIR, 'pi-sessions'), agentDir: env.ANYWHERE_PI_AGENT_DIR ? resolve(env.ANYWHERE_PI_AGENT_DIR) : undefined, timeoutMs: number(env, 'ANYWHERE_AGENT_TIMEOUT_MS', 120000, 1, 3600000) };
  }
  if (requiredGroup(env, ['MAGPIE_ADMIN_URL', 'MAGPIE_ADMIN_KEY'])) config.archive = { adminUrl: url(env.MAGPIE_ADMIN_URL!, 'MAGPIE_ADMIN_URL'), adminKey: env.MAGPIE_ADMIN_KEY!,cookieName:env.MAGPIE_ADMIN_COOKIE_NAME?.trim()||undefined };
  if(env.MAGPIE_ARCHIVE_SSH_HOST?.trim()){
    if(config.archive)throw new AppError('INVALID_CONFIG','Choose one explicit Magpie archive transport');
    if(!/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,180}$/.test(env.MAGPIE_ARCHIVE_SSH_HOST)||env.MAGPIE_ARCHIVE_CONTAINER&&!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(env.MAGPIE_ARCHIVE_CONTAINER))throw new AppError('INVALID_CONFIG','Use an explicit trusted SSH host and container');
    config.archiveSsh={host:env.MAGPIE_ARCHIVE_SSH_HOST,container:env.MAGPIE_ARCHIVE_CONTAINER??'magpie-prod'};
  }
  if ((env.GEMMA_EMBEDDINGS_URL?.trim() || env.GEMMA_MODEL?.trim()) && requiredGroup(env, ['GEMMA_EMBEDDINGS_URL', 'GEMMA_MODEL', 'GEMMA_DIMENSIONS'])) config.embeddings = { endpoint: url(env.GEMMA_EMBEDDINGS_URL!, 'GEMMA_EMBEDDINGS_URL'), model: env.GEMMA_MODEL!, dimensions: number(env, 'GEMMA_DIMENSIONS', 0, 1, 4096), apiKey: env.GEMMA_API_KEY };
  if(env.ANYWHERE_CHANNEL_KEY?.trim()){
    if(!env.ANYWHERE_OWNER_ID?.trim())throw new AppError('SERVER_UNCONFIGURED','ANYWHERE_OWNER_ID is required for social supervision',503);
    const key=Buffer.from(env.ANYWHERE_CHANNEL_KEY,'base64');
    if(key.length!==32)throw new AppError('INVALID_CONFIG','ANYWHERE_CHANNEL_KEY must encode exactly 32 bytes');
    config.channelKey=key;config.channelOwnerId=env.ANYWHERE_OWNER_ID;
  }
  if(env.ANYWHERE_STATE_DIR?.trim())config.stateDir=resolve(env.ANYWHERE_STATE_DIR);
  const pdf=requiredGroup(env,['ANYWHERE_PDFTOTEXT_PATH','ANYWHERE_PDFINFO_PATH']);
  const ocr=requiredGroup(env,['ANYWHERE_TESSERACT_PATH','ANYWHERE_TESSDATA_PATH','ANYWHERE_OCR_LANGUAGES']);
  const speech=requiredGroup(env,['ANYWHERE_FFMPEG_PATH','ANYWHERE_FFPROBE_PATH','ANYWHERE_WHISPER_PATH','ANYWHERE_WHISPER_MODEL_PATH']);
  if(pdf||ocr||speech){
    if(!config.stateDir)throw new AppError('SERVER_UNCONFIGURED','ANYWHERE_STATE_DIR is required for local extraction',503);
    const languages=(env.ANYWHERE_OCR_LANGUAGES??'').split(',').map(v=>v.trim()).filter(Boolean);
    if(ocr&&(!languages.length||languages.some(v=>!['eng','chi_sim','chi_tra'].includes(v))))throw new AppError('INVALID_CONFIG','Select installed OCR language data');
    const paths=[...(pdf?[env.ANYWHERE_PDFTOTEXT_PATH!,env.ANYWHERE_PDFINFO_PATH!]:[]),...(ocr?[env.ANYWHERE_TESSERACT_PATH!,env.ANYWHERE_TESSDATA_PATH!]:[]),...(speech?[env.ANYWHERE_FFMPEG_PATH!,env.ANYWHERE_FFPROBE_PATH!,env.ANYWHERE_WHISPER_PATH!,env.ANYWHERE_WHISPER_MODEL_PATH!]:[])];
    if(paths.some(v=>!isAbsolute(v)||v.includes('\0')))throw new AppError('INVALID_CONFIG','Extractor paths must be explicit and absolute');
    config.extractor={tempRoot:resolve(config.stateDir,'extraction-jobs'),...(pdf?{pdf:{pdftotextPath:env.ANYWHERE_PDFTOTEXT_PATH!,pdfinfoPath:env.ANYWHERE_PDFINFO_PATH!}}:{}),...(ocr?{ocr:{tesseractPath:env.ANYWHERE_TESSERACT_PATH!,tessdataPath:env.ANYWHERE_TESSDATA_PATH!,languages}}:{}),...(speech?{speech:{ffmpegPath:env.ANYWHERE_FFMPEG_PATH!,ffprobePath:env.ANYWHERE_FFPROBE_PATH!,whisperPath:env.ANYWHERE_WHISPER_PATH!,modelPath:env.ANYWHERE_WHISPER_MODEL_PATH!,language:'auto' as const}}:{})};
  }
  return config;
}
export async function closeHttpServer(server: ReturnType<typeof serve>): Promise<void> {
  const closed = new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  if ('closeAllConnections' in server) server.closeAllConnections();
  await closed;
}
export async function startServer(config: ServerConfig, hooks: ServerHooks = {}, environment:NodeJS.ProcessEnv=process.env) {
  const pool = new Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 10000 });
  const store = new PostgresStore(pool, { schema: config.schema });
  let extension: ServerExtension | undefined;
  try {
    if (config.migrate) await migrate(pool, { schema: config.schema });
    if (!await store.health()) throw new AppError('DATABASE_UNAVAILABLE', 'Configured database is unavailable', 503);
    if (config.bootstrap) await bootstrapToken(store, config.bootstrap.principal, config.bootstrap.token);
    const attachments=config.stateDir?new AttachmentStore({pool,store,schema:config.schema,root:resolve(config.stateDir,'attachments'),extractor:config.extractor?new LocalMediaExtractor(config.extractor):undefined}):undefined;
    const owners = config.archive ? await store.ownerPrincipals() : [];
    const ownerIds = [...new Set(owners.map(principal => principal.ownerId))];
    const magpieOwnerId = ownerIds.length === 1 ? ownerIds[0] : undefined;
    const magpieHistory = config.archive ? new MagpieHistoryReader({ ...config.archive, ...(magpieOwnerId ? { contextOwnerId: magpieOwnerId } : {}) }) : undefined;
    const service = new AnywhereService({ store,attachments, history: magpieHistory, magpieContext: magpieHistory, magpieOwnerId, archive: config.archive ? new MagpieArchiveReader(config.archive) : config.archiveSsh?new SshMagpieArchiveReader(config.archiveSsh):undefined, embeddings: config.embeddings ? new GemmaEmbeddings(config.embeddings) : undefined, agent: config.agent ? new PiAgentRunner(config.agent) : undefined });
    extension = await hooks.start?.({ store, service, config });
    const channelSecrets=config.channelKey?new PostgresChannelSecrets(pool,{schema:config.schema,key:config.channelKey,environment}):undefined;
    const manager=channelSecrets?new ChannelManager({
      state:new PostgresChannelState(pool,{schema:config.schema}),secrets:channelSecrets,
      authorize:route=>service.authorizeSocial(route),admit:input=>service.admitSocial(input),
      media:attachments?createSocialMedia({pool,store,attachments,schema:config.schema}):undefined,
    }):undefined;
    const socialControl=manager&&channelSecrets?new SocialControl({store,manager,telegramSetup:async(resource,token)=>{
      let identity:{id:number};try{identity=await new Api(token,{timeoutSeconds:15}).getMe();}catch{throw new AppError('TELEGRAM_CREDENTIAL_REJECTED','Telegram could not verify the supplied bot credential',400);}
      const accountId=String(identity.id);if(typeof resource.config.accountId==='string'&&resource.config.accountId!==accountId)throw new AppError('ACCOUNT_IDENTITY_CHANGED','Create a new connection for a different bot account',409);
      const pinned=(await pool.query<{account_id:string}>(`SELECT account_id FROM ${store.schema}.channel_identity WHERE connection_id=$1`,[resource.id])).rows[0];if(pinned&&pinned.account_id!==`telegram:${accountId}`)throw new AppError('ACCOUNT_IDENTITY_CHANGED','Create a new connection for a different bot account',409);
      const credentialRef=`TG_${createHash('sha256').update(resource.id+randomUUID()).digest('hex').toUpperCase()}`;await channelSecrets.saveCredential(credentialRef,token);return{accountId,credentialRef};
    },qrFactory:resource=>{
      const ref=resource.config.credentialRef;if(typeof ref!=='string')throw new AppError('INVALID_CONFIG','Protected WeChat credential reference required');
      const stagedRef=`WX_${createHash('sha256').update(resource.id+randomUUID()).digest('hex').toUpperCase()}`;
      return new WeixinQrLogin({credentialRef:stagedRef,appId:typeof resource.config.appId==='string'?resource.config.appId:'bot',clientVersion:typeof resource.config.clientVersion==='string'?resource.config.clientVersion:'2.4.10'},channelSecrets);
    }}):undefined;
    const socials=manager?createSocialSupervisor({principal:{ownerId:config.channelOwnerId!,subjectId:'social-supervisor',admin:true,projectIds:[]},service,manager}):undefined;
    const terminals=new TerminalBroker(store);const terminalSweep=setInterval(()=>terminals.sweep(),1000);terminalSweep.unref();
    const app = createApp({ store, service, terminals, corsOrigins: config.corsOrigins, webRoot: config.webRoot,attachments,socialControl,telegramWebhook:manager?(id,secret,update)=>manager.acceptTelegramWebhook(id,secret,update):undefined });
    const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port });
    await new Promise<void>((ready, reject) => { if (server.listening) ready(); else { server.once('listening', ready); server.once('error', reject); } });
    const worker = config.worker ? startWorkerSupervisor(service, { intervalMs: config.workerIntervalMs }) : undefined;
    const indexer=config.worker?startIndexSupervisor(service):undefined;
    const maintenance=config.worker?startMaintenance({
      refreshArchive:async()=>{const result=await service.refreshArchives();if(result.errors.length)console.error(`Anywhere archive refresh: ${result.errors.length} binding(s) unavailable`);},
      socials:async()=>{await socials?.tick();},
    }):undefined;
    let closing: Promise<void> | undefined;
    return { app, server, store, service, close() {
      closing ??= (async () => {
        clearInterval(terminalSweep);terminals.stop();
        const closed = closeHttpServer(server);
        await Promise.all([worker?.stop(),maintenance?.stop(),indexer?.stop()]); await socials?.stop(); await socialControl?.stop(); await extension?.stop(); await closed; await store.close();
      })();
      return closing;
    } };
  } catch (error) { await extension?.stop(); await store.close(); throw error; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const environment=await loadServerEnvironment(process.env);
    // Channel references resolve from this same explicit protected environment.
    const runtime = await startServer(readServerConfig(environment), {}, environment);
    const address = runtime.server.address();
    console.log(`Anywhere listening on ${typeof address === 'object' && address ? `${address.address}:${address.port}` : 'configured address'}`);
    const shutdown = () => { void runtime.close().then(() => { process.exitCode = 0; }, () => { console.error('Anywhere shutdown failed'); process.exitCode = 1; }); };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  } catch (error) { console.error(error instanceof AppError ? `${error.code}: ${error.message}` : 'Anywhere startup failed'); process.exitCode = 1; }
}
