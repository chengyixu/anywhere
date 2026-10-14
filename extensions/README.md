# Native Pi metadata and recall extension

`anywhere.ts` is a Pi extension that binds the native session to an authorized Anywhere project/thread, injects the canonical X-Magpie-Session only into the explicitly configured Magpie endpoint, and exposes scoped search/fetch/catchup/ack/status tools. It does not upload transcripts or switch the provider/model.

Configure protected Anywhere URL/token through the shared client loader. Set ANYWHERE_SOURCE_ID, ANYWHERE_PROJECT_ID, ANYWHERE_THREAD_ID and ANYWHERE_MAGPIE_URL, or ANYWHERE_PI_CONFIG pointing to a current-user mode0600 JSON file with `{sourceId,projectId,threadId,magpieUrl}`. The Anywhere token subject must equal the registered source ID and grant the intended project. IDs come from actual resource/session binding APIs, not labels.

Load explicitly for a local test using Pi's existing extension option, e.g. `pi --extension /absolute/path/to/anywhere.ts`. Shared distribution and persistent MCP/skill/extension configuration remain Magpie-owned; this source task does not auto-install it or edit ~/.pi settings.

A new prompt checks the revision and offers bounded context; tool calls fetch evidence through the core. Catchup is read-only until explicit acknowledgement. Retained records preserve source provenance and truncation; failed core access is reported, not replaced with fabricated memory.

Tests use the installed Pi extension loader with controlled API responses. No actual native user session or provider configuration was modified during implementation.
