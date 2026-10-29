import { useEffect, useRef, useState, type FormEvent } from 'react';
import type {z} from 'zod';
import {EmbeddingStatusSchema} from '../../../src/contracts/index.js';
import type {
  ContextItem,
  Resource,
  SearchQuery,
  SearchResult,
} from '../../../src/contracts/index.js';
import { AnywhereApi, errorMessage } from '../shared/api.js';
import { dateTime, Empty, Field, Notice } from '../ui.js';

export function Context({
  api,
  projectId,
  resources,
}: {
  api: AnywhereApi;
  projectId: string;
  resources: Resource[];
}) {
  const [index,setIndex]=useState<z.infer<typeof EmbeddingStatusSchema>|null>(null);
  useEffect(()=>{let active=true;setIndex(null);void api.indexStatus(projectId).then(value=>{if(active)setIndex(value);}).catch(()=>{});return()=>{active=false;};},[api,projectId]);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<SearchQuery['mode']>('hybrid');
  const [scope, setScope] = useState('project');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [original, setOriginal] = useState<ContextItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [fetching, setFetching] = useState('');
  const [error, setError] = useState('');
  const generation = useRef(0);
  const evidence = useRef<HTMLElement>(null);
  async function search(event: FormEvent) {
    event.preventDefault();
    const current = ++generation.current;
    setBusy(true);
    setError('');
    setOriginal(null);
    setResult(null);
    try {
      const value = await api.search({
        query,
        mode,
        limit: 12,
        ...(scope === 'project' ? { projectId } : {}),
      });
      if (current === generation.current) setResult(value);
      if(scope==='project'){const status=await api.indexStatus(projectId).catch(()=>null);if(current===generation.current)setIndex(status);}
    } catch (cause) {
      if (current === generation.current) setError(errorMessage(cause));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  async function fetchOriginal(id: string) {
    setFetching(id);
    setError('');
    setOriginal(null);
    try {
      const value = await api.fetchContext(id);
      setOriginal(value);
      requestAnimationFrame(() => evidence.current?.focus());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setFetching('');
    }
  }
  const name = (id: string) =>
    resources.find((value) => value.id === id)?.name ?? id;
  return (
    <div className="context-page">
      <form className="search-form surface" role="search" onSubmit={search}>
        <Field label="Search context">
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            maxLength={4000}
            required
            placeholder="Find an idea, decision, or conversation…"
          />
        </Field>
        <div className="search-controls">
          <Field label="Search scope">
            <select
              value={scope}
              onChange={(event) => {
                setScope(event.target.value);
                setResult(null);
                setOriginal(null);
              }}
            >
              <option value="project">Current project</option>
              <option value="all">All authorized projects</option>
            </select>
          </Field>
          <Field label="Search method">
            <select
              value={mode}
              onChange={(event) =>
                setMode(event.target.value as SearchQuery['mode'])
              }
            >
              <option value="hybrid">Hybrid</option>
              <option value="lexical">Lexical</option>
              <option value="semantic">Semantic</option>
            </select>
          </Field>
          <button
            className="primary"
            disabled={
              busy || !query.trim() || (scope === 'project' && !projectId)
            }
          >
            {busy ? 'Searching…' : 'Search'}
          </button>
        </div>
      </form>
      {index&&<Notice>Project semantic coverage: {index.indexed} of {index.total} records indexed · {index.pending} pending · {index.failed} deferred after errors.</Notice>}
      {error && <Notice error>{error}</Notice>}
      {result?.semantic === 'unavailable' && (
        <Notice>
          {result.notice ??
            'Semantic search is unavailable. Only the evidence returned by the core is shown.'}
        </Notice>
      )}
      {result?.notice && result.semantic !== 'unavailable' && (
        <Notice>{result.notice}</Notice>
      )}
      {busy ? (
        <div className="loading-lines" role="status">
          Searching authorized context…
        </div>
      ) : result ? (
        <section className="search-results" aria-label="Search results">
          <div className="section-heading">
            <h2>
              {result.hits.length}{' '}
              {result.hits.length === 1 ? 'result' : 'results'}
            </h2>
            <span className="subtle">
              {result.semantic === 'ready'
                ? 'Semantic retrieval available'
                : result.semantic === 'not_requested'
                  ? 'Lexical search'
                  : 'Semantic index unavailable'}
            </span>
          </div>
          {result.hits.length === 0 ? (
            <Empty title="No matching context">
              <p>Try a different phrase or search all authorized projects.</p>
            </Empty>
          ) : (
            result.hits.map((hit) => (
              <article className="evidence-hit surface" key={hit.item.id}>
                <div className="message-meta">
                  <strong>
                    {name(hit.item.projectId)} / {name(hit.item.threadId)}
                  </strong>
                  <time dateTime={hit.item.occurredAt}>
                    {hit.item.metadata.occurrenceTime==='unknown'?'Observed/imported: ':''}{dateTime(hit.item.occurredAt)}{hit.item.metadata.occurrenceTime==='unknown'?' · original time unknown':''}
                  </time>
                </div>
                <p className="message-body">{hit.item.text}</p>
                <div className="hit-footer">
                  <span>
                    {hit.item.role} · {hit.methods.join(', ')}
                    {hit.item.cut ? ' · Truncated' : ''}
                  </span>
                  <button
                    className="secondary"
                    disabled={!!fetching}
                    onClick={() => void fetchOriginal(hit.item.id)}
                  >
                    {fetching === hit.item.id ? 'Fetching…' : 'Fetch original'}
                  </button>
                </div>
              </article>
            ))
          )}
        </section>
      ) : (
        <Empty title="Find the thought you left behind">
          <p>
            Search the core’s shared context, then fetch the original record and
            neighboring messages.
          </p>
        </Empty>
      )}
      {original && (
        <section
          ref={evidence}
          tabIndex={-1}
          className="original-evidence surface"
          aria-label="Original evidence"
        >
          <div className="section-heading">
            <h2>Original evidence</h2>
            <button className="quiet" onClick={() => setOriginal(null)}>
              Close evidence
            </button>
          </div>
          <p className="subtle">
            Retained source records with up to two neighboring messages.
          </p>
          {original.length === 0 ? (
            <p>No original records were returned.</p>
          ) : (
            original.map((item) => (
              <article className="original-item" key={item.id}>
                <div className="message-meta">
                  <strong>{item.role}</strong>
                  <time dateTime={item.occurredAt}>
                    {item.metadata.occurrenceTime==='unknown'?'Observed/imported: ':''}{dateTime(item.occurredAt)}{item.metadata.occurrenceTime==='unknown'?' · original time unknown':''}
                  </time>
                </div>
                {item.cut && (
                  <span className="badge warning">Truncated original</span>
                )}
                <p className="message-body">{item.text}</p>
                <dl className="provenance">
                  <div>
                    <dt>Archive</dt>
                    <dd>{item.archiveId}</dd>
                  </div>
                  <div>
                    <dt>Source</dt>
                    <dd>{name(item.sourceId)}</dd>
                  </div>
                  <div>
                    <dt>Native session</dt>
                    <dd>{item.nativeSessionId}</dd>
                  </div>
                  <div>
                    <dt>Context ID</dt>
                    <dd>{item.id}</dd>
                  </div>
                  <div>
                    <dt>Sequence</dt>
                    <dd>{item.sequence}</dd>
                  </div>
                </dl>
                <details>
                  <summary>Source metadata</summary>
                  <pre>{JSON.stringify(item.metadata, null, 2)}</pre>
                </details>
              </article>
            ))
          )}
        </section>
      )}
    </div>
  );
}
