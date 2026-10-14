# Owner discovery and simulation boundary

Anywhere exposes authenticated administrator endpoints:

- `GET /api/simulation/contract`: operations owned by this service and their canonical production boundaries.
- `POST /api/simulation/execute`: validate `{operation,input}` against the owning canonical Zod schema without model calls, database mutation, social sends or runtime commands.

Supported validation operations: run, resource.create, resource.patch, search and social.bind. Results explicitly label `effects:none` and return canonical normalized input or safe issue paths/codes. This is validation-only simulation, not a claim to reproduce external provider behavior or user-specific runtime state.

Real run/resource/search/social execution uses the corresponding production API, authenticates the caller and checks current project/connection grants. Consumers use the contract instead of copying prompts/defaults or reading the owner's database. Tests/simulation.test.ts (under src/interfaces) pins schema behavior and absence of external dependencies. External-effects acceptance remains separate and requires the real selected integration/account.
