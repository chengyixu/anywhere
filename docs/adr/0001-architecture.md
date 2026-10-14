# ADR-0001: One core and canonical contracts

Status: implemented foundation; external integration admission remains explicit.

One logical Anywhere core owns identity, project/thread bindings, retrieval projections and runs. PostgreSQL provides transactions, jobs, cursors and lexical/vector retrieval. Keep domain and use cases independent of HTTP/agent/storage implementations. Existing Magpie is the original LLM evidence and provider authority; no duplicate local conversation collectors or provider registry.

A typed Zod contract generates OpenAPI, JSON Schema, fixtures and Swift models. Web, CLI, MCP, Pi tools and channel adapters depend on it. Native sessions and filesystem state remain native. Hosted Pi has explicit tools and resources, not the host's ambient configuration.

Durable dispatch is at least-once intake with idempotent accepted requests, not an unsupported exactly-once remote execution claim. Unknown outcomes require inspection. One active native session writer and per-thread run serialization prevent duplicate work. Social platform-specific reply state remains outside model context.

Alternatives rejected: independently writable memory stores per device, copying full native session files between harnesses, importing another agent runtime solely for messaging, speculative Kafka/vector services and silent semantic-search substitutes. These add authorities or obscure failure boundaries before measured need.

Tradeoffs: the initial core remains a shared availability dependency, exact native state does not migrate, and the existing Magpie viewer cannot establish unlimited complete archival. Off-host backup, durable retained evidence and transparent health address defined failures; deployment must verify its actual retention and account scopes.
