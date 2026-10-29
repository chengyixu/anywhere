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
import { dateTime, Dialog, Empty, Field, Notice } from '../ui.js';
import {Terminal} from './Terminal.js';

const active = (run: Run) => run.state === 'running' || run.state === 'queued';
const historicalFileLimit = 40;
type HistoricalFile = { attachment: Attachment; error?: never } | { attachment?: never; error: string };
function AttachmentDetails({ attachment }: { attachment: Attachment }) {
  const extraction = attachment.extractionInfo;
  const methods = { utf8: 'UTF-8', pdf: 'PDF', ocr: 'OCR', speech: 'Speech' } as const;
  return <>
    <small>{attachment.mimeType} · {(attachment.size / 1024).toFixed(1)} KiB</small>
    <small>{attachment.extraction === 'text' ? 'Text extracted' : 'Stored original; content extraction unavailable'}</small>
    {extraction && <>
      <small>{methods[extraction.method]} extraction{extraction.truncated ? ' · Extracted text truncated' : ''}</small>
      {extraction.notice && <small>{extraction.notice}</small>}
    </>}
  </>;
}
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
  const [showTerminal,setShowTerminal]=useState(false);
  useEffect(()=>{if(!visible)setShowTerminal(false);},[visible]);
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
  const [historicalFiles, setHistoricalFiles] = useState<Record<string, HistoricalFile>>({});
  const historyCache = useRef(new Map<string, HistoricalFile>());
  const [historyRetry, setHistoryRetry] = useState(0);
  const [requestedHistoricalIds, setRequestedHistoricalIds] = useState<string[]>([]);
  const [downloads, setDownloads] = useState<Record<string, boolean>>({});
  const [downloadErrors, setDownloadErrors] = useState<Record<string, string>>({});
  const downloadRequests = useRef(new Map<string, AbortController>());
  const blobUrls = useRef(new Map<string, ReturnType<typeof setTimeout>>());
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
  useEffect(() => {
    historyCache.current.clear();
    setHistoricalFiles({});
    setRequestedHistoricalIds([]);
    setDownloadErrors({});
  }, [api, project.id, thread.id]);
  const allHistoricalIds = [...new Set(runs
    .filter(run => run.projectId === project.id && run.threadId === thread.id)
    .flatMap(run => run.attachmentIds ?? []))];
  const visibleHistoricalIds = [...new Set([
    ...allHistoricalIds.slice(-historicalFileLimit),
    ...requestedHistoricalIds.filter(id => allHistoricalIds.includes(id)),
  ])].slice(-historicalFileLimit);
  const historicalIds = JSON.stringify(visibleHistoricalIds);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const ids: string[] = JSON.parse(historicalIds);
    const retained = new Set(ids);
    for (const id of historyCache.current.keys())
      if (!retained.has(id)) historyCache.current.delete(id);
    setHistoricalFiles(Object.fromEntries(historyCache.current));
    const scope = { projectId: project.id, threadId: thread.id };
    async function hydrate() {
      // Keep historical metadata requests sequential; original bytes load only on a download click.
      for (const id of ids) {
        if (controller.signal.aborted) return;
        if (historyCache.current.has(id)) continue;
        let value: HistoricalFile;
        try {
          value = { attachment: await api.attachment(scope, id, controller.signal) };
        } catch (cause) {
          if (controller.signal.aborted) return;
          value = { error: errorMessage(cause) };
        }
        if (controller.signal.aborted) return;
        historyCache.current.set(id, value);
        setHistoricalFiles(previous => ({ ...previous, [id]: value }));
      }
    }
    void hydrate();
    return () => controller.abort();
  }, [api, project.id, thread.id, visible, historicalIds, historyRetry]);
  useEffect(() => {
    setDownloads({});
    return () => {
      for (const controller of downloadRequests.current.values()) controller.abort();
      downloadRequests.current.clear();
      for (const [url, timer] of blobUrls.current) {
        clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      blobUrls.current.clear();
    };
  }, [api, visible]);
  function retryHistoricalFile(id: string) {
    historyCache.current.delete(id);
    setHistoricalFiles(previous => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    setHistoryRetry(previous => previous + 1);
  }
  async function download(attachment: Attachment) {
    if (downloadRequests.current.has(attachment.id)) return;
    const controller = new AbortController();
    downloadRequests.current.set(attachment.id, controller);
    setDownloads(previous => ({ ...previous, [attachment.id]: true }));
    setDownloadErrors(previous => ({ ...previous, [attachment.id]: '' }));
    try {
      const blob = await api.downloadAttachment(attachment.id, controller.signal);
      if (controller.signal.aborted || !alive.current) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.name;
      try {
        document.body.append(link);
        link.click();
      } finally {
        link.remove();
        const timer = setTimeout(() => {
          URL.revokeObjectURL(url);
          blobUrls.current.delete(url);
        }, 1000);
        blobUrls.current.set(url, timer);
      }
    } catch (cause) {
      if (!controller.signal.aborted && alive.current)
        setDownloadErrors(previous => ({ ...previous, [attachment.id]: errorMessage(cause) }));
    } finally {
      if (downloadRequests.current.get(attachment.id) === controller) {
        downloadRequests.current.delete(attachment.id);
        if (alive.current) setDownloads(previous => ({ ...previous, [attachment.id]: false }));
      }
    }
  }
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
  const targetUnavailable = mode === 'attach' ? !selectedTarget : mode === 'work' && !!targetId && !selectedTarget;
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
      targetUnavailable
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
      ...(mode !== 'discuss' && targetId ? { targetId } : {}),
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
        <div><button className="secondary" onClick={()=>setShowTerminal(true)}>Open terminal</button><span className="badge">Hosted Pi</span></div>
      </div>
      {showTerminal&&<Dialog title="Native terminal" onClose={()=>setShowTerminal(false)}><Terminal api={api} resources={resources} project={project} thread={thread}/></Dialog>}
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
                  {!!run.attachmentIds?.length && (
                    <ul className="attachment-list" aria-label="Run attachments">
                      {run.attachmentIds.map(id => {
                        const requested = visibleHistoricalIds.includes(id);
                        const file = requested ? historicalFiles[id] : undefined;
                        return <li key={id}>
                          <div>
                            {!requested ? <>
                              <strong>Stored attachment</strong>
                              <small>Load file details to view or download.</small>
                            </> : file?.attachment ? <>
                              <strong>{file.attachment.name}</strong>
                              <AttachmentDetails attachment={file.attachment} />
                              {downloadErrors[id] && <small role="alert">Download failed. {downloadErrors[id]}</small>}
                            </> : file?.error ? <>
                              <strong>File unavailable</strong>
                              <small>{file.error}</small>
                            </> : <span role="status">Loading stored file…</span>}
                          </div>
                          {!requested ? <button
                            type="button"
                            className="quiet"
                            aria-label={`Load file ${id}`}
                            onClick={() => setRequestedHistoricalIds(previous => [...previous.filter(value => value !== id), id].slice(-historicalFileLimit))}
                          >Load file</button> : file?.attachment ? <button
                            type="button"
                            className="quiet"
                            aria-label={`Download ${file.attachment.name}`}
                            disabled={downloads[id]}
                            onClick={() => void download(file.attachment!)}
                          >{downloads[id] ? 'Downloading…' : 'Download'}</button> : file?.error ? <button
                            type="button"
                            className="quiet"
                            aria-label={`Retry file ${id}`}
                            onClick={() => retryHistoricalFile(id)}
                          >Retry</button> : null}
                        </li>;
                      })}
                    </ul>
                  )}
                </div>
                <div className="message assistant-message">
                  <div className="message-meta">
                    <strong>
                      {!run.targetId
                        ? 'Hosted Pi'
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
              ? 'Answer using memory fetched from the core'
              : mode === 'work'
                ? 'Execute using memory fetched from the core'
                : 'Send a prompt to a native session'}
          </span>
        </div>
        {mode !== 'discuss' && (
          <Field
            label="Runtime target"
            help={mode === 'work' ? 'Work runs on hosted Pi by default. Optionally choose a native runtime; its connector must be online.' : 'Choose a registered native session. Live availability is confirmed by its connector.'}
          >
            <select
              value={targetId}
              onChange={(event) => setTargetId(event.target.value)}
              disabled={busy || !!pending}
            >
              <option value="">{mode === 'work' ? 'Hosted Pi (cloud default)' : 'Choose a registered source'}</option>
              {targetId && !selectedTarget && <option value={targetId} disabled>Selected native target unavailable</option>}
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
            Attach sends a prompt to the selected native session. Use Open terminal
            for live viewing and keyboard control.
          </p>
        )}
        {mode === 'attach' && sources.length === 0 && (
          <Notice>
            No enabled native sessions advertise terminal.attach. Register a source
            in Settings to use Attach.
          </Notice>
        )}
        <Field label="Message">
          <textarea
            rows={3}
            maxLength={100000}
            placeholder={
              mode === 'discuss'
                ? 'Ask a question or add an idea…'
                : mode === 'work'
                  ? 'Describe work to execute…'
                  : 'Send a prompt to the selected native session…'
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
                  <AttachmentDetails attachment={attachment} />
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
            Files retain their originals. Available extracted text adds evidence to the prompt; extraction status is shown for each file. Voice recording is unavailable.
          </small>
          <button
            className="primary"
            disabled={
              loading ||
              busy ||
              uploading ||
              !!pending ||
              !input.trim() ||
              targetUnavailable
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
