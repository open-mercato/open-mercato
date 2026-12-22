# MCP development server hardening for release/v0.9.x (#2670)

## Scope

Backport the supported loopback default, API key validation and per-request authorization checks to the MCP development server. Keep the existing development command, its API key configuration and the tool contract. This change is scoped to the development transport on v0.9. The original implementation is described in the v0.10 upgrade notes and this backport is delivered in PR #13613.

## Migration & Backward Compatibility

- The default development listener is `127.0.0.1`. Existing local clients continue to connect to the same port and route.
- Operators whose authorized development client connects from a different interface must set `MCP_DEV_HOST` explicitly to the intended listener address and retain their existing private network controls. Update deployment configuration before upgrading and restart the development server. Avoid changing the listener for ordinary local use.
- Clients continue to provide their configured API key. The server checks its current authorization on each request; changed or expired credentials are handled through the standard API key administration workflow. No stored credentials or data are migrated.
- No command, required flag, API route, or response schema is removed. An explicit supported listener option preserves intentional non-loopback connections, so this change does not require the emergency removal exception. See `upgrade-notes/unreleased/2026-12-21-v09-mcp-dev-server.md`.

## Validation

The backport includes the existing focused development-server tests for the listener defaults, explicit host option, key validation and current authorization. The author reported 5/5 passing tests on the implementation head. Release CI verifies the final PR. This note does not modify production behavior.
