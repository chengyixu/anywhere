-- Keep migration 001 and its recorded checksum unchanged. Legacy scalar vectors remain readable.
CREATE TABLE __SCHEMA__.embedding_indexes (
 context_id text NOT NULL REFERENCES __SCHEMA__.context(id) ON DELETE CASCADE,
 model text NOT NULL, index_version text NOT NULL, dimensions integer NOT NULL CHECK(dimensions > 0),
 source_digest text NOT NULL, source_fingerprint text NOT NULL, source_characters integer NOT NULL CHECK(source_characters > 0),
 chunk_count integer NOT NULL CHECK(chunk_count > 0), indexed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(context_id,model)
);
CREATE TABLE __SCHEMA__.embedding_chunks (
 context_id text NOT NULL, model text NOT NULL, ordinal integer NOT NULL CHECK(ordinal >= 0),
 start_character integer NOT NULL CHECK(start_character >= 0), end_character integer NOT NULL,
 dimensions integer NOT NULL CHECK(dimensions > 0), value vector NOT NULL,
 CHECK(end_character > start_character), CHECK(vector_dims(value) = dimensions),
 PRIMARY KEY(context_id,model,ordinal),
 FOREIGN KEY(context_id,model) REFERENCES __SCHEMA__.embedding_indexes(context_id,model) ON DELETE CASCADE
);
CREATE INDEX ON __SCHEMA__.embedding_chunks(model,dimensions);
ALTER TABLE __SCHEMA__.embedding_jobs ADD COLUMN model text;
ALTER TABLE __SCHEMA__.embedding_jobs ADD COLUMN attempts integer NOT NULL DEFAULT 0;
ALTER TABLE __SCHEMA__.embedding_jobs ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE __SCHEMA__.embedding_jobs ADD COLUMN error_code text;
CREATE INDEX ON __SCHEMA__.embedding_jobs(model,next_attempt_at);
