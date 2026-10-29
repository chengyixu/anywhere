import { useEffect, useState, type FormEvent } from 'react';
import {
  ResourceInputSchema,
  SocialExecutionSchema,
  type SocialExecution,
  type ArchiveSyncResult,
  type Health,
  type Principal,
  type Resource,
  type ResourceKind,
  type SessionBinding,
  type TokenResponse,
} from '../../../src/contracts/index.js';
import { AnywhereApi, errorMessage } from '../shared/api.js';
import { dateTime, Dialog, Empty, Field, Notice } from '../ui.js';
import {SocialConnection} from './SocialConnection.js';

type Changes = {
  onSaved: (value: Resource) => void;
  onRemoved: (id: string) => void;
};
const resourceTabs: Record<string, ResourceKind> = {
  Projects: 'project',
  Threads: 'thread',
  Devices: 'device',
  Sources: 'source',
  Workspaces: 'workspace',
  Socials: 'social',
  Deployments: 'deployment',
};
const resourceHelp: Record<ResourceKind, string> = {
  project: 'Shared knowledge and access boundaries for your work.',
  thread: 'Conversations grouped under a project.',
  device:
    'Registered machines and devices. Registration does not establish live connectivity.',
  source:
    'Native products and adapters. Register only capabilities the connector implements.',
  workspace:
    'Project working copies connected to a source and an explicit native target.',
  social:
    'Telegram and WeChat connection configuration and approved conversation routes.',
  deployment:
    'Deployment metadata. These records do not change or migrate the active core.',
};
function socialWorkTargets(resources: Resource[], projectId: string): Resource[] {
  const byId = new Map(resources.map(value => [value.id, value]));
  const project = byId.get(projectId);
  function available(resource: Resource): boolean {
    const seen = new Set<string>();
    let current: Resource | undefined = resource;
    while (current) {
      if (seen.has(current.id) || !current.enabled || current.config.removed === true || current.ownerId !== project?.ownerId) return false;
      seen.add(current.id);
      if (current.parentId && !byId.has(current.parentId)) return false;
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return true;
  }
  if (project?.kind !== 'project' || !available(project)) return [];
  return resources.filter(target => {
    if (!['source', 'workspace'].includes(target.kind) || !available(target) || typeof target.config.nativeTargetId !== 'string' || !target.config.nativeTargetId.trim() || target.config.nativeTargetId.length > 256) return false;
    if (target.kind === 'workspace' ? target.parentId !== projectId : target.config.projectId !== projectId) return false;
    if (target.kind === 'workspace' && target.capabilities.length > 0 && !target.capabilities.includes('runtime.prompt')) return false;
    const source = target.kind === 'source' ? target : byId.get(String(target.config.sourceId));
    if (source?.kind !== 'source' || !available(source) || !source.capabilities.includes('runtime.prompt')) return false;
    if (typeof source.config.projectId === 'string' && source.config.projectId !== projectId) return false;
    const parent = source.parentId ? byId.get(source.parentId) : undefined;
    return parent?.kind !== 'project' || parent.id === projectId;
  });
}
function SocialExecutionFields({ execution, targets, disabled, onChange }: {
  execution: unknown;
  targets: Resource[];
  disabled?: boolean;
  onChange: (value: Partial<SocialExecution>) => void;
}) {
  const parsed = SocialExecutionSchema.safeParse(execution ?? {});
  const draft = execution && typeof execution === 'object' ? execution as Record<string, unknown> : {};
  const mode = parsed.success ? parsed.data.mode : draft.mode;
  const targetId = typeof draft.targetId === 'string' ? draft.targetId : '';
  return (
    <div className="route-fields">
      <Field label="Execution mode" help="Discuss answers using memory fetched from the core. Work executes using the same memory on hosted Pi by default.">
        <select value={typeof mode === 'string' ? mode : ''} disabled={disabled} onChange={event => onChange({ mode: SocialExecutionSchema.shape.mode.parse(event.target.value) })}>
          <option value="discuss">Discuss</option>
          <option value="work">Work</option>
        </select>
      </Field>
      {mode === 'work' && (
        <Field label="Native agent target" help="Hosted Pi runs in the cloud. Optionally choose a native agent while its connector is online.">
          <select disabled={disabled} value={targetId} onChange={event => onChange({ mode: 'work', ...(event.target.value ? { targetId: event.target.value } : {}) })}>
            <option value="">Hosted Pi (cloud default)</option>
            {targetId && !targets.some(target => target.id === targetId) && <option value={targetId} disabled>Selected native target unavailable</option>}
            {targets.map(target => <option key={target.id} value={target.id}>{target.name} ({target.kind})</option>)}
          </select>
        </Field>
      )}
    </div>
  );
}
export function ResourceEditor({
  api,
  kind,
  resource,
  resources,
  parentId,
  onSaved,
  onCancel,
}: {
  api: AnywhereApi;
  kind: ResourceKind;
  resource?: Resource;
  resources: Resource[];
  parentId?: string;
  onSaved: (value: Resource) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(resource?.name ?? '');
  const [enabled, setEnabled] = useState(resource?.enabled ?? true);
  const [parent, setParent] = useState(resource?.parentId ?? parentId ?? '');
  const [config, setConfig] = useState(
    JSON.stringify(resource?.config ?? {}, null, 2),
  );
  const [capabilities, setCapabilities] = useState(
    resource?.capabilities.join(', ') ?? '',
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const simple = kind === 'project' || kind === 'thread';
  let editableConfig: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(config);
    if (value && typeof value === 'object' && !Array.isArray(value))
      editableConfig = value as Record<string, unknown>;
  } catch {
    /* The form reports malformed JSON on submit. */
  }
  function updateConfig(key: string, value: string) {
    if (editableConfig) {
      const next = { ...editableConfig };
      if (value.trim()) next[key] = value;
      else delete next[key];
      setConfig(JSON.stringify(next, null, 2));
    }
  }
  const socialBinding = kind === 'social' && resource?.config.connectionId !== undefined;
  const workTargets = socialWorkTargets(resources, parent);
  const execution = SocialExecutionSchema.safeParse(editableConfig?.execution ?? {});
  const executionUnavailable = socialBinding && (!execution.success || (execution.data.mode === 'work' && execution.data.targetId !== undefined && !workTargets.some(target => target.id === execution.data.targetId)));
  const parents = resources.filter(
    (value) =>
      value.enabled &&
      value.id !== resource?.id &&
      (kind === 'thread' || kind === 'social'
        ? value.kind === 'project'
        : kind === 'source'
          ? ['project', 'device'].includes(value.kind)
          : ['project', 'device', 'source'].includes(value.kind)),
  );
  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(config);
      } catch {
        throw new Error('Configuration must be a valid JSON object.');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('Configuration must be a valid JSON object.');
      const value = ResourceInputSchema.parse({
        kind,
        name,
        enabled,
        ...(parent ? { parentId: parent } : {}),
        config: socialBinding
          ? { ...parsed, execution: SocialExecutionSchema.parse((parsed as Record<string, unknown>).execution ?? {}) }
          : parsed,
        capabilities: capabilities
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean),
      });
      if (executionUnavailable) throw new Error('Choose Hosted Pi or an available native agent for this project.');
      if (
        resource?.config.connectionId === undefined &&
        kind === 'social' &&
        (!['telegram', 'wechat'].includes(String(value.config.platform)) ||
          typeof value.config.credentialRef !== 'string' ||
          !value.config.credentialRef.trim())
      )
        throw new Error(
          'Social connections need platform telegram or wechat and a protected credentialRef.',
        );
      const result = resource
        ? await api.updateResource(resource, {
            name: value.name,
            enabled: value.enabled,
            config: value.config,
            capabilities: value.capabilities,
            ...(value.parentId ? { parentId: value.parentId } : {}),
          })
        : await api.createResource(value);
      onSaved(result);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="editor-form" onSubmit={submit}>
      <Field
        label={
          simple
            ? kind === 'project'
              ? 'Project name'
              : 'Thread name'
            : 'Name'
        }
      >
        <input
          required
          autoFocus
          maxLength={160}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      {['thread', 'source', 'workspace', 'social'].includes(kind) && (
        <Field
          label="Parent resource"
          help={
            resource?.parentId
              ? 'The API does not support clearing an existing parent.'
              : undefined
          }
        >
          <select
            value={parent}
            required={kind === 'thread'}
            onChange={(event) => setParent(event.target.value)}
          >
            <option value="" disabled={!!resource?.parentId}>
              {kind === 'thread' ? 'Choose a project' : 'No parent'}
            </option>
            {parents.map((value) => (
              <option value={value.id} key={value.id}>
                {value.name} ({value.kind})
              </option>
            ))}
          </select>
        </Field>
      )}
      <label className="checkbox-field">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        Enabled
      </label>
      {!simple && (
        <>
          {socialBinding && (
            <SocialExecutionFields
              execution={editableConfig?.execution}
              targets={workTargets}
              disabled={!editableConfig}
              onChange={value => {
                if (editableConfig) setConfig(JSON.stringify({ ...editableConfig, execution: value }, null, 2));
              }}
            />
          )}
          {(kind === 'source' || kind === 'workspace') && (
            <div className="route-fields">
              <h3>Native runtime route</h3>
              {kind === 'source' ? (
                <Field label="Runtime project">
                  <select
                    value={
                      typeof editableConfig?.projectId === 'string'
                        ? editableConfig.projectId
                        : ''
                    }
                    disabled={!editableConfig}
                    onChange={(event) =>
                      updateConfig('projectId', event.target.value)
                    }
                  >
                    <option value="">No runtime project</option>
                    {resources
                      .filter(
                        (value) => value.kind === 'project' && value.enabled,
                      )
                      .map((value) => (
                        <option key={value.id} value={value.id}>
                          {value.name}
                        </option>
                      ))}
                  </select>
                </Field>
              ) : (
                <Field label="Runtime source">
                  <select
                    value={
                      typeof editableConfig?.sourceId === 'string'
                        ? editableConfig.sourceId
                        : ''
                    }
                    disabled={!editableConfig}
                    onChange={(event) =>
                      updateConfig('sourceId', event.target.value)
                    }
                  >
                    <option value="">Choose a source</option>
                    {resources
                      .filter(
                        (value) => value.kind === 'source' && value.enabled,
                      )
                      .map((value) => (
                        <option key={value.id} value={value.id}>
                          {value.name}
                        </option>
                      ))}
                  </select>
                </Field>
              )}
              <Field
                label="Native target ID"
                help="The connector’s explicitly registered target. Required to offer this route in chat."
              >
                <input
                  maxLength={256}
                  value={
                    typeof editableConfig?.nativeTargetId === 'string'
                      ? editableConfig.nativeTargetId
                      : ''
                  }
                  disabled={!editableConfig}
                  onChange={(event) =>
                    updateConfig('nativeTargetId', event.target.value)
                  }
                />
              </Field>
            </div>
          )}
          <Field
            label="Capabilities"
            help="Comma-separated capability names supported by this integration."
          >
            <input
              value={capabilities}
              onChange={(event) => setCapabilities(event.target.value)}
              placeholder="context.search, runtime.prompt"
            />
          </Field>
          <Field
            label="Configuration JSON"
            help={
              kind === 'source'
                ? 'Runtime source routes use projectId and nativeTargetId. Credentials must use protected references ending in Ref.'
                : kind === 'workspace'
                  ? 'Runtime workspaces use sourceId and nativeTargetId, with the project as parent.'
                  : kind === 'social'
                    ? 'Connections use platform (telegram or wechat) and credentialRef. Never paste the credential value.'
                    : 'Integration-specific settings. Store protected credential references, never secret values.'
            }
          >
            <textarea
              className="code-input"
              rows={7}
              spellCheck={false}
              value={config}
              onChange={(event) => setConfig(event.target.value)}
            />
          </Field>
        </>
      )}
      {error && <Notice error>{error}</Notice>}
      <div className="form-actions">
        <button
          className="secondary"
          type="button"
          onClick={onCancel}
          disabled={busy}
        >
          Cancel
        </button>
        <button className="primary" disabled={busy || executionUnavailable}>
          {busy ? 'Saving…' : `Save ${kind}`}
        </button>
      </div>
    </form>
  );
}
function ResourceList({
  api,
  kind,
  principal,
  resources,
  projectId,
  onSaved,
  onRemoved,
}: {
  api: AnywhereApi;
  kind: ResourceKind;
  principal: Principal;
  resources: Resource[];
  projectId: string;
} & Changes) {
  const [edit, setEdit] = useState<Resource | 'new' | null>(null);
  const [remove, setRemove] = useState<Resource | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const items = resources.filter((value) => value.kind === kind);
  async function removeItem() {
    if (!remove) return;
    setBusy(true);
    setError('');
    try {
      await api.removeResource(remove.id);
      onRemoved(remove.id);
      setRemove(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  async function toggle(value: Resource) {
    setBusy(true);
    setError('');
    try {
      onSaved(await api.updateResource(value, { enabled: !value.enabled }));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="section-heading">
        <div>
          <h2>
            {
              Object.entries(resourceTabs).find(
                ([, value]) => value === kind,
              )?.[0]
            }
          </h2>
          <p>{resourceHelp[kind]}</p>
        </div>
        {principal.admin && (
          <button className="primary" onClick={() => setEdit('new')}>
            Add {kind}
          </button>
        )}
      </div>
      {!principal.admin && (
        <Notice>Your access is read-only for resource configuration.</Notice>
      )}
      {error && <Notice error>{error}</Notice>}
      {items.length === 0 ? (
        <Empty
          title={`No ${kind === 'social' ? 'social connections' : kind + 's'} yet`}
        >
          <p>
            {principal.admin
              ? `Add a ${kind} to configure this part of your workspace.`
              : 'No resources are available within your grants.'}
          </p>
        </Empty>
      ) : (
        <div className="resource-list surface">
          {items.map((value) => (
            <article className="resource-row" key={value.id}>
              <div className="resource-mark" aria-hidden="true">
                {value.name.slice(0, 1).toUpperCase()}
              </div>
              <div className="resource-info">
                <div className="resource-title">
                  <strong>{value.name}</strong>
                  <span className={`badge ${value.enabled ? '' : 'muted'}`}>
                    {value.enabled ? 'Enabled' : 'Disabled'}
                  </span>
                </div>
                <p>
                  {value.parentId
                    ? `Parent: ${resources.find((item) => item.id === value.parentId)?.name ?? value.parentId}`
                    : kind === 'social'
                      ? String(value.config.platform ?? 'Conversation binding')
                      : 'Registered resource'}
                </p>
                <details>
                  <summary>Configuration and identity</summary>
                  <dl className="provenance">
                    <div>
                      <dt>ID</dt>
                      <dd>{value.id}</dd>
                    </div>
                    <div>
                      <dt>Revision</dt>
                      <dd>{value.revision}</dd>
                    </div>
                    <div>
                      <dt>Updated</dt>
                      <dd>{dateTime(value.updatedAt)}</dd>
                    </div>
                    <div>
                      <dt>Capabilities</dt>
                      <dd>
                        {value.capabilities.join(', ') || 'None declared'}
                      </dd>
                    </div>
                  </dl>
                  <pre>{JSON.stringify(value.config, null, 2)}</pre>
                </details>
              </div>
              {principal.admin && (
                <div className="resource-actions">
                  {kind==='social'&&value.config.connectionId===undefined&&<SocialConnection api={api} resource={value} onSaved={onSaved}/>}
                  <button
                    className="quiet"
                    aria-label={`Edit ${value.name}`}
                    onClick={() => setEdit(value)}
                  >
                    Edit
                  </button>
                  <button
                    className="quiet"
                    disabled={busy}
                    aria-label={`${value.enabled ? 'Disable' : 'Enable'} ${value.name}`}
                    onClick={() => void toggle(value)}
                  >
                    {value.enabled ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    className="quiet danger"
                    aria-label={`Remove ${value.name}`}
                    onClick={() => {
                      setError('');
                      setRemove(value);
                    }}
                  >
                    Remove
                  </button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      {edit && (
        <Dialog
          title={`${edit === 'new' ? 'Add' : 'Edit'} ${kind}`}
          onClose={() => setEdit(null)}
        >
          <ResourceEditor
            api={api}
            kind={kind}
            resource={edit === 'new' ? undefined : edit}
            resources={resources}
            parentId={
              kind === 'thread' || kind === 'workspace' ? projectId : undefined
            }
            onSaved={(value) => {
              onSaved(value);
              setEdit(null);
            }}
            onCancel={() => setEdit(null)}
          />
        </Dialog>
      )}
      {remove && (
        <Dialog
          title={`Remove ${remove.name}?`}
          onClose={() => !busy && setRemove(null)}
        >
          <p>
            The core will remove this resource from the active registry and
            disable its routes. Historical evidence is retained.
          </p>
          {error && <Notice error>{error}</Notice>}
          <div className="form-actions">
            <button
              className="secondary"
              disabled={busy}
              onClick={() => setRemove(null)}
            >
              Cancel
            </button>
            <button
              className="destructive"
              disabled={busy}
              onClick={() => void removeItem()}
            >
              {busy ? 'Removing…' : 'Confirm removal'}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
function Bindings({
  api,
  resources,
  projectId,
  threadId,
  principal,
}: {
  api: AnywhereApi;
  resources: Resource[];
  projectId: string;
  threadId: string;
  principal: Principal;
}) {
  const [bindings, setBindings] = useState<SessionBinding[]>([]);
  const [sourceId, setSourceId] = useState('');
  const [nativeId, setNativeId] = useState('');
  const [agent, setAgent] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [sync, setSync] = useState<ArchiveSyncResult | null>(null);
  async function load() {
    setLoading(true);
    setError('');
    try {
      setBindings(await api.bindings());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
  }, [api]);
  const sources = resources.filter(
    (value) =>
      value.kind === 'source' &&
      value.enabled &&
      (principal.admin || value.id === principal.subjectId),
  );
  async function bind(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const value = await api.createBinding({
        sourceId,
        nativeSessionId: nativeId.trim(),
        agent: agent.trim(),
        projectId,
        threadId,
      });
      setBindings((previous) => [
        ...previous.filter((item) => item.id !== value.id),
        value,
      ]);
      setNativeId('');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  async function syncArchive() {
    setBusy(true);
    setError('');
    setSync(null);
    try {
      setSync(await api.syncArchive());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="section-heading">
        <div>
          <h2>Session bindings</h2>
          <p>
            Connect a native session to the selected project and thread without
            changing its owner.
          </p>
        </div>
        <button
          className="secondary"
          onClick={() => void load()}
          disabled={loading || busy}
        >
          Refresh bindings
        </button>
      </div>
      {error && <Notice error>{error}</Notice>}
      <form className="surface settings-form" onSubmit={bind}>
        <div className="form-grid">
          <Field label="Binding source">
            <select
              required
              value={sourceId}
              onChange={(event) => setSourceId(event.target.value)}
            >
              <option value="">Choose a source</option>
              {sources.map((value) => (
                <option key={value.id} value={value.id}>
                  {value.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Agent">
            <input
              required
              maxLength={80}
              value={agent}
              onChange={(event) => setAgent(event.target.value)}
              placeholder="pi"
            />
          </Field>
          <Field label="Native session ID">
            <input
              required
              maxLength={256}
              value={nativeId}
              onChange={(event) => setNativeId(event.target.value)}
            />
          </Field>
        </div>
        <p className="subtle">
          Destination:{' '}
          {resources.find((value) => value.id === projectId)?.name ??
            'Select a project'}{' '}
          /{' '}
          {resources.find((value) => value.id === threadId)?.name ??
            'Select a thread'}
        </p>
        <button
          className="primary"
          disabled={
            busy ||
            !projectId ||
            !threadId ||
            !sourceId ||
            !agent.trim() ||
            !nativeId.trim()
          }
        >
          Bind session
        </button>
      </form>
      {loading ? (
        <p role="status">Loading bindings…</p>
      ) : bindings.length === 0 ? (
        <p className="subtle">No native sessions are bound yet.</p>
      ) : (
        <div className="binding-list">
          {bindings.map((value) => (
            <article className="surface binding" key={value.id}>
              <strong>
                {value.agent} / {value.nativeSessionId}
              </strong>
              <p>
                {resources.find((item) => item.id === value.projectId)?.name ??
                  value.projectId}{' '}
                /{' '}
                {resources.find((item) => item.id === value.threadId)?.name ??
                  value.threadId}
              </p>
              <Field label="Gateway session ID">
                <input readOnly value={value.gatewaySessionId} />
              </Field>
              <code>{value.gatewaySessionId}</code>
              <p className="subtle">
                Send this opaque ID through the X-Magpie-Session header.
              </p>
            </article>
          ))}
        </div>
      )}
      <section className="surface settings-form">
        <h3>Cloud archive sync</h3>
        <p>
          Import retained Magpie evidence through the core’s configured archive
          reader. This does not upload local transcripts.
        </p>
        <button
          className="secondary"
          disabled={busy || !principal.admin}
          onClick={() => void syncArchive()}
        >
          Sync archive
        </button>
        {!principal.admin && (
          <p className="subtle">Archive sync requires administrator access.</p>
        )}
        {sync && (
          <Notice>
            <p>
              Imported {sync.imported} context items across {sync.bindings}{' '}
              bindings.
            </p>
            {sync.errors.length > 0 && (
              <ul>
                {sync.errors.map((value, index) => (
                  <li key={index}>{value}</li>
                ))}
              </ul>
            )}
          </Notice>
        )}
      </section>
    </>
  );
}
function SocialRouting({
  api,
  principal,
  resources,
  projectId,
  threadId,
  onSaved,
}: {
  api: AnywhereApi;
  principal: Principal;
  resources: Resource[];
  projectId: string;
  threadId: string;
  onSaved: (value: Resource) => void;
}) {
  const [connectionId, setConnectionId] = useState('');
  const [senderId, setSenderId] = useState('');
  const [chatId, setChatId] = useState('');
  const [topicId, setTopicId] = useState('');
  const [topicKind, setTopicKind] = useState('');
  const [execution, setExecution] = useState<Partial<SocialExecution>>(() => SocialExecutionSchema.parse({}));
  const workTargets = socialWorkTargets(resources, projectId);
  const parsedExecution = SocialExecutionSchema.safeParse(execution);
  const executionUnavailable = !parsedExecution.success || (parsedExecution.data.mode === 'work' && parsedExecution.data.targetId !== undefined && !workTargets.some(target => target.id === parsedExecution.data.targetId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const connections = resources.filter(
    (value) =>
      value.kind === 'social' &&
      value.enabled &&
      ['telegram', 'wechat'].includes(String(value.config.platform)),
  );
  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    setNotice('');
    setBusy(true);
    try {
      if (executionUnavailable) throw new Error('Choose Hosted Pi or an available native agent for this project.');
      const value = await api.bindSocial({
        connectionId,
        senderId: senderId.trim(),
        chatId: chatId.trim(),
        ...(topicId.trim() ? { topicId: topicId.trim() } : {}),
        ...(topicKind.trim() ? { topicKind: topicKind.trim() } : {}),
        projectId,
        threadId,
        execution: SocialExecutionSchema.parse(execution),
      });
      onSaved(value);
      setNotice('Conversation bound to the selected project and thread.');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  if (!principal.admin) return null;
  return (
    <section className="surface settings-form">
      <h3>Bind a social conversation</h3>
      <p>
        Approve a sender and conversation before messages can reach project
        context or hosted Pi. Transport enablement and credentials are
        configured on the server.
      </p>
      <form onSubmit={submit}>
        <div className="form-grid">
          <Field label="Social connection">
            <select
              required
              value={connectionId}
              onChange={(event) => setConnectionId(event.target.value)}
            >
              <option value="">Choose a connection</option>
              {connections.map((value) => (
                <option value={value.id} key={value.id}>
                  {value.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Sender ID">
            <input
              required
              maxLength={256}
              value={senderId}
              onChange={(event) => setSenderId(event.target.value)}
            />
          </Field>
          <Field label="Chat ID">
            <input
              required
              maxLength={256}
              value={chatId}
              onChange={(event) => setChatId(event.target.value)}
            />
          </Field>
          <Field label="Topic ID (optional)">
            <input
              maxLength={256}
              value={topicId}
              onChange={(event) => setTopicId(event.target.value)}
            />
          </Field>
          <Field label="Topic kind (optional)">
            <input
              value={topicKind}
              onChange={(event) => setTopicKind(event.target.value)}
            />
          </Field>
        </div>
        <p className="subtle">
          Destination:{' '}
          {resources.find((value) => value.id === projectId)?.name ??
            'Select a project'}{' '}
          /{' '}
          {resources.find((value) => value.id === threadId)?.name ??
            'Select a thread'}
        </p>
        <SocialExecutionFields execution={execution} targets={workTargets} onChange={setExecution} />
        {error && <Notice error>{error}</Notice>}
        {notice && <Notice>{notice}</Notice>}
        <button
          className="primary"
          disabled={
            busy ||
            !projectId ||
            !threadId ||
            !connectionId ||
            !senderId.trim() ||
            !chatId.trim() ||
            executionUnavailable
          }
        >
          Bind conversation
        </button>
      </form>
    </section>
  );
}
function Access({
  api,
  principal,
  resources,
  projectId,
}: {
  api: AnywhereApi;
  principal: Principal;
  resources: Resource[];
  projectId: string;
}) {
  const [label, setLabel] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [projects, setProjects] = useState<string[]>(
    projectId ? [projectId] : [],
  );
  const [issued, setIssued] = useState<TokenResponse | null>(null);
  const [revokeId, setRevokeId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  async function issue(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    setIssued(null);
    try {
      const value = await api.issueToken({
        label,
        subjectId,
        projectIds: projects,
      });
      setIssued(value);
      setRevokeId(value.id);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  async function revoke(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api.revokeToken(revokeId.trim());
      setNotice('Token revoked.');
      if (issued?.id === revokeId.trim()) setIssued(null);
      setRevokeId('');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  if (!principal.admin)
    return (
      <Notice>
        Issuing and revoking scoped tokens requires administrator access.
      </Notice>
    );
  return (
    <>
      <div className="section-heading">
        <div>
          <h2>Access tokens</h2>
          <p>
            Issue a scoped Anywhere token for a device, source, or client. It
            never grants administrator access.
          </p>
        </div>
      </div>
      {error && <Notice error>{error}</Notice>}
      {notice && <Notice>{notice}</Notice>}
      <form className="surface settings-form" onSubmit={issue}>
        <div className="form-grid">
          <Field label="Token label">
            <input
              required
              maxLength={160}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
          </Field>
          <Field
            label="Subject ID"
            help="Use the source resource ID for a runtime connector."
          >
            <input
              required
              maxLength={256}
              value={subjectId}
              onChange={(event) => setSubjectId(event.target.value)}
            />
          </Field>
        </div>
        <fieldset>
          <legend>Allowed projects</legend>
          {resources
            .filter((value) => value.kind === 'project' && value.enabled)
            .map((value) => (
              <label className="checkbox-field" key={value.id}>
                <input
                  type="checkbox"
                  checked={projects.includes(value.id)}
                  onChange={(event) =>
                    setProjects((previous) =>
                      event.target.checked
                        ? [...previous, value.id]
                        : previous.filter((id) => id !== value.id),
                    )
                  }
                />
                {value.name}
              </label>
            ))}
          <small>Select only the projects this client needs.</small>
        </fieldset>
        <button
          className="primary"
          disabled={busy || !label.trim() || !subjectId.trim()}
        >
          Issue token
        </button>
      </form>
      {issued && (
        <section className="surface settings-form">
          <h3>Save this token now</h3>
          <p>
            Copy it to the client’s protected credential store. It is shown only
            in this tab and disappears when dismissed.
          </p>
          <Field label="Issued bearer token">
            <textarea
              rows={3}
              readOnly
              value={issued.token}
              spellCheck={false}
            />
          </Field>
          <p>
            Token ID: <code>{issued.id}</code>
          </p>
          <button className="secondary" onClick={() => setIssued(null)}>
            Dismiss token
          </button>
        </section>
      )}
      <form className="surface settings-form" onSubmit={revoke}>
        <h3>Revoke a token</h3>
        <Field label="Token ID to revoke">
          <input
            required
            value={revokeId}
            onChange={(event) => setRevokeId(event.target.value)}
          />
        </Field>
        <button className="destructive" disabled={busy || !revokeId.trim()}>
          Revoke token
        </button>
      </form>
    </>
  );
}
export function Settings({
  api,
  principal,
  resources,
  projectId,
  threadId,
  health,
  healthError,
  onSaved,
  onRemoved,
}: {
  api: AnywhereApi;
  principal: Principal;
  resources: Resource[];
  projectId: string;
  threadId: string;
  health: Health | null;
  healthError: string;
} & Changes) {
  const [tab, setTab] = useState('Core');
  const [currentHealth, setHealth] = useState(health);
  const [error, setError] = useState(healthError);
  const [busy, setBusy] = useState(false);
  async function refreshHealth() {
    setBusy(true);
    setError('');
    try {
      setHealth(await api.health());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="settings-layout">
      <nav className="settings-tabs" aria-label="Settings categories">
        {['Core', ...Object.keys(resourceTabs), 'Bindings', 'Access'].map(
          (value) => (
            <button
              key={value}
              aria-current={tab === value ? 'page' : undefined}
              className={tab === value ? 'selected' : ''}
              onClick={() => setTab(value)}
            >
              {value}
            </button>
          ),
        )}
      </nav>
      <section className="settings-content" key={tab}>
        {tab === 'Core' && (
          <>
            <div className="section-heading">
              <div>
                <h2>Core connection</h2>
                <p>Health reported by the connected Anywhere authority.</p>
              </div>
              <button
                className="secondary"
                disabled={busy}
                onClick={() => void refreshHealth()}
              >
                {busy ? 'Checking…' : 'Check health'}
              </button>
            </div>
            {error && <Notice error>{error}</Notice>}
            <div className="surface core-details">
              <dl className="provenance">
                <div>
                  <dt>API origin</dt>
                  <dd>{api.origin || window.location.origin}</dd>
                </div>
                <div>
                  <dt>Owner</dt>
                  <dd>{principal.ownerId}</dd>
                </div>
                <div>
                  <dt>Subject</dt>
                  <dd>{principal.subjectId}</dd>
                </div>
                <div>
                  <dt>Authorization</dt>
                  <dd>
                    {principal.admin
                      ? 'Administrator'
                      : `${principal.projectIds.length} project grants`}
                  </dd>
                </div>
              </dl>
              {currentHealth && (
                <dl className="health-rows">
                  {Object.entries(currentHealth).map(([name, value]) => (
                    <div key={name}>
                      <dt>
                        {name === 'agent'
                          ? 'Hosted Pi'
                          : name === 'embeddings'
                            ? 'Semantic embeddings'
                            : name.charAt(0).toUpperCase() + name.slice(1)}
                      </dt>
                      <dd>
                        <span className="badge">{value}</span>
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
              <p className="subtle">
                Registration, transport health, archive completeness, and
                runtime availability are separate. Health reflects the core’s
                last response.
              </p>
            </div>
          </>
        )}
        {resourceTabs[tab] && (
          <ResourceList
            api={api}
            kind={resourceTabs[tab]}
            principal={principal}
            resources={resources}
            projectId={projectId}
            onSaved={onSaved}
            onRemoved={onRemoved}
          />
        )}
        {tab === 'Socials' && (
          <SocialRouting
            api={api}
            principal={principal}
            resources={resources}
            projectId={projectId}
            threadId={threadId}
            onSaved={onSaved}
          />
        )}
        {tab === 'Bindings' && (
          <Bindings
            api={api}
            resources={resources}
            projectId={projectId}
            threadId={threadId}
            principal={principal}
          />
        )}
        {tab === 'Access' && (
          <Access
            api={api}
            principal={principal}
            resources={resources}
            projectId={projectId}
          />
        )}
      </section>
    </div>
  );
}
