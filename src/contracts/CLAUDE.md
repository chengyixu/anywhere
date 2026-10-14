# Contracts sector

Owns all JSON API schemas, inferred TypeScript DTOs and Magpie session header name. Generates contracts/schemas.json, openapi.json and fixtures.json consumed by native Swift/web/CLI. No database, HTTP or agent runtime imports. Preserve required wire fields; patch schemas must never populate creation defaults. Tests: contracts.test.ts; cross-client fixture tests.
