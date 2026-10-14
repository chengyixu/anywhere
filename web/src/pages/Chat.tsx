import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  RunInputSchema,
  type Attachment,
  type Resource,
  type Run,
  type RunInput,
} from '../../../src/contracts/index.js';
import {
  AnywhereApi,
  ApiError,
  attachmentAccept,
  attachmentInput,
  confirmsRun,
  errorMessage,
} from '../shared/api.js';
import { dateTime, Empty, Field, Notice } from '../ui.js';

const active = (run: Run) => run.state === 'running' || run.state === 'queued';
export function Chat({
  api,
  resources,
  project,
  thread,
  visible,
}: {
  api: AnywhereApi;
  resources: Resource[];
  project: Resource;
  thread: Resource;
  visible: boolean;
}) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [input, setInput] = useState('');
  const [mode, setMode] = useState<RunInput['mode']>('discuss');
  const [targetId, setTargetId] = useState('');
  const [busy, setBusy] = useState(false);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const uploadLock = useRef(false);
  const [pending, setPending] = useState<RunInput | null>(null);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState('');
  const [streamNotice, setStreamNotice] = useState('');
  const alive = useRef(true);
  function upsert(run: Run) {
    setRuns((previous) =>
      [...previous.filter((value) => value.id !== run.id), run].sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      ),
    );
  }
  async function load() {
    setLoading(true);
    setError('');
    try {
      const values = await api.runs(thread.id);
      if (alive.current)
        setRuns(values.sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    } catch (cause) {
      if (alive.current) setError(errorMessage(cause));
    } finally {
      if (alive.current) setLoading(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (visible) void load();
  }, [api, thread.id, visible]);
  const activeIds = runs
    .filter(active)
    .map((run) => run.id)
    .sort()
    .join('\n');
  useEffect(() => {
    if (!activeIds) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const ids = activeIds.split('\n');
    for (const id of ids)
      void api
        .streamRun(id, controller.signal, (run) => {
          if (!stopped) upsert(run);
        })
        .catch((cause) => {
          if (
            !stopped &&
            !(cause instanceof Error && cause.name === 'AbortError')
          )
            setStreamNotice(
              'Live events are unavailable. Checking the durable run record.',
            );
        });
    async function poll() {
      try {
        for (const id of ids) {
          const run = await api.run(id);
          if (!stopped) {
            upsert(run);
            setError('');
          }
        }
      } catch (cause) {
        if (!stopped)
          setError(`Run status could not be refreshed. ${errorMessage(cause)}`);
      }
      if (!stopped) timer = setTimeout(() => void poll(), 1500);
    }
    timer = setTimeout(() => void poll(), 650);
    return () => {
      stopped = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, activeIds]);
  const sources = resources.filter((value) => {
    if (
      !value.enabled ||
      typeof value.config.nativeTargetId !== 'string' ||
      !value.config.nativeTargetId.trim()
    )
      return false;
    const source =
      value.kind === 'workspace'
        ? resources.find((item) => item.id === value.config.sourceId)
        : value;
    const inProject =
      value.kind === 'workspace'
        ? value.parentId === project.id
        : value.kind === 'source' && value.config.projectId === project.id;
    const parentEnabled = (item: Resource): boolean => {
      const parent = resources.find(
        (candidate) => candidate.id === item.parentId,
      );
      return !parent || parent.enabled;
    };
    return (
      inProject &&
      source?.kind === 'source' &&
      source.enabled &&
      parentEnabled(value) &&
      parentEnabled(source) &&
      source.capabilities.includes(
        mode === 'attach' ? 'terminal.attach' : 'runtime.prompt',
      )
    );
  });
  const selectedTarget = sources.find((value) => value.id === targetId);
  const attachmentIds = attachments.map(value => value.id);
  const canAddAttachment = RunInputSchema.shape.attachmentIds.safeParse([
    ...attachmentIds, 'upload',
  ]).success;
  async function upload(files: File[]) {
    if (!files.length || loading || busy || pending || uploadLock.current) return;
    const scope = { projectId: project.id, threadId: thread.id };
    setUploadError('');
    try {
      RunInputSchema.shape.attachmentIds.parse([
        ...attachmentIds, ...files.map(() => 'upload'),
      ]);
      for (const file of files) attachmentInput(scope, file);
    } catch (cause) {
      setUploadError(errorMessage(cause));
      return;
    }
    uploadLock.current = true;
    setUploading(true);
    let currentFile = files[0]!;
    try {
      for (const file of files) {
        currentFile = file;
        const attachment = await api.uploadAttachment(scope, file);
        if (!alive.current) break;
        setAttachments(previous => [...previous, attachment]);
      }
    } catch (cause) {
      if (alive.current)
        setUploadError(`Upload of ${currentFile.name} could not be confirmed. ${errorMessage(cause)} Successfully uploaded files remain selected. No upload was retried.`);
    } finally {
      uploadLock.current = false;
      if (alive.current) setUploading(false);
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (
      loading ||
      busy ||
      uploadLock.current ||
      pending ||
      !input.trim() ||
      (mode !== 'discuss' && !selectedTarget)
    )
      return;
    setBusy(true);
    setError('');
    setNotice('');
    const value: RunInput = {
      projectId: project.id,
      threadId: thread.id,
      input: input.trim(),
      mode,
      requestId: crypto.randomUUID(),
      ...(mode !== 'discuss' ? { targetId } : {}),
      ...(attachmentIds.length ? { attachmentIds } : {}),
    };
    try {
      const run = await api.submitRun(value);
      if (alive.current) {
        upsert(run);
        setInput('');
        setAttachments([]);
        setUploadError('');
      }
    } catch (cause) {
      if (alive.current) {
        if (
          cause instanceof ApiError &&
          cause.status >= 400 &&
          cause.status < 500
        )
          setError(errorMessage(cause));
        else {
          setPending(value);
          setError(
            'Submission could not be confirmed. Check acceptance before taking another action. Your request will not be sent again automatically.',
          );
        }
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function checkAcceptance() {
    if (!pending) return;
    setChecking(true);
    setNotice('');
    try {
      const values = await api.runs(thread.id);
      setRuns(values);
      const accepted = values.find(
        (value) => confirmsRun(value, pending),
      );
      if (accepted) {
        setPending(null);
        setInput('');
        setAttachments([]);
        setUploadError('');
        setError('');
        setNotice('Accepted request recovered from its stored run.');
      } else
        setNotice(
          'No stored run matches this request yet. Keep this tab open and check again. No request was resubmitted.',
        );
    } catch (cause) {
      setError(`Acceptance check failed. ${errorMessage(cause)}`);
    } finally {
      setChecking(false);
    }
  }
  async function cancel(run: Run) {
    setError('');
    try {
      upsert(await api.cancelRun(run.id));
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }
  return (
    <section className="chat-panel" aria-label="Thread conversation">
      <div className="thread-heading">
        <div>
          <span className="eyebrow">{project.name}</span>
          <h2>{thread.name}</h2>
        </div>
        <span className="badge">Hosted Pi</span>
      </div>
      <div className="conversation">
        {loading ? (
          <div role="status" className="loading-lines">
            Loading stored conversation…
          </div>
        ) : runs.length === 0 ? (
          <Empty title="What’s on your mind?">
            <p>
              Start a conversation in this thread. Shared context stays with the
              project.
            </p>
          </Empty>
        ) : (
          <div className="messages" aria-label="Stored runs">
            {runs.map((run) => (
              <article className="run" key={run.id}>
                <div className="message user-message">
                  <div className="message-meta">
                    <strong>You</strong>
                    <time dateTime={run.createdAt}>
                      {dateTime(run.createdAt)}
                    </time>
                  </div>
                  <div className="message-body">{run.input}</div>
                </div>
                <div className="message assistant-message">
                  <div className="message-meta">
                    <strong>
                      {run.mode === 'discuss'
                        ? 'Pi'
                        : (resources.find((value) => value.id === run.targetId)
                            ?.name ?? 'Native runtime')}
                    </strong>
                    <span className={`badge state-${run.state}`}>
                      {run.state}
                    </span>
                  </div>
                  {run.output ? (
                    <div className="message-body">{run.output}</div>
                  ) : (
                    <p className="subtle">
                      {active(run)
                        ? 'Request accepted. Waiting for the stored response…'
                        : run.state === 'unknown'
                          ? 'The runtime outcome is unknown. Inspect the native session before starting the same work again.'
                          : 'No output was stored.'}
                    </p>
                  )}
                  {run.error && <Notice error>{run.error}</Notice>}
                  <div className="run-detail">
                    <span>
                      {run.mode} / {run.id}
                    </span>
                    {active(run) && (
                      <button
                        className="quiet"
                        onClick={() => void cancel(run)}
                      >
                        Cancel run
                      </button>
                    )}
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
      {streamNotice && activeIds && (
        <p className="stream-note" role="status">
          {streamNotice}
        </p>
      )}
      {error && (
        <Notice error>
          {error}
          {!pending && (
            <button className="quiet" onClick={() => void load()}>
              Reload stored runs
            </button>
          )}
        </Notice>
      )}
      {pending && (
        <div className="recovery">
          <code>Request {pending.requestId}</code>
          <button
            className="secondary"
            disabled={checking}
            onClick={() => void checkAcceptance()}
          >
            {checking ? 'Checking…' : 'Check acceptance'}
          </button>
        </div>
      )}
      {notice && <Notice>{notice}</Notice>}
      <form className="composer" onSubmit={submit}>
        <div className="mode-row">
          <div className="segmented" role="group" aria-label="Run mode">
            {(['discuss', 'work', 'attach'] as const).map((value) => (
              <button
                type="button"
                aria-pressed={mode === value}
                key={value}
                disabled={busy || !!pending}
                onClick={() => {
                  setMode(value);
                  setTargetId('');
                }}
              >
                {value === 'discuss'
                  ? 'Discuss'
                  : value === 'work'
                    ? 'Work'
                    : 'Attach'}
              </button>
            ))}
          </div>
          <span className="subtle">
            {mode === 'discuss'
              ? 'Hosted Pi conversation'
              : 'Explicit native runtime'}
          </span>
        </div>
        {mode !== 'discuss' && (
          <Field
            label="Runtime target"
            help="Registered capability only. Live availability is confirmed by the connector when it claims the request."
          >
            <select
              value={selectedTarget?.id ?? ''}
              onChange={(event) => setTargetId(event.target.value)}
              disabled={busy || !!pending}
            >
              <option value="">Choose a registered source</option>
              {sources.map((value) => (
                <option key={value.id} value={value.id}>
                  {value.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        {mode === 'attach' && (
          <p className="mode-help">
            Attach sends a prompt to the selected native session. An interactive
            terminal surface is unavailable in this web client.
          </p>
        )}
        {mode === 'work' && sources.length === 0 && (
          <Notice>
            No enabled sources advertise runtime.prompt. Add a source in
            Settings before requesting native work.
          </Notice>
        )}
        <Field label="Message">
          <textarea
            rows={3}
            maxLength={100000}
            placeholder={
              mode === 'discuss'
                ? 'Ask a question or add an idea…'
                : 'Describe work for the selected runtime…'
            }
            value={input}
            onChange={(event) => setInput(event.target.value)}
            disabled={loading || busy || !!pending}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
        </Field>
        <Field
          label="Attach files"
          help="Up to 8 files, 10 MiB each. Text, Markdown, JSON, PDF, PNG, JPEG and audio. Include a message with your files."
        >
          <input
            type="file"
            multiple
            accept={attachmentAccept}
            disabled={loading || busy || uploading || !!pending || !canAddAttachment}
            onChange={event => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              void upload(files);
            }}
          />
        </Field>
        {uploading && <p className="stream-note" role="status">Uploading files…</p>}
        {uploadError && <Notice error>{uploadError}</Notice>}
        {attachments.length > 0 && (
          <ul className="attachment-list" aria-label="Selected attachments">
            {attachments.map(attachment => (
              <li key={attachment.id}>
                <div>
                  <strong>{attachment.name}</strong>
                  <small>{attachment.mimeType} · {(attachment.size / 1024).toFixed(1)} KiB</small>
                  <small>{attachment.extraction === 'text' ? 'Text extracted' : 'Stored original; content extraction unavailable'}</small>
                </div>
                <button
                  type="button"
                  className="quiet"
                  aria-label={`Remove ${attachment.name}`}
                  disabled={busy || uploading || !!pending}
                  onClick={() => setAttachments(previous => previous.filter(value => value.id !== attachment.id))}
                >Remove</button>
              </li>
            ))}
          </ul>
        )}
        <div className="composer-footer">
          <small>
            Text files add evidence to the prompt. Images, PDFs and audio are stored without content extraction. Voice recording is unavailable.
          </small>
          <button
            className="primary"
            disabled={
              loading ||
              busy ||
              uploading ||
              !!pending ||
              !input.trim() ||
              (mode !== 'discuss' && !selectedTarget)
            }
          >
            {busy ? 'Sending…' : 'Send message'}{' '}
            <span aria-hidden="true">↑</span>
          </button>
        </div>
      </form>
    </section>
  );
}
