/** Changing prompts, tokenizer special-token handling or chunk bounds requires reindexing. */
export const EMBEDDING_INDEX_VERSION = 'gemma-search-v2:ctx2048:input512:overlap128cp';
export const EMBEDDING_CONTEXT_TOKENS = 2048;
// Installed pooled llama.cpp embeddings require each input to fit the launcher's physical ubatch, too.
export const EMBEDDING_REQUEST_TOKENS = Math.min(EMBEDDING_CONTEXT_TOKENS, 512);
export const EMBEDDING_OVERLAP_CHARACTERS = 128;
export const EMBEDDING_MAX_DOCUMENT_CHARACTERS = 1_000_000;
export const EMBEDDING_MAX_CHUNKS = 4096;
