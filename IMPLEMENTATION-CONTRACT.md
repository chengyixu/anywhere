# Shared implementation contract

Read `src/contracts/index.ts` and `src/domain/ports.ts`. They are canonical. Do not redefine DTOs in web/iOS/adapters. Ask main via report if a contract extension is necessary; independent implementation files may import them freely.

## HTTP routes

All `/api/*` except `/api/health` require `Authorization: Bearer <Anywhere token>`. JSON error `{error:{code,message}}`. Auth token scopes are owner + allowed project IDs; admin may configure resources. REST returns JSON directly, not a data envelope.

- GET /api/health → Health
- GET /api/me → Principal
- GET /api/resources?kind=<ResourceKind> → Resource[]
- POST /api/resources → Resource; ResourceInput body
- PATCH /api/resources/:id → Resource; `{patch:ResourcePatch,revision:number}`
- DELETE /api/resources/:id → `{ok:true}`
- GET /api/bindings → SessionBinding[]
- POST /api/bindings → SessionBindingInput → SessionBinding (has gatewaySessionId to send through Magpie)
- POST /api/archive/sync → `{imported:number,bindings:number,errors:string[]}`; admin only, configured Magpie reader
- POST /api/context/search → SearchQuery → SearchResult
- GET /api/context/index/status?projectId=p → EmbeddingStatus, current model complete/pending/failed coverage
- POST /api/context/index/rebuild → `{projectId}` → ReindexResult; admin-only explicit selected-model requeue
- GET /api/context/:id?neighbors=2 → ContextItem[]
- GET /api/context/catchup?projectId=p&consumer=s&limit=30 → ContextPage (does not acknowledge)
- POST /api/context/ack → `{projectId,consumer,through}` → `{cursor:number}`
- GET /api/runs?threadId=t → Run[]
- POST /api/runs → RunInput → Run, HTTP 202
- GET /api/runs/:id → Run
- POST /api/runs/:id/cancel → Run
- GET /api/runs/:id/events → SSE with `event: state`, JSON Run; reconnect durable current state first
- POST /api/socials/bindings → SocialBindingInput → Resource
- POST /api/runtime/:sourceId/claim → RuntimeTask or null
- POST /api/runtime/:sourceId/tasks/:taskId/complete → RuntimeResult → Run

Source/device/social/deployment configuration uses Resource. Thread/workspace/source can parent to project/device; Resource config holds typed integration-specific runtime settings. No secrets in Resource.config; credential refs point to protected environment/file store, never return values. A thread's parentId is its projectId. A social resource config: `{platform:'telegram'|'wechat',credentialRef:'ENV_NAME', ...}`. Internal input/delivery admission called through application service, not a public arbitrary platform webhook without verification.

## Source and runtime rules

`Store` validates project scope for context/runs; `createBinding` requires authorized source + project/thread consistency. `ownerId` must come from auth, not request input. A gatewaySessionId is an opaque source/owner-specific generated ID. ArchiveReader reads existing Magpie API (admin auth server-side), normalizes with retained archive provenance; no per-machine duplicate upload required.

AgentRunner uses hosted Pi with explicit tools; Magpie base URL/token/model configured explicitly from protected env. No default vendor/login switching. Embeddings uses explicit Gemma endpoint/model. Missing config is a 503 or explicit SearchResult semantic unavailable, never fake semantic ranking.

Runtime connectors poll/claim via outbound HTTP, invoking only selected registered Herdr source targets. No arbitrary server-provided shell string execution. Unknown outcomes aren't automatically repeated. Social connection adapters run only when explicitly enabled with secret refs available; sender/project binding precedes dispatch; long-task output remains stored if delivery fails.

## Work ownership

Main: contracts, domain ports, package/build scripts, documentation/map/verification/integration.
Core worker: src/application/** and src/infrastructure/postgres/** + tests/core*.test.ts.
Integrations worker: src/infrastructure/magpie/**, src/infrastructure/pi/**, src/infrastructure/embeddings/**, src/infrastructure/runtime/**, src/interfaces/**.
Web worker: web/** only.
iOS worker: ios/** only; use generated contract models from contracts if generation not ready coordinate via report, do not create a second canonical schema.
Social worker: src/channels/** only and docs/social-setup.md.
CLI worker: src/cli/**, src/client/**, extensions/** only.

Each worker owns meaningful failing-then-green tests for its behavior, must run tests/typechecks in owned scope, and must not commit, stage other workers' files, deploy or modify production. No shared worktree creation is necessary for nonoverlapping source paths. No local memory or fake records in product flows. npm package changes only by main to avoid lock conflicts.
