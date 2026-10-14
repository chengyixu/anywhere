# Deployment templates

These templates do not modify or share official Magpie's image, data, secrets or network. Deploy Anywhere separately behind an authenticated HTTPS origin. Actual deployment is not performed by this source implementation.

Set protected .env values, including database password, owner/bootstrap identity, existing Magpie capability and optional archive/Gemma settings. The example Compose database uses pgvector PostgreSQL17 and a dedicated volume. Production should pin the approved image digest after verifying it; the template tag is not a claim of reproducible deployed image identity.

Build from repository root with `docker build -f deploy/Dockerfile .`; inspect the image and run source/integration verification before deployment. `docker compose -f deploy/compose.yaml config --quiet` validates shape without printing resolved secrets. Never publish resolved Compose output or .env contents.

The core binds loopback on the host; the reverse proxy owns public TLS. Set exact allowed web origins. Back up PostgreSQL and private state outside the host, retain the channel-encryption key securely, and test restoration. Do not claim a running Magpie implies body capture or indefinite retention; verify those settings and used protocol routes independently.

Social intake is enabled only for explicitly configured resources with secret references available. Do not pair accounts or send probes merely by reading this template. Inference/chat credentials remain server-side. Use a source-scoped Anywhere token for an outbound machine connector, never a Magpie admin token.
