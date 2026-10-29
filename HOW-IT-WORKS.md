# How Anywhere works

All evidence belongs to the owner; there are no projects. Every Magpie gateway session is ingested automatically into a thread of its own, identified by its opaque gateway session ID. Requests already routed through Magpie use its existing retained evidence rather than being uploaded a second time from the machine.

The archive adapter fetches authenticated server-side evidence, marks bounded/truncated snapshots and derives stable context identities. PostgreSQL retains the projection, original provenance and indexing jobs. Search combines lexical and configured Gemma results by rank; a missing embedding service is explicitly unavailable. Exact fetch returns the original retained text with neighbors.

A user prompt creates a durable run. The worker claims one run per thread, opens the configured hosted Pi and supplies scoped search/fetch tools. Pi calls only the configured Magpie endpoint. The completed answer is stored independently of the browser/iOS connection. A native work request instead creates a runtime task claimed by an outbound connector with an owner-selected target whitelist.

Telegram and Weixin adapters normalize authorized platform updates. Intake commits an idempotent run before acknowledging a cursor. Replies use persistent intent and explicit accepted/failed/unknown states. Weixin's context_token is protected account/peer reply state, not memory. If platform reply authorization expires, the completed run remains available in Anywhere.

The web client follows Magpie's grouped compact interface. SwiftUI is native iOS; its models are generated from the same contract. CLI and MCP expose shared recall to existing native agents. Android is deferred.

Directory boundaries and test commands are in CLAUDE.md and CONTEXT.md. Each source sector owns a brief card; .sectormap.json makes the architecture visible to the installed OwlSpace Map engine.
