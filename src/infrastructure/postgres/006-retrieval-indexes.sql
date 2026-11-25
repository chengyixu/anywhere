-- Speed up semantic retrieval as embedding_vectors and embedding_chunks grow:
-- 1. Lookup chunks for top-K winning vector digests without scanning the full chunk table.
-- 2. Partial halfvec(768) HNSW cosine index for 768-dimensional Gemma vectors (re-ranked with exact float32 cosine).
CREATE INDEX IF NOT EXISTS embedding_chunks_model_digest_idx
  ON __SCHEMA__.embedding_chunks(model, digest);
CREATE INDEX IF NOT EXISTS embedding_vectors_768_hnsw_idx
  ON __SCHEMA__.embedding_vectors
  USING hnsw ((value::halfvec(768)) halfvec_cosine_ops)
  WHERE dimensions = 768;
