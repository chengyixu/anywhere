# Persistence sector

Owns migrations and Store implementation: registry, grants/tokens, bindings, context projections/vectors/cursors, runs/runtime tasks and social intake/delivery intent. SQL schema lives in versioned SQL, not copied client facts. Every transaction sets a validated schema search path. Scope before ranking/fetch, CAS resource edits, idempotency collision detection and explicit unknown outcomes are mandatory. No production database in tests. Tests: tests/core-store.test.ts, core-archive-replay.test.ts and core-service.test.ts.
