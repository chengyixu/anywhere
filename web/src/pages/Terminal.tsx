import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Terminal as AnsiTerminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { TERMINAL_LIMITS, TerminalInputSchema, type Resource, type TerminalInput, type TerminalSession } from '../../../src/contracts/index.js';
import { AnywhereApi, errorMessage } from '../shared/api.js';
import { Field, Notice } from '../ui.js';
import { sameTerminal, terminalPageCursor, terminalTargets } from './terminal-model.js';

type Connection = {
  api: AnywhereApi;
  nativeTargetId: string;
  session?: TerminalSession;
  stopped: boolean;
  released: boolean;
  inputPending: boolean;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
};
const ended = (session: TerminalSession) => session.state === 'closed' || session.state === 'unknown';

export function Terminal({ api, project, thread, resources }: {
  api: AnywhereApi; project: Resource; thread: Resource; resources: Resource[];
}) {
  const [mode, setMode] = useState<TerminalSession['mode']>('observe');
  const [targetId, setTargetId] = useState('');
  const [session, setSession] = useState<TerminalSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [inputBusy, setInputBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const host = useRef<HTMLDivElement>(null);
  const renderer = useRef<AnsiTerminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const connection = useRef<Connection | null>(null);
  const targets = terminalTargets(resources, project, thread, mode);
  const target = targets.find(value => value.id === targetId);
  const currentProps = useRef({ api, project, thread, resources });
  currentProps.current = { api, project, thread, resources };

  function live(value: Connection): boolean {
    const current = currentProps.current;
    return connection.current === value && !value.stopped && current.api === value.api &&
      (!value.session || (value.session.projectId === current.project.id && value.session.threadId === current.thread.id));
  }
  function authorized(value: Connection): boolean {
    if (!value.session) return false;
    const current = currentProps.current;
    const allowed = terminalTargets(current.resources, current.project, current.thread, value.session.mode).find(candidate => candidate.id === value.session!.targetId);
    const sourceId = allowed?.kind === 'source' ? allowed.id : allowed?.config.sourceId;
    return !!allowed && sourceId === value.session.sourceId && allowed.config.nativeTargetId === value.nativeTargetId;
  }
  async function release(value: Connection): Promise<void> {
    value.stopped = true;
    value.controller.abort();
    clearTimeout(value.timer);
    if (!value.session || value.released) return;
    value.released = true;
    try {
      const closed = await value.api.closeTerminal(value.session.id);
      if (!sameTerminal(closed, value.session) || closed.state !== 'closed') throw new Error('The core did not confirm terminal release.');
      if (connection.current === value) {
        setSession(previous => previous?.state === 'unknown' ? previous : closed);
        setNotice('Terminal session released.');
      }
    } catch (cause) {
      if (connection.current === value) {
        setSession(previous => previous ? { ...previous, state: 'unknown' } : null);
        setNotice('');
        setError(previous => `${previous ? `${previous} ` : ''}Release could not be confirmed. ${errorMessage(cause)} Inspect the native session before reconnecting.`);
      }
    }
  }
  function stop(value: Connection, message: string): void {
    if (!live(value)) return;
    setReady(false);
    setBusy(false);
    setInputBusy(false);
    setError(message);
    setSession(previous => previous ? { ...previous, state: 'unknown' } : null);
    void release(value);
  }

  useEffect(() => {
    const terminal = new AnsiTerminal({
      cols: 80, rows: 24, disableStdin: true, convertEol: false, scrollback: 0,
      allowProposedApi: true, screenReaderMode: true, fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      linkHandler: { activate() {}, hover() {}, leave() {} },
      windowOptions: {},
      theme: { background: '#11151c', foreground: '#e6e9ef', cursor: '#e6e9ef' },
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    // Remote output may render ANSI, but cannot access the clipboard, create links or change the page title.
    const handlers = [0, 1, 2, 8, 52].map(code => terminal.parser.registerOscHandler(code, () => true));
    terminal.open(host.current!);
    if (terminal.textarea) {
      terminal.textarea.readOnly = true;
      terminal.textarea.setAttribute('aria-label', 'Terminal screen keyboard (read-only)');
    }
    renderer.current = terminal;
    fit.current = fitAddon;
    return () => {
      renderer.current = null;
      fit.current = null;
      handlers.forEach(handler => handler.dispose());
      terminal.dispose();
    };
  }, []);

  useEffect(() => {
    setSession(null);
    setBusy(false);
    setInputBusy(false);
    setReady(false);
    setDraft('');
    setMode('observe');
    setTargetId('');
    setError('');
    setNotice('');
    renderer.current?.reset();
    return () => {
      const value = connection.current;
      connection.current = null;
      if (value) void release(value);
    };
  }, [api, project.id, thread.id]);

  useEffect(() => {
    const value = connection.current;
    if (!value?.session || !live(value)) return;
    if (!authorized(value)) stop(value, 'Terminal access or source binding changed. The session was stopped.');
  }, [resources, project, thread]);

  async function open(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!target || (connection.current && !connection.current.stopped)) return;
    const currentRenderer = renderer.current;
    if (!currentRenderer) return;
    const terminal: AnsiTerminal = currentRenderer;
    const dimensions = fit.current?.proposeDimensions();
    const cols = Math.min(500, Math.max(1, dimensions?.cols ?? 80));
    const rows = Math.min(200, Math.max(1, dimensions?.rows ?? 24));
    terminal.reset();
    terminal.resize(cols, rows);
    const value: Connection = { api, nativeTargetId: String(target.config.nativeTargetId), stopped: false, released: false, inputPending: false, controller: new AbortController() };
    connection.current = value;
    setBusy(true);
    setReady(false);
    setSession(null);
    setError('');
    setNotice('');
    setDraft('');
    try {
      // Opening is never replayed. A late successful response is released even after the view unmounts.
      const opened = await api.openTerminal({ requestId: crypto.randomUUID(), projectId: project.id, threadId: thread.id, targetId: target.id, mode, cols, rows });
      value.session = opened;
      if (!live(value)) { await release(value); return; }
      const sourceId = target.kind === 'source' ? target.id : target.config.sourceId;
      if (opened.projectId !== project.id || opened.threadId !== thread.id || opened.targetId !== target.id || opened.sourceId !== sourceId || opened.mode !== mode || opened.cursor !== 0) throw new Error('TERMINAL_SESSION_MISMATCH: The core did not confirm the requested terminal.');
      if (ended(opened)) throw new Error(opened.error ?? `Terminal is ${opened.state}.`);
      if (!authorized(value)) throw new Error('Terminal access or source binding changed while opening.');
      setSession(opened);
      let after = 0;
      async function poll(): Promise<void> {
        if (!live(value) || !value.session) return;
        try {
          const page = await api.terminalPage(value.session.id, after, value.controller.signal);
          if (!live(value)) return;
          const next = terminalPageCursor(page, value.session, after);
          if (page.session.state === 'unknown') throw new Error(page.session.error ?? 'Terminal outcome is unknown.');
          for (const frame of page.frames) {
            const bytes = Uint8Array.from(atob(frame.bytes), char => char.charCodeAt(0));
            if (frame.full) terminal.reset();
            terminal.resize(frame.width, frame.height);
            // Await parsing, keeping pending renderer bytes bounded to one validated frame.
            await new Promise<void>(resolve => terminal.write(bytes, resolve));
            if (!live(value)) return;
          }
          after = next;
          value.session = page.session;
          setSession(page.session);
          setReady(after > 0 && page.session.state === 'active');
          if (ended(page.session)) {
            setNotice(page.session.error ?? 'Terminal session closed.');
            await release(value);
            return;
          }
          // One request at a time, even when the server advertises additional pages.
          value.timer = setTimeout(() => void poll(), 500);
        } catch (cause) {
          if (live(value)) stop(value, `Terminal stream stopped. ${errorMessage(cause)}`);
        }
      }
      void poll();
    } catch (cause) {
      if (live(value)) stop(value, `Terminal opening could not be confirmed. ${errorMessage(cause)} No opening was retried.`);
    } finally {
      if (connection.current === value) setBusy(false);
    }
  }

  async function send(input: Omit<Extract<TerminalInput, { text: string }>, 'commandId'> | Omit<Extract<TerminalInput, { cols: number }>, 'commandId'>): Promise<void> {
    const value = connection.current;
    if (!value?.session || !live(value) || value.inputPending || !ready || value.session.state !== 'active' || value.session.mode !== 'control') return;
    if (!authorized(value)) {
      stop(value, 'Terminal control is no longer authorized.');
      return;
    }
    const command = TerminalInputSchema.safeParse({ ...input, commandId: crypto.randomUUID() });
    if (!command.success || ('text' in input && new TextEncoder().encode(input.text).length > TERMINAL_LIMITS.maxInputBytes)) {
      setError('Terminal input exceeds the supported limit.');
      return;
    }
    value.inputPending = true;
    setInputBusy(true);
    setError('');
    try {
      const acknowledged = await api.terminalInput(value.session.id, command.data);
      if (!live(value)) return;
      if (!sameTerminal(acknowledged, value.session) || acknowledged.state !== 'active') throw new Error(acknowledged.error ?? 'The core did not confirm active terminal input.');
      if ('text' in input) setDraft('');
    } catch (cause) {
      if (live(value)) stop(value, `Terminal input could not be confirmed. No input was retried. ${errorMessage(cause)}`);
    } finally {
      value.inputPending = false;
      if (connection.current === value) setInputBusy(false);
    }
  }

  const connected = !!connection.current && !connection.current.stopped;
  const canInput = connected && ready && session?.mode === 'control' && session.state === 'active' && !inputBusy;
  return <section aria-label="Native terminal" style={{ minWidth: 0 }}>
    <p className="subtle">Observe a registered native session, or explicitly acquire keyboard control. Native sessions stay with their owner.</p>
    <form aria-label="Terminal connection" onSubmit={event => void open(event)}>
      <Field label="Terminal mode">
        <select value={mode} disabled={busy || connected} onChange={event => { setMode(event.target.value as TerminalSession['mode']); setTargetId(''); }}>
          <option value="observe">Read-only observation</option>
          <option value="control">Keyboard control</option>
        </select>
      </Field>
      <Field label="Terminal target">
        <select value={target?.id ?? ''} disabled={busy || connected} onChange={event => setTargetId(event.target.value)}>
          <option value="">Choose a registered terminal</option>
          {targets.map(value => <option key={value.id} value={value.id}>{value.name}</option>)}
        </select>
      </Field>
      {targets.length === 0 && <Notice>No enabled sources advertise terminal.{mode} for this project.</Notice>}
      {mode === 'control' && <p className="mode-help">Acquiring control changes keyboard and geometry ownership. An existing controller is never taken over.</p>}
      <div className="actions">
        <button className="primary" disabled={!target || busy || connected}>{busy ? 'Opening…' : mode === 'control' ? 'Acquire control' : 'Observe terminal'}</button>
        {connected && <button className="secondary" type="button" onClick={() => {
          const value = connection.current;
          if (value) { setReady(false); setBusy(false); setNotice('Terminal release requested.'); void release(value); }
        }}>Release terminal</button>}
      </div>
    </form>
    {error && <Notice error>{error}</Notice>}
    {notice && <Notice>{notice}</Notice>}
    {session && <p role="status">{session.mode === 'observe' ? 'Read-only' : 'Control'} · {session.state}{session.state === 'opening' ? ' · Waiting for a full screen…' : ''}</p>}
    <div ref={host} aria-label="Terminal screen" style={{ height: 'min(48vh, 360px)', minHeight: 160, width: '100%', maxWidth: '100%', overflow: 'auto', background: '#11151c', margin: '16px 0' }} />
    <form aria-label="Terminal input" onSubmit={event => { event.preventDefault(); if (draft) void send({ text: `${draft}\r` }); }}>
      <Field label="Terminal input" help="Sends this text once, followed by Enter. Screen output cannot send keystrokes, open links or access your clipboard.">
        <textarea rows={2} value={draft} maxLength={TERMINAL_LIMITS.maxInputText - 1} disabled={!canInput} onChange={event => setDraft(event.target.value)} />
      </Field>
      <div className="actions">
        <button className="primary" disabled={!canInput || !draft}>{inputBusy ? 'Sending…' : 'Send input'}</button>
        <button className="secondary" type="button" disabled={!canInput} onClick={() => void send({ text: '\r' })}>Send Enter</button>
        <button className="secondary" type="button" disabled={!canInput} onClick={() => void send({ text: '\u0003' })}>Send Ctrl+C</button>
        <button className="secondary" type="button" disabled={!canInput} onClick={() => {
          const dimensions = fit.current?.proposeDimensions();
          if (dimensions) void send({ cols: Math.min(500, Math.max(1, dimensions.cols)), rows: Math.min(200, Math.max(1, dimensions.rows)) });
        }}>Fit terminal</button>
      </div>
    </form>
  </section>;
}
