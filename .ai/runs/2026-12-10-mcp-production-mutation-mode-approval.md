# Production default for `OM_MCP_MUTATION_MODE`

Source doc: `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`

## Goal

Default `OM_MCP_MUTATION_MODE` to `approval` in production (`NODE_ENV=production`) and in production deployment manifests (full-app Docker Compose and Railway), while preserving explicit `direct` / `deny` / `approval` overrides and keeping `direct` as the non-production default.

## Scope

- Runtime exposure resolution in `@open-mercato/ai-assistant` (`mcp-exposure.ts`, `api/tools/execute/route.ts`, `cli.ts`, and MCP integration test helpers).
- Production deployment manifests and templates (`starters/docker/compose.fullapp.yml`, `docker-compose.fullapp.yml`, `packages/create-app/template/docker-compose.fullapp.yml`, `packages/cli/src/lib/deploy/railway/env.ts`, `apps/mercato/.env.example`, `packages/create-app/template/.env.example`).
- Operator documentation, spec update, `UPGRADE_NOTES.md`, and `BACKWARD_COMPATIBILITY.md`.
- Unit and manifest tests covering production defaults, overrides, cache invalidation, and Compose/Railway sync.

### Non-goals

- Changing the default for local development (`NODE_ENV=development` / `test` / unset) or `.dev.yml` Compose stacks.
- Refusing startup when `OM_MCP_MUTATION_MODE` is unset in production (operators get a safe `approval` default rather than a crash-loop).
- Changing `POST /api/ai_assistant/tools/execute` raw mutation refusal (`403` in all modes) or Code Mode `execute` explicit-direct requirement.
- Touching database schema, ACL definitions, or UI components.

## Implementation Plan

### Phase 1: Production-safe MCP mutation mode runtime default
- Step 1.1: Default `resolveMcpExposureConfig` to `approval` when `NODE_ENV=production` and no CLI/env mode is configured; key `resolveToolsApiMutationMode` cache on `NODE_ENV`; update CLI help text; add unit tests.
- Step 1.2: Update MCP integration helpers (`mcpHttpServer.ts`, `aiAssistantFixtures.ts`, `TC-AI-ATTACHMENT-OWNER-TRANSFER-001.spec.ts`) so direct-mode transfer tests explicitly opt into `direct` and `resolveIntegrationMcpMutationMode` mirrors the production default.

### Phase 2: Production deployment manifests and templates
- Step 2.1: Default `OM_MCP_MUTATION_MODE` to `approval` in production full-app Compose files (keeping root duplicate synced with `starters/docker/compose.fullapp.yml` and `.dev.yml` blank) and in Railway env generation; update `.env.example` and sync to create-app template; update Compose and Railway tests.

### Phase 3: Docs, upgrade guidance, and verification
- Step 3.1: Update `apps/docs/docs/framework/ai-assistant/mcp.mdx`, `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`, `UPGRADE_NOTES.md`, and `BACKWARD_COMPATIBILITY.md` (keeping harness context budgets green).
- Step 3.2: Run full configured validation gate plus Compose, Railway, and create-app budget tests.
- Step 3.3: Finalize PR body/labels, run `om-auto-review-pr --autofix`, post summary comment, and promote PR to ready.

## Risks

- Changing the unset production default from `direct` to `approval` alters a STABLE operational default for existing production deployments that relied on implicit direct typed-tool writes; operators who deliberately want direct writes must set `OM_MCP_MUTATION_MODE=direct` (or `deny` for read-only). Recorded in `UPGRADE_NOTES.md` and `BACKWARD_COMPATIBILITY.md` with named maintainer waiver pending.
- Integration test runner (`packages/cli/src/lib/testing/integration.ts`) runs the ephemeral app and Playwright under `NODE_ENV=production`; `TC-AI-ATTACHMENT-OWNER-TRANSFER-001` must explicitly pass `mutationMode: 'direct'` when spawning its test MCP server, and `resolveIntegrationMcpMutationMode` must mirror the production default.

## Progress

PR: #12135

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Production-safe MCP mutation mode runtime default

- [x] 1.1 Default MCP mutation mode to approval in production runtime and add unit tests — ef29be64ef
- [x] 1.2 Align MCP integration helpers with production approval default — 608c701fba

### Phase 2: Production deployment manifests and templates

- [x] 2.1 Set production approval default in Compose, Railway, and env templates with tests — 3ec7e7ece9

### Phase 3: Docs, upgrade guidance, and verification

- [x] 3.1 Update MCP docs, spec, upgrade notes, and backward compatibility entry — 2fb02df310
- [x] 3.2 Run full validation gate and targeted manifest/budget tests — verified locally (all 9 gate commands + 81/81 workspace test tasks + 31 manifest/budget tests passed)
- [x] 3.3 Finalize PR, run om-auto-review-pr, and promote draft to ready — PR #12135 reviewed, labeled, and promoted to ready
