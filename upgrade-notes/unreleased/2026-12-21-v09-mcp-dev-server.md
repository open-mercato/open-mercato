---
pr: 13613
spec: .ai/specs/2026-12-21-mcp-dev-server-v09-hardening.md
---

## MCP development server defaults to loopback (v0.9, #2670)

The `mcp:dev` development server now defaults to `127.0.0.1`. Its command, port, route and API key configuration remain supported. Local clients do not need a configuration change.

Operators whose authorized development clients reach the server through another interface, such as a private container network, must explicitly configure `MCP_DEV_HOST` for the intended listener address before upgrading. Keep the listener confined to the intended private network and restart the server. Confirm the normal development client can connect. Do not change the default for ordinary local use.

API key authorization is checked on each request. If a key has been replaced, expired or revoked, use normal API key administration to configure a current key with the required permissions. No data migration is necessary.
