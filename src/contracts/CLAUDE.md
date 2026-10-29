# Contracts sector

Owns all JSON API schemas, inferred TypeScript DTOs and Magpie session header name. Shared primitive IDs, connector configuration and terminal protocol live here without runtime/CLI import cycles. Terminal schemas generate native Swift and OpenAPI; SocialInput attachment IDs share run limits. Generates contracts/schemas.json, openapi.json and fixtures.json consumed by native Swift/web/CLI. No database, HTTP or agent runtime imports. Preserve required wire fields; patch schemas must never populate creation defaults. Tests: contracts.test.ts; cross-client fixture tests.
