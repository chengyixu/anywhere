import { StrictMode, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { Health, Principal, Resource } from '../../src/contracts/index.js';
import { AnywhereApi, errorMessage } from './shared/api.js';
import { Chat } from './pages/Chat.js';
import { Context } from './pages/Context.js';
import { Settings, ResourceEditor } from './pages/Settings.js';
import { Dialog, Empty, Field, Notice } from './ui.js';
import './styles.css';

type Connection = {
  api: AnywhereApi;
  principal: Principal;
  health: Health | null;
  healthError: string;
};
function Connect({
  onConnect,
}: {
  onConnect: (value: Connection, resources: Resource[]) => void;
}) {
  const [origin, setOrigin] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const api = new AnywhereApi(origin, token.trim());
      const principal = await api.me();
      const resources = await api.resources();
      let health: Health | null = null;
      let healthError = '';
      try {
        health = await api.health();
      } catch (cause) {
        healthError = errorMessage(cause);
      }
      setToken('');
      onConnect({ api, principal, health, healthError }, resources);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="connect-page">
      <section className="connect-intro">
        <a className="brand" href="/" aria-label="Anywhere home">
          <img src="/anywhere.svg" alt="" />
          Anywhere
        </a>
        <div>
          <span className="eyebrow">Your memory, wherever you are</span>
          <h1>
            Keep the
            <br />
            conversation going.
          </h1>
          <p>
            Bring your threads, original context, and your chosen runtimes
            into one workspace.
          </p>
        </div>
        <p className="subtle">Hosted conversation. Native session ownership.</p>
      </section>
      <section className="connect-panel">
        <form onSubmit={submit}>
          <span className="eyebrow">Connect your workspace</span>
          <h2>Welcome to Anywhere</h2>
          <p>Use an Anywhere token issued by your core administrator.</p>
          <Field
            label="Core origin"
            help="Leave empty for the core served through this website. Remote cores must allow this browser origin."
          >
            <input
              type="url"
              placeholder="https://core.example"
              value={origin}
              onChange={(event) => setOrigin(event.target.value)}
              autoComplete="url"
            />
          </Field>
          <Field
            label="Anywhere bearer token"
            help="Kept in this tab's memory. Reloading or disconnecting clears it."
          >
            <input
              type="password"
              required
              value={token}
              onChange={(event) => setToken(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          {error && <Notice error>{error}</Notice>}
          <button className="primary full" disabled={busy || !token.trim()}>
            {busy ? 'Connecting…' : 'Connect to core'}
          </button>
          <p className="security-note">
            Provider and administrator credentials belong on the server. Enter
            only your Anywhere access token here.
          </p>
        </form>
      </section>
    </main>
  );
}
/** A thread is one conversation; list enabled threads most recently updated first. */
function recentThreads(resources: Resource[]): Resource[] {
  return resources
    .filter((value) => value.kind === 'thread' && value.enabled)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
function Workspace({
  connection,
  initialResources,
  onDisconnect,
}: {
  connection: Connection;
  initialResources: Resource[];
  onDisconnect: () => void;
}) {
  const { api, principal } = connection;
  const [resources, setResources] = useState(initialResources);
  const [page, setPage] = useState('Chat');
  const [threadId, setThreadId] = useState(
    recentThreads(initialResources)[0]?.id ?? '',
  );
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [chatThreads, setChatThreads] = useState<string[]>(
    threadId ? [threadId] : [],
  );
  useEffect(() => {
    if (threadId)
      setChatThreads((previous) =>
        previous.includes(threadId) ? previous : [...previous, threadId],
      );
  }, [threadId]);
  const threads = recentThreads(resources);
  const thread = threads.find((value) => value.id === threadId);
  useEffect(() => {
    if (!threads.some((value) => value.id === threadId))
      setThreadId(threads[0]?.id ?? '');
  }, [resources, threadId]);
  function saved(value: Resource) {
    setResources((previous) => [
      ...previous.filter((item) => item.id !== value.id),
      value,
    ]);
  }
  async function refresh() {
    setRefreshing(true);
    setError('');
    try {
      setResources(await api.resources());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRefreshing(false);
    }
  }
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a
          className="brand"
          href="/"
          onClick={(event) => {
            event.preventDefault();
            setPage('Chat');
          }}
        >
          <img src="/anywhere.svg" alt="" />
          Anywhere
        </a>
        <div className="workspace-label">Workspace</div>
        <nav aria-label="Main navigation">
          {['Chat', 'Context', 'Settings'].map((name, index) => (
            <button
              key={name}
              className={page === name ? 'nav-item selected' : 'nav-item'}
              aria-current={page === name ? 'page' : undefined}
              onClick={() => setPage(name)}
            >
              <span className="nav-letter" aria-hidden="true">
                {['C', 'R', 'S'][index]}
              </span>
              {name}
            </button>
          ))}
        </nav>
        <div className="sidebar-thread">
          <span className="workspace-label">Current thread</span>
          <strong>{thread?.name ?? 'No thread selected'}</strong>
          <p>
            {threads.length} {threads.length === 1 ? 'thread' : 'threads'}
          </p>
        </div>
        <div className="sidebar-footer">
          <span className="identity">
            {principal.subjectId.slice(0, 1).toUpperCase()}
          </span>
          <div>
            <strong>{principal.subjectId}</strong>
            <small>
              {principal.admin ? 'Administrator' : 'Standard access'}
            </small>
          </div>
          <button className="quiet disconnect" onClick={onDisconnect}>
            Disconnect
          </button>
        </div>
      </aside>
      <div className="workspace">
        <header className="topbar">
          <div className="breadcrumb">
            Workspace <span>/</span> <strong>{page}</strong>
          </div>
          <span className="connection-state">Core connected</span>
        </header>
        <main
          id="main-content"
          className={`main-content ${page === 'Chat' ? 'chat-main' : ''}`}
        >
          <div className="page-heading">
            <div>
              <h1>
                {page === 'Chat'
                  ? 'Conversation'
                  : page === 'Context'
                    ? 'Context'
                    : 'Settings'}
              </h1>
              <p>
                {page === 'Chat'
                  ? 'Think here. Choose where work happens.'
                  : page === 'Context'
                    ? 'Find shared knowledge and inspect its original evidence.'
                    : 'Manage the resources connected to your workspace.'}
              </p>
            </div>
            <button
              className="secondary"
              onClick={refresh}
              disabled={refreshing}
            >
              {refreshing ? 'Refreshing…' : 'Refresh resources'}
            </button>
          </div>
          {error && <Notice error>{error}</Notice>}
          <section className="scope-bar" aria-label="Conversation">
            <Field label="Thread">
              <select
                value={threadId}
                onChange={(event) => setThreadId(event.target.value)}
              >
                <option value="" disabled>
                  Select a thread
                </option>
                {threads.map((value) => (
                  <option value={value.id} key={value.id}>
                    {value.name}
                  </option>
                ))}
              </select>
            </Field>
            {principal.admin && (
              <button className="quiet" onClick={() => setCreating(true)}>
                New thread
              </button>
            )}
          </section>
          {page === 'Chat' && !thread && (
            <Empty title="Give this idea a thread">
              <p>
                {principal.admin
                  ? 'Create a thread above to start the conversation.'
                  : 'Ask your administrator to create a thread.'}
              </p>
            </Empty>
          )}
          {chatThreads.map((id) => {
            const item = resources.find(
              (value) =>
                value.id === id && value.kind === 'thread' && value.enabled,
            );
            return item ? (
              <div hidden={page !== 'Chat' || threadId !== id} key={id}>
                <Chat
                  api={api}
                  resources={resources}
                  thread={item}
                  visible={page === 'Chat' && threadId === id}
                />
              </div>
            ) : null;
          })}
          {page === 'Context' && (
            <Context api={api} resources={resources} />
          )}
          {page === 'Settings' && (
            <Settings
              api={api}
              principal={principal}
              resources={resources}
              threadId={threadId}
              health={connection.health}
              healthError={connection.healthError}
              onSaved={saved}
              onRemoved={(id) =>
                setResources((previous) =>
                  previous.filter((value) => value.id !== id),
                )
              }
            />
          )}
        </main>
        <footer className="workspace-footer">
          <span>One workspace. Your chosen tools.</span>
          <span>Anywhere core {api.origin || 'on this origin'}</span>
        </footer>
      </div>
      {creating && (
        <Dialog title="New thread" onClose={() => setCreating(false)}>
          <ResourceEditor
            api={api}
            kind="thread"
            resources={resources}
            onCancel={() => setCreating(false)}
            onSaved={(value) => {
              saved(value);
              setThreadId(value.id);
              setCreating(false);
            }}
          />
        </Dialog>
      )}
    </div>
  );
}
function App() {
  const [session, setSession] = useState<{
    connection: Connection;
    resources: Resource[];
  } | null>(null);
  return (
    <>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      {session ? (
        <Workspace
          connection={session.connection}
          initialResources={session.resources}
          onDisconnect={() => setSession(null)}
        />
      ) : (
        <Connect
          onConnect={(connection, resources) =>
            setSession({ connection, resources })
          }
        />
      )}
    </>
  );
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
