# Semantic search setup

Anywhere's Gemma adapter calls an explicitly configured OpenAI-compatible embedding endpoint. It validates model marker, vector dimension, finite nonzero vectors and query/document preprocessing. It does not quietly use the chat provider or label keyword results semantic when embeddings are unavailable.

The initial adapter uses the EmbeddingGemma query prefix `task: search result | query: ` and document prefix `title: none | text: `. Pin the actual model revision, tokenizer/prompt convention and vector dimension together; model changes require reindexing existing evidence under the new marker. FSearch inspires narrow candidate selection; database lexical search uses maintained pg_trgm/full-text indexes rather than copying a filesystem crawler.

For the installed llama.cpp runtime, `scripts/start-gemma.sh` starts a supplied, already verified GGUF model on loopback without downloading anything. Set GEMMA_MODEL_FILE, GEMMA_MODEL and optionally LLAMA_SERVER_BIN/GEMMA_PORT. Verify the selected model's documented pooling/configuration against the installed runner before deployment. Then configure GEMMA_EMBEDDINGS_URL=http://127.0.0.1:4890/v1/embeddings and GEMMA_DIMENSIONS to its actual dimensions.

No EmbeddingGemma weights were present in the inspected model caches. Attempts to retrieve public model revision metadata from Hugging Face failed with network TLS resets in this environment. Therefore local semantic-inference quality/performance has not been demonstrated; controlled endpoint tests validate the adapter contract only. No replacement embedding model was selected. The UI reports semantic unavailability explicitly while lexical recall remains labelled lexical.

Before production admission, run a bilingual evaluation set with Chinese questions over English evidence, vague references resolved using project/thread/time, exact names and typos, ambiguous candidates and unrelated projects. Verify authorization before candidate ranking, record Recall@k and inspect original fetched messages. Similarity scores are not calibrated correctness probabilities.
