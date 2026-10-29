import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { IdSchema, schemas } from '../src/contracts/index.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const directory = resolve(root, 'contracts');
await mkdir(directory, { recursive: true });
const jsonSchemas = Object.fromEntries(Object.entries(schemas).map(([key, schema]) => [key, z.toJSONSchema(schema, { target: 'draft-7', io: 'output' })]));
await writeFile(resolve(directory, 'schemas.json'), `${JSON.stringify(jsonSchemas, null, 2)}\n`);
const time = '2026-10-14T00:00:00.000Z';
const context = { id: 'context-1', ownerId: 'owner-1', projectId: 'project-1', threadId: 'thread-1', sourceId: 'source-1', nativeSessionId: 'native-1', archiveId: 'archive-1', role: 'user', text: '那个手机上说的风控想法', occurredAt: time, sequence: 1, cut: false, metadata: { timestampOrigin: 'archive', platformId: '18446744073709551615' } };
const fixtures = {
  Resource: { id: 'project-1', ownerId: 'owner-1', kind: 'project', name: 'Contract fixture', enabled: true, config: {}, capabilities: [], revision: 1, createdAt: time, updatedAt: time },
  Principal: { ownerId: 'owner-1', subjectId: 'device-1', admin: false, projectIds: ['project-1'] },
  SessionBinding: { id: 'binding-1', ownerId: 'owner-1', sourceId: 'source-1', projectId: 'project-1', threadId: 'thread-1', agent: 'pi', nativeSessionId: 'native-1', gatewaySessionId: 'opaque-gateway-session-1', createdAt: time },
  ContextItem: context,
  ContextPage: { items: [context], cursor: 1, hasMore: false },
  SearchResult: { hits: [{ item: context, score: 0.032, methods: ['lexical', 'semantic'] }], semantic: 'ready' },
  Run: { id: 'run-1', ownerId: 'owner-1', projectId: 'project-1', threadId: 'thread-1', requestId: 'request-1', input: 'Recall the phone idea', output: 'The archived idea is available.', mode: 'discuss', state: 'completed', createdAt: time, updatedAt: time },
  Health: { status: 'degraded', version: '0.1.0', database: 'ready', agent: 'unconfigured', archive: 'unconfigured', embeddings: 'unconfigured' },
  ArchiveSyncResult: { imported: 1, bindings: 1, errors: [] },
  CursorResult: { cursor: 1 },
  RuntimeTask: { id: 'task-1', runId: 'run-1', targetId: 'workspace-1', input: 'Inspect current status', mode: 'work' },
  RuntimeResult: { state: 'unknown', output: '', error: 'Outcome was not acknowledged' },
  TokenResponse: { id: 'token-1', token: 'contract-fixture-token-not-a-real-secret' },
  Ok: { ok: true },
};
for (const [key, value] of Object.entries(fixtures)) {
  const schema = schemas[key as keyof typeof schemas];
  if (!schema) throw new Error(`Missing fixture schema ${key}`);
  schema.parse(value);
}
await writeFile(resolve(directory, 'fixtures.json'), `${JSON.stringify(fixtures, null, 2)}\n`);
const ref = (name: keyof typeof schemas) => ({ $ref: `#/components/schemas/${name}` });
const response = (name: keyof typeof schemas, many = false) => ({ description: 'Successful response', content: { 'application/json': { schema: many ? { type: 'array', items: ref(name) } : ref(name) } } });
const body = (name: keyof typeof schemas) => ({ required: true, content: { 'application/json': { schema: ref(name) } } });
const endpoint = (name: keyof typeof schemas, input?: keyof typeof schemas, many = false, code = '200') => ({ ...(input ? { requestBody: body(input) } : {}), responses: { [code]: response(name, many), default: response('ApiError') } });
const { $schema: _idSchema, ...idQuerySchema } = z.toJSONSchema(IdSchema, { target: 'draft-7', io: 'output' });
const paths = {
  '/api/health': { get: { ...endpoint('Health'), security: [] } },
  '/api/me': { get: endpoint('Principal') },
  '/api/resources': { get: endpoint('Resource', undefined, true), post: endpoint('Resource', 'ResourceInput', false, '201') },
  '/api/resources/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], patch: { requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['patch', 'revision'], properties: { patch: ref('ResourcePatch'), revision: { type: 'integer', minimum: 1 } } } } } }, responses: { '200': response('Resource'), default: response('ApiError') } }, delete: endpoint('Ok') },
  '/api/bindings': { get: endpoint('SessionBinding', undefined, true), post: endpoint('SessionBinding', 'SessionBindingInput', false, '201') },
  '/api/attachments':{post:{requestBody:{required:true,content:{'multipart/form-data':{schema:{type:'object',required:['projectId','threadId','file'],properties:{projectId:{type:'string'},threadId:{type:'string'},file:{type:'string',format:'binary'}}}}}},responses:{'201':response('Attachment'),default:response('ApiError')}}},
  '/api/attachments/{id}':{parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],get:endpoint('Attachment')},
  '/api/archive/sync': { post: endpoint('ArchiveSyncResult') },
  '/api/history': { get: endpoint('HistoryInventory') },
  '/api/history/adopt': { post: endpoint('HistoryAdoptResult', 'HistoryAdoptInput') },
  '/api/sources/{id}/history/adopt': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], post: endpoint('HistoryAdoptResult', 'NativeHistoryAdoptInput') },
  '/api/context/search': { post: endpoint('SearchResult', 'SearchQuery') },
  '/api/context/index/status':{get:{...endpoint('EmbeddingStatus'),parameters:[{name:'projectId',in:'query',required:true,schema:{type:'string'}}]}},
  '/api/context/index/rebuild':{post:{requestBody:{required:true,content:{'application/json':{schema:{type:'object',required:['projectId'],properties:{projectId:{type:'string'}}}}}},responses:{'200':response('ReindexResult'),default:response('ApiError')}}},
  '/api/context/catchup': { get: endpoint('ContextPage') },
  '/api/context/ack': { post: endpoint('CursorResult', 'CursorAck') },
  '/api/context/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], get: endpoint('ContextItem', undefined, true) },
  '/api/runs': { get: { ...endpoint('Run', undefined, true), parameters: ['threadId', 'requestId'].map(name => ({ name, in: 'query', required: false, schema: idQuerySchema })) }, post: endpoint('Run', 'RunInput', false, '202') },
  '/api/runs/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], get: endpoint('Run') },
  '/api/runs/{id}/cancel': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], post: endpoint('Run') },
  '/api/socials/bindings': { post: endpoint('Resource', 'SocialBindingInput', false, '201') },
  '/api/socials/{id}/status': { parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}], get:endpoint('SocialStatus') },
  '/api/socials/{id}/reconnect': { parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}], post:endpoint('SocialStatus') },
  '/api/socials/{id}/wechat/login': { parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}], post:endpoint('WeChatLogin') },
  '/api/socials/{id}/wechat/poll': { parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}], post:endpoint('WeChatLogin','WeChatPoll') },
  '/api/terminals':{post:endpoint('TerminalSession','TerminalOpenInput',false,'201')},
  '/api/terminals/{id}':{parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],get:endpoint('TerminalPage')},
  '/api/terminals/{id}/input':{parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],post:endpoint('TerminalSession','TerminalInput')},
  '/api/terminals/{id}/close':{parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],post:endpoint('TerminalSession')},
  '/api/runtime/{sourceId}/terminals/claim':{parameters:[{name:'sourceId',in:'path',required:true,schema:{type:'string'}}],post:{responses:{'200':{description:'Task or no pending terminal',content:{'application/json':{schema:{anyOf:[ref('TerminalTask'),{type:'null'}]}}}},default:response('ApiError')}}},
  '/api/runtime/{sourceId}/terminals/{id}/exchange':{parameters:['sourceId','id'].map(name=>({name,in:'path',required:true,schema:{type:'string'}})),post:endpoint('TerminalExchangeResult','TerminalExchange')},
  '/api/socials/{id}/telegram/credential':{parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],post:endpoint('Resource','TelegramCredentialInput')},
  '/api/socials/{id}/wechat/cancel':{parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],post:{requestBody:{required:true,content:{'application/json':{schema:{type:'object',required:['loginId'],properties:{loginId:{type:'string'}}}}}},responses:{'200':response('Ok'),default:response('ApiError')}}},
  '/api/tokens': { post: endpoint('TokenResponse', 'TokenInput', false, '201') },
  '/api/tokens/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], delete: endpoint('Ok') },
  '/api/runtime/{sourceId}/claim': { parameters: [{ name: 'sourceId', in: 'path', required: true, schema: { type: 'string' } }], post: { responses: { '200': { description: 'Task or no pending task', content: { 'application/json': { schema: { anyOf: [ref('RuntimeTask'), { type: 'null' }] } } } }, default: response('ApiError') } } },
  '/api/runtime/{sourceId}/tasks/{taskId}/complete': { parameters: ['sourceId', 'taskId'].map(name => ({ name, in: 'path', required: true, schema: { type: 'string' } })), post: endpoint('Run', 'RuntimeResult') },
};
const components = Object.fromEntries(Object.entries(jsonSchemas).map(([name, schema]) => { const { $schema: _, ...value } = schema; return [name, value]; }));
await writeFile(resolve(directory, 'openapi.json'), `${JSON.stringify({ openapi: '3.1.0', info: { title: 'Anywhere', version: '0.1.0' }, security: [{ bearerAuth: [] }], components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } }, schemas: components }, paths }, null, 2)}\n`);
console.log('Generated canonical JSON Schema, OpenAPI and wire fixtures.');
