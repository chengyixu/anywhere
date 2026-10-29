import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { AnywhereApiError, AnywhereClient } from '../client/index.js';
import { loadClientConfig, safeError } from '../client/config.js';
import { ResourceInputSchema, ResourcePatchSchema, type ResourceKind } from '../contracts/index.js';

export interface CliOptions {
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  signal?: AbortSignal;
}
const help = {
  commands: ['status', 'resources list|get|create|update|delete', 'enroll', 'bindings list', 'context search|fetch|catchup|ack|status', 'runs submit|get|list|cancel', 'archive sync', 'history list', 'token create|revoke', 'socials bind', 'mcp', 'connector', 'terminal-connector'],
  usage: [
    'resources create --data <ResourceInput JSON> | --file <path>',
    'resources update <id> --revision <n> --data <ResourcePatch JSON>',
    'enroll --name <name> [--parent <device>] [--data <source settings JSON>]',
    'history list',
    'context search <query> [--mode lexical|semantic|hybrid] [--limit <n>]',
    'context fetch <id> [--neighbors <n>]',
    'context catchup|status --consumer <session-id>',
    'context ack --consumer <session-id> --through <cursor>',
    'runs submit --thread <id> --input <text> [--request-id <stable-id>] [--mode discuss|work|attach] [--target <workspace-or-source-resource-id>]',
    'token create --subject <source-id> --label <name>',
    'socials bind --connection <id> --sender <id> --chat <id> --thread <id> [--topic <id>] [--topic-kind <kind>] [--mode discuss|work] [--target <id>]',
    'mcp --consumer <session-id>',
    'connector --connector-config <protected-file> [--once] [--poll-ms <n>]',
    'terminal-connector --connector-config <protected-file> [--once] [--poll-ms <n>]',
  ],
  configuration: 'ANYWHERE_URL + ANYWHERE_TOKEN, or --config <private per-user JSON file>; source token subjectId must be its source resource ID. All outputs are JSON. --json is accepted explicitly. Catchup/status never acknowledge context.',
};
function invalid(message = 'Invalid command arguments'): never { throw new AnywhereApiError('invalid_input', message); }
function parse(argv: string[], names: string[], positionalCount = 0) {
  const options: Record<string, { type: 'boolean' | 'string'; multiple?: boolean }> = { json: { type: 'boolean' }, help: { type: 'boolean' }, config: { type: 'string' } };
  for (const name of names) options[name] = { type: ['once'].includes(name) ? 'boolean' : 'string' };
  let parsed;
  try { parsed = parseArgs({ args: argv, options, strict: true, allowPositionals: true }); }
  catch { invalid(); }
  if (parsed.positionals.length !== positionalCount && !parsed.values.help) invalid('Wrong number of command arguments');
  return parsed;
}
type Values = Record<string, string | boolean | Array<string | boolean> | undefined>;
function str(values: Values, key: string): string | undefined { const value = values[key]; return typeof value === 'string' ? value : undefined; }
function required(values: Values, key: string): string { return str(values, key) || invalid(`Missing --${key}`); }
function num(values: Values, key: string, fallback?: number): number { const value = str(values, key); return value === undefined ? fallback ?? invalid(`Missing --${key}`) : /^-?\d+$/.test(value) ? Number(value) : invalid(`--${key} must be an integer`); }
async function data(values: Values): Promise<Record<string, unknown>> {
  const text = str(values, 'data'); const path = str(values, 'file');
  if (!!text === !!path) invalid('Provide exactly one of --data or --file');
  let value: unknown;
  try { value = JSON.parse(text ?? await readFile(path!, 'utf8')); }
  catch { invalid('Command data must contain valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Command data must be a JSON object');
  return value as Record<string, unknown>;
}

/** Entry point shared by the executable and hermetic command tests. Mutations have no retry loop. */
export async function runCli(argv: string[] = process.argv.slice(2), options: CliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? (text => process.stdout.write(text));
  const stderr = options.stderr ?? (text => process.stderr.write(text));
  const env = options.env ?? process.env;
  const emit = (value: unknown) => stdout(`${JSON.stringify(value)}\n`);
  try {
    if (!argv.length || argv[0] === '--help' || argv[0] === 'help') { emit(help); return 0; }
    const group = argv[0]!;
    const single = ['status', 'enroll', 'mcp', 'connector','terminal-connector'].includes(group);
    const command = single ? group : `${group} ${argv[1] ?? ''}`;
    const args = argv.slice(single ? 1 : 2);
    const specs: Record<string, [string[], number?]> = {
      status: [[]], 'resources list': [['kind']], 'resources get': [[], 1], 'resources create': [['data', 'file']], 'resources update': [['data', 'file', 'revision'], 1], 'resources delete': [[], 1],
      enroll: [['name', 'parent', 'data', 'file']], 'bindings list': [[]],
      'context search': [['limit', 'mode'], 1], 'context fetch': [['neighbors'], 1], 'context catchup': [['consumer', 'limit']], 'context ack': [['consumer', 'through']], 'context status': [['consumer']],
      'runs submit': [['thread', 'input', 'request-id', 'mode', 'target', 'data', 'file']], 'runs get': [[], 1], 'runs list': [['thread']], 'runs cancel': [[], 1], 'archive sync': [[]],
      'history list': [[]],
      'token create': [['subject', 'label']], 'token revoke': [[], 1], 'socials bind': [['connection', 'sender', 'chat', 'topic', 'topic-kind', 'thread', 'mode', 'target']],
      mcp: [['consumer']], connector: [['connector-config', 'once', 'poll-ms']], 'terminal-connector':[['connector-config','once','poll-ms']],
    };
    const spec = specs[command] ?? invalid('Unknown command; use --help');
    const { values, positionals } = parse(args, spec[0], spec[1] ?? 0);
    if (values.help) { emit(help); return 0; }
    const client = new AnywhereClient(await loadClientConfig(env, str(values, 'config')));
    let result: unknown;
    switch (command) {
      case 'status': result = { health: await client.health(), principal: await client.me() }; break;
      case 'resources list': result = await client.listResources(str(values, 'kind') as ResourceKind | undefined); break;
      case 'resources get': result = (await client.listResources()).find(resource => resource.id === positionals[0]); if (!result) throw new AnywhereApiError('not_found', 'Resource not found', 404); break;
      case 'resources create': result = await client.createResource(ResourceInputSchema.parse(await data(values))); break;
      case 'resources update': result = await client.updateResource(positionals[0]!, ResourcePatchSchema.parse(await data(values)), num(values, 'revision')); break;
      case 'resources delete': result = await client.removeResource(positionals[0]!); break;
      case 'enroll': {
        const settings = values.data || values.file ? await data(values) : {};
        result = await client.createResource(ResourceInputSchema.parse({ ...settings, kind: 'source', name: required(values, 'name'), ...(values.parent ? { parentId: str(values, 'parent') } : {}) })); break;
      }
      case 'bindings list': result = await client.listBindings(); break;
      case 'context search': {
        result = await client.search({ query: positionals[0]!, limit: num(values, 'limit', 12), mode: str(values, 'mode') as 'lexical' | 'semantic' | 'hybrid' | undefined }); break;
      }
      case 'context fetch': result = await client.fetchContext(positionals[0]!, num(values, 'neighbors', 2)); break;
      case 'context catchup': result = await client.catchup(required(values, 'consumer'), num(values, 'limit', 30)); break;
      case 'context ack': result = await client.ack({ consumer: required(values, 'consumer'), through: num(values, 'through') }); break;
      case 'context status': {
        const consumer = required(values, 'consumer'); const page = await client.catchup(consumer, 1);
        result = { consumer, cursor: page.cursor, hasMore: page.hasMore, pending: page.items.length > 0 }; break;
      }
      case 'runs submit': result = await client.submitRun(values.data || values.file ? await data(values) as Parameters<AnywhereClient['submitRun']>[0] : { threadId: required(values, 'thread'), input: required(values, 'input'), requestId: str(values, 'request-id') ?? randomUUID(), mode: str(values, 'mode') as 'discuss' | 'work' | 'attach' | undefined, targetId: str(values, 'target') }); break;
      case 'runs get': result = await client.getRun(positionals[0]!); break;
      case 'runs list': result = await client.listRuns(str(values, 'thread')); break;
      case 'runs cancel': result = await client.cancelRun(positionals[0]!); break;
      case 'archive sync': result = await client.syncArchive(); break;
      case 'history list': result = await client.historyInventory(); break;
      case 'token create': result = await client.createToken({ subjectId: required(values, 'subject'), label: required(values, 'label') }); break;
      case 'token revoke': result = await client.revokeToken(positionals[0]!); break;
      case 'socials bind': result = await client.bindSocial({ connectionId: required(values, 'connection'), senderId: required(values, 'sender'), chatId: required(values, 'chat'), threadId: required(values, 'thread'), topicId: str(values, 'topic'), topicKind: str(values, 'topic-kind'), ...(values.mode || values.target ? { execution: { mode: (str(values, 'mode') ?? 'discuss') as 'discuss' | 'work', ...(values.target ? { targetId: str(values, 'target') } : {}) } } : {}) }); break;
      case 'mcp': {
        const { startMcp } = await import('./mcp.js'); await startMcp(client, required(values, 'consumer')); return 0;
      }
      case 'terminal-connector': {
        const {loadConnectorConfig}=await import('./connector.js');const {runTerminalConnector}=await import('./terminal.js');
        result=await runTerminalConnector(client,await loadConnectorConfig(required(values,'connector-config')),{once:values.once===true,pollMs:num(values,'poll-ms',2000),signal:options.signal});break;
      }
      case 'connector': {
        const { loadConnectorConfig, runConnector } = await import('./connector.js');
        result = await runConnector(client, await loadConnectorConfig(required(values, 'connector-config')), { once: values.once === true, pollMs: num(values, 'poll-ms', 2000), signal: options.signal }); break;
      }
      default: invalid();
    }
    emit(result); return 0;
  } catch (error) { stderr(`${JSON.stringify(safeError(error))}\n`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort()); process.once('SIGTERM', () => controller.abort());
  process.exitCode = await runCli(process.argv.slice(2), { signal: controller.signal });
}
