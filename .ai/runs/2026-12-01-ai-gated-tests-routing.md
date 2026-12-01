# Execution plan: route agents to env-gated AI integration tests, add real MCP HTTP server coverage

Engine: om-auto-create-pr (steps: 7, --loop: no)

## Goal

Make the AI integration tests that need a provider key or a non-default app mode discoverable and runnable locally, so developers and coding agents run them when they change the code those tests guard, and add the missing no-model integration coverage for a real `mcp:serve-http` server (T-1). None of this may block CI or add flaky tests.

## Background (verified on origin/main, 2026-12-01)

- LLM-dependent specs already skip cleanly: `agent_orchestrator/__integration__/helpers/llmProvider.ts` (`hasConfiguredLlmProvider`, `isModelUnavailableResponse`), used by ~17 specs, e.g. TC-AGENT-TRACE-004/005/006 and TC-AGENT-OTEL-003. These are the T-3 tests; they exist and run when the app has a working provider key.
- Mode-dependent specs skip unless the app was booted with `OM_MCP_MUTATION_MODE=deny|approval` (TC-AI-MCP-MUTATION-013, TC-AI-MCP-APPROVAL-015). Their doc comment says CI enables them, but nothing in `.github/` does. These are the T-2 tests.
- Discovery-level gating via `integrationMeta.requiredEnvVars` / `requiredAnyEnvVars` is documented in `.ai/qa/AGENTS.md` (e.g. catalog `ai-categorization/meta.ts` needs `OM_DECISION_*`).
- No AGENTS.md or skill tells anyone which of these tests exist, how to run them, or which code changes should trigger them. When the ephemeral suite runs, they show up as skipped and nothing points that out.
- Correction (2026-12-01, during Phase 2): a real `mcp:serve-http` is already started by `ai_assistant/__integration__/helpers/mcpHttpServer.ts` (#10772) for TC-AI-ATTACHMENT-OWNER-MCP-001 / -TRANSFER-001, which cover session-token tool calls and the no-token refusal. Not covered by a real-server spec: `tools/list` filtering per principal, the 401s for a missing key and an unknown session header, and per-call refusal of a tool the server key lists but the session user lacks. TC-AI-MCP-SERVER-019 adds those on top of the existing helper. Commit 0e4c0b4e0d briefly replaced that helper; the next commit restores it unchanged.

## Scope

- A catalogue of env/mode-gated AI integration tests: what each needs, the exact local command, and the source paths whose changes should trigger a run.
- Routing pointers so agents reach that catalogue from the module AGENTS.md they already read.
- New T-1 integration spec(s): start a real `mcp:serve-http`, list tools with a platform MCP key and with a session token, check ACL filtering, and call a plain (non-agent) tool. Agent-tool success stays out (needs a model).
- Local verification run of T-2 (both modes) and T-3 (with the author's own key) with the outcome reported on the PR.

## Non-goals

- No CI workflow change (T-2 mode matrix is a separate PR needing maintainer approval).
- No provider key as a CI secret.
- No in-app deterministic test model (separate spec if pursued).
- No changes to the existing T-2/T-3 specs beyond fixing a stale "CI enables it" comment, if confirmed stale.
- No edits to shared-collection skills (`om-integration-tests` comes from open-mercato/skills).

## Implementation Plan

### Phase 1: Catalogue and routing (docs)

1.1 Write `.ai/qa/gated-integration-tests.md`: one row per gated group (LLM provider, MCP mutation mode, OTel content export, decision fixture), with requirement, local command, trigger paths, and the skip mechanism used.
1.2 Link it from `.ai/qa/AGENTS.md` (next to the env-metadata section) and add short trigger pointers in `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md` and `packages/ai-assistant/AGENTS.md`. The ai-assistant chain is already over budget with a ratchet baseline, so its pointer must be net-zero bytes (tighten an existing line); verify with `node scripts/check-agents-md-budget.mjs`.
1.3 Correct the stale "CI enables it" wording in TC-AI-MCP-MUTATION-013 / APPROVAL-015 doc comments if confirmed against `.github/workflows/ci.yml`.

### Phase 2: Real MCP HTTP server coverage (T-1, no model)

2.1 Add a helper that boots `mercato ai_assistant mcp:serve-http` on a free port against the ephemeral app's env and tears it down; skip with a reason if it cannot start.
2.2 Add TC-AI-MCP-SERVER-0xx spec(s): tools/list with the platform key and with a user session token returns only ACL-permitted tools; a plain read tool call succeeds; an unauthorized call is refused. Self-contained fixtures, cleanup in `finally`.

### Phase 3: Local verification

3.1 Run T-2 locally in both modes (`OM_MCP_MUTATION_MODE=deny` and `=approval`) and the new T-1 specs; record results.
3.2 Run T-3 specs locally with a provider key; record pass/skip counts (no key values in any output).

## Risks

- `mcp:serve-http` may need env the ephemeral runner does not forward to child processes; Phase 2.1 discovers this and the spec skips with a reason rather than failing.
- AGENTS.md budget ratchet: any net growth in the ai-assistant chain fails `agents:check-budget`; keep the catalogue in `.ai/qa/`.
- T-3 local runs cost money and model output varies; they are run once for evidence, never in CI.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Catalogue and routing (docs)

- [x] 1.1 Write the gated integration test catalogue — afdcabc28c
- [x] 1.2 Link the catalogue from QA and module AGENTS.md files — 4137daf0d3
- [x] 1.3 Correct stale CI wording in mutation-mode spec comments — 9cbd508b39

### Phase 2: Real MCP HTTP server coverage (T-1, no model)

- [x] 2.1 Add mcp:serve-http boot helper — ca3372139c (reuses the existing helper from #10772)
- [x] 2.2 Add real MCP server integration specs — ca3372139c

### Phase 3: Local verification

- [x] 3.1 Run T-2 in both modes and T-1 locally — evidence only: deny 1/1, approval 7/7, TC-AI-MCP-SERVER-019 3/3 runs passed
- [x] 3.2 Run T-3 locally with a provider key — 775542f302; 11 passed, 1 skipped (TRACE-006 run case: no S3 trace storage)
