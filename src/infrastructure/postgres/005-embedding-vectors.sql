-- Chunks repeat heavily (shared boilerplate embeds to identical vectors), so exact search scored hundreds of thousands of copies.
-- Each distinct vector is now stored once, keyed by the md5 of its text form; chunks keep only offsets and that key.
CREATE TABLE __SCHEMA__.embedding_vectors (
 model text NOT NULL, digest text NOT NULL, dimensions integer NOT NULL CHECK(dimensions > 0), value vector NOT NULL,
 CHECK(vector_dims(value) = dimensions),
 PRIMARY KEY(model,digest)
);
INSERT INTO __SCHEMA__.embedding_vectors(model,digest,dimensions,value)
 SELECT model,md5(value::text),dimensions,value FROM __SCHEMA__.embedding_chunks ON CONFLICT DO NOTHING;
ALTER TABLE __SCHEMA__.embedding_chunks RENAME TO embedding_chunks_old;
ALTER INDEX __SCHEMA__.embedding_chunks_pkey RENAME TO embedding_chunks_old_pkey;
DROP INDEX __SCHEMA__.embedding_chunks_model_dimensions_idx;
CREATE TABLE __SCHEMA__.embedding_chunks (
 context_id text NOT NULL, model text NOT NULL, ordinal integer NOT NULL CHECK(ordinal >= 0),
 start_character integer NOT NULL CHECK(start_character >= 0), end_character integer NOT NULL,
 dimensions integer NOT NULL CHECK(dimensions > 0), digest text NOT NULL,
 CHECK(end_character > start_character),
 PRIMARY KEY(context_id,model,ordinal),
 FOREIGN KEY(context_id,model) REFERENCES __SCHEMA__.embedding_indexes(context_id,model) ON DELETE CASCADE,
 FOREIGN KEY(model,digest) REFERENCES __SCHEMA__.embedding_vectors(model,digest)
);
INSERT INTO __SCHEMA__.embedding_chunks(context_id,model,ordinal,start_character,end_character,dimensions,digest)
 SELECT context_id,model,ordinal,start_character,end_character,dimensions,md5(value::text) FROM __SCHEMA__.embedding_chunks_old;
DROP TABLE __SCHEMA__.embedding_chunks_old;
