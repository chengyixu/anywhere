# Channel state sector

Owns Postgres receiver identity/checkpoints/fenced leases and AES-GCM protected transport secrets. Implements channel state contracts, not model memory. Credential values never go in resource configuration/status or logs. Peer token scope includes account plus peer. Lease expiry fences checkpoint writes. Tests: tests/channel-state.test.ts with isolated PostgreSQL.
