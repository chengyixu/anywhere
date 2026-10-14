# HTTP sector

Thin Hono routes validate canonical schemas and invoke Store/application contracts. Authenticate all private paths, use exact CORS origin allowlist, reject traversal/symlink escapes for web assets, never reflect credentials/errors from untrusted bodies. SSE revalidates access and begins with durable state. Server startup owns explicit migration/bootstrap and worker lifecycle; tests do not mutate production.
