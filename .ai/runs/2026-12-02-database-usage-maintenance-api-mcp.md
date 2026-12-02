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

- [ ] 1.1 Characterize current authorization
- [ ] 1.2 Add database_usage.automation feature
- [ ] 1.3 Extend authorization with bound API-key branch
- [ ] 1.4 Update route OpenAPI descriptions and route tests
- [ ] 1.5 Integration spec TC-DBUSAGE-003
- [ ] 1.6 Docs maintenance API section and AGENTS.md pointer

### Phase 2: MCP tools

- [ ] 2.1 Tool-context authorization adapter and projections
- [ ] 2.2 ai-tools.ts with three read-only tools
- [ ] 2.3 Tool unit tests
- [ ] 2.4 Docs MCP section and mcp.mdx listing
