CREATE TABLE __SCHEMA__.channel_identity(connection_id text PRIMARY KEY,account_id text NOT NULL);
CREATE TABLE __SCHEMA__.channel_leases(key text PRIMARY KEY,holder text NOT NULL,expires_at timestamptz NOT NULL);
CREATE TABLE __SCHEMA__.channel_checkpoints(key text PRIMARY KEY,data jsonb NOT NULL);
CREATE TABLE __SCHEMA__.channel_secrets(key text PRIMARY KEY,value text NOT NULL);
CREATE TABLE __SCHEMA__.attachments(id text PRIMARY KEY,owner_id text NOT NULL,project_id text NOT NULL,thread_id text NOT NULL,data jsonb NOT NULL);
CREATE TABLE __SCHEMA__.resources (
 id text PRIMARY KEY, owner_id text NOT NULL, kind text NOT NULL,
 parent_id text REFERENCES __SCHEMA__.resources(id), data jsonb NOT NULL
);
CREATE INDEX ON __SCHEMA__.resources(owner_id,kind);
CREATE TABLE __SCHEMA__.tokens (
 id text PRIMARY KEY, hash text UNIQUE NOT NULL, principal jsonb NOT NULL,
 label text NOT NULL, revoked boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE __SCHEMA__.bindings (
 id text PRIMARY KEY, owner_id text NOT NULL, source_id text NOT NULL REFERENCES __SCHEMA__.resources(id),
 project_id text NOT NULL REFERENCES __SCHEMA__.resources(id), thread_id text NOT NULL REFERENCES __SCHEMA__.resources(id),
 agent text NOT NULL, native_session_id text NOT NULL, gateway_session_id text UNIQUE NOT NULL, data jsonb NOT NULL,
 UNIQUE(owner_id,source_id,agent,native_session_id)
);
CREATE TABLE __SCHEMA__.context (
 id text PRIMARY KEY, sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 owner_id text NOT NULL, project_id text NOT NULL REFERENCES __SCHEMA__.resources(id),
 thread_id text NOT NULL REFERENCES __SCHEMA__.resources(id), binding_id text NOT NULL REFERENCES __SCHEMA__.bindings(id),
 archive_id text NOT NULL, ordinal integer NOT NULL, text text NOT NULL, data jsonb NOT NULL, fingerprint text NOT NULL,
 search_document tsvector GENERATED ALWAYS AS (to_tsvector('simple',text)) STORED,
 UNIQUE(binding_id,archive_id,ordinal)
);
CREATE INDEX ON __SCHEMA__.context(owner_id,project_id,sequence);
CREATE INDEX ON __SCHEMA__.context USING gin(search_document);
CREATE INDEX ON __SCHEMA__.context USING gin(text gin_trgm_ops);
CREATE TABLE __SCHEMA__.embedding_jobs(context_id text PRIMARY KEY REFERENCES __SCHEMA__.context(id) ON DELETE CASCADE);
CREATE TABLE __SCHEMA__.embeddings (
 context_id text NOT NULL REFERENCES __SCHEMA__.context(id) ON DELETE CASCADE,
 model text NOT NULL, dimensions integer NOT NULL, value vector NOT NULL,
 PRIMARY KEY(context_id,model)
);
CREATE TABLE __SCHEMA__.cursors (
 owner_id text NOT NULL, subject_id text NOT NULL, consumer text NOT NULL,
 project_id text NOT NULL REFERENCES __SCHEMA__.resources(id), sequence bigint NOT NULL,
 PRIMARY KEY(owner_id,subject_id,consumer,project_id)
);
CREATE TABLE __SCHEMA__.runs (
 id text PRIMARY KEY, owner_id text NOT NULL, project_id text NOT NULL REFERENCES __SCHEMA__.resources(id),
 thread_id text NOT NULL REFERENCES __SCHEMA__.resources(id), request_id text NOT NULL,
 state text NOT NULL, fingerprint text NOT NULL, data jsonb NOT NULL, principal jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,request_id)
);
CREATE INDEX ON __SCHEMA__.runs(state,created_at);
CREATE UNIQUE INDEX runs_one_active_thread ON __SCHEMA__.runs(owner_id,thread_id) WHERE state='running';
CREATE TABLE __SCHEMA__.runtime_tasks (
 id text PRIMARY KEY, run_id text UNIQUE NOT NULL REFERENCES __SCHEMA__.runs(id), source_id text NOT NULL,
 state text NOT NULL DEFAULT 'pending', data jsonb NOT NULL, result jsonb,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE __SCHEMA__.social_routes (
 id text PRIMARY KEY REFERENCES __SCHEMA__.resources(id), owner_id text NOT NULL,
 connection_id text NOT NULL REFERENCES __SCHEMA__.resources(id), sender_id text NOT NULL, chat_id text NOT NULL,
 topic_id text NOT NULL DEFAULT '', topic_kind text NOT NULL DEFAULT '',
 project_id text NOT NULL REFERENCES __SCHEMA__.resources(id), thread_id text NOT NULL REFERENCES __SCHEMA__.resources(id),
 grant_subject_id text NOT NULL,
 UNIQUE(connection_id,sender_id,chat_id,topic_id,topic_kind)
);
CREATE TABLE __SCHEMA__.social_inputs (
 connection_id text NOT NULL, event_id text NOT NULL, fingerprint text NOT NULL,
 run_id text NOT NULL REFERENCES __SCHEMA__.runs(id), data jsonb NOT NULL,
 PRIMARY KEY(connection_id,event_id)
);
CREATE TABLE __SCHEMA__.deliveries (
 id text PRIMARY KEY, connection_id text NOT NULL, run_id text NOT NULL REFERENCES __SCHEMA__.runs(id),
 route_id text NOT NULL REFERENCES __SCHEMA__.social_routes(id), chat_id text NOT NULL,
 reply_state jsonb NOT NULL, state text NOT NULL DEFAULT 'pending', external_id text, error text,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(connection_id,run_id)
);
