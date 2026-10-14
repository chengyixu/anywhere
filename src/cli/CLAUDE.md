# CLI and MCP sector

Owns command parsing, protected local configuration, JSON/text output, SDK MCP stdio and outbound runtime connector. Stdout is protocol-only for MCP. No duplicate transcript collector or user config auto-install. Scope source credential and native target whitelist; don't replay unknown runtime work. Shared client owns HTTP. Tests cover actual subprocess paths as well as controlled server boundary.
