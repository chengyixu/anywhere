-- Reserve an event before retaining media. An interrupted pending reservation is
-- deliberately not retried: AttachmentStore insertion may already have committed.
CREATE TABLE __SCHEMA__.social_media (
 connection_id text NOT NULL REFERENCES __SCHEMA__.resources(id), event_id text NOT NULL,
 owner_id text NOT NULL, project_id text NOT NULL REFERENCES __SCHEMA__.resources(id),
 thread_id text NOT NULL REFERENCES __SCHEMA__.resources(id), fingerprint text NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready')),
 result jsonb, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(connection_id,event_id),
 CHECK ((state='pending' AND result IS NULL) OR (state='ready' AND result IS NOT NULL))
);
