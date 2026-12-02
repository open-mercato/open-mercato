# Execution plan — Database Usage maintenance API + MCP access

Source doc: .ai/specs/enterprise/2026-12-02-database-usage-maintenance-api-mcp.md
Spec PR: #11521

## Goal

Let API keys bound to a live installation superadmin (with the new `database_usage.automation` feature) read and refresh Database Usage data, and publish three read-only MCP tools over the same authorization helper and snapshot service.

## Scope

- `packages/enterprise/src/modules/database_usage/` (acl, lib/authorization, lib/toolAuthorization, lib/toolProjection, ai-tools.ts, routes' OpenAPI text, tests, integration spec, AGENTS.md)
- `apps/docs/docs/enterprise/database-usage.mdx`, `apps/docs/docs/framework/ai-assistant/mcp.mdx`
- Generated registries via `yarn generate`.

## Non-goals

- No schema, events, UI, or new API parameters; no rate limiter; no MCP refresh tool; no grants in setup.ts.

## Risks

- Security-sensitive authorization branch: covered by a unit matrix and integration ACL tests.
- Integration tests need an enterprise-enabled app; they run in CI.

## Decisions

- 2026-12-02 (user): the HTTP routes stay strict. An API key that carries an organization, including a chat session key whose session has a selected organization, is denied 403 on `/api/database_usage/*`. The MCP read tools keep ignoring the session's selected organization. Recorded in the spec (PR #11521), the docs and a unit test.

## Implementation Plan

### Phase 1: Machine access over HTTP

1.1 Characterize current authorization (API-key/portal/impersonation denied, interactive allowed).
1.2 Add `database_usage.automation` feature.
1.3 Extend `authorizeDatabaseUsagePrincipal` with the bound API-key branch + unit matrix.
1.4 Update route OpenAPI descriptions; route tests for API keys.
1.5 Integration spec TC-DBUSAGE-003 (API ACL matrix, refresh cooldown).
1.6 Docs: maintenance API section + AGENTS.md pointer.

### Phase 2: MCP tools

2.1 Tool-context authorization adapter + projections.
2.2 `ai-tools.ts` with three read-only tools; `yarn generate`.
2.3 Tool unit tests.
2.4 Docs: MCP section + mcp.mdx listing.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Machine access over HTTP

- [x] 1.1 Characterize current authorization — ad954f0264
- [x] 1.2 Add database_usage.automation feature — ad954f0264
- [x] 1.3 Extend authorization with bound API-key branch — ad954f0264
- [x] 1.4 Update route OpenAPI descriptions and route tests — ad954f0264
- [x] 1.5 Integration spec TC-DBUSAGE-003 — 5b774f9f8f
- [x] 1.6 Docs maintenance API section and AGENTS.md pointer — 7326279d79

### Phase 2: MCP tools

- [x] 2.1 Tool-context authorization adapter and projections — a0ce90ff39
- [x] 2.2 ai-tools.ts with three read-only tools — a0ce90ff39
- [x] 2.3 Tool unit tests — a0ce90ff39
- [x] 2.4 Docs MCP section and mcp.mdx listing — cd3ece5de5
