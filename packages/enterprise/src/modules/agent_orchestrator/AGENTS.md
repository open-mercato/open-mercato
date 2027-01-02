# Agent Orchestrator — Agent Guidelines

Enterprise module (`packages/enterprise/src/modules/agent_orchestrator/`, gated by `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true`) for **propose-only** AI agents. Every agent returns a typed, validated `AgentResult` (`research | proposal | artifact`), persists an `AgentRun` (plus an `AgentProposal` for proposals), and never writes domain state directly — writes flow only through `proposal → disposition → effector (command)`. `agentRuntime.run()` dispatches `native` (default, including file-defined agents) and `external` adapters through shared overlays.

## Pre-GA Lifecycle & Migration Policy

`agent_orchestrator` is **Pre-GA** (shipped since 0.8.0):

- **Stacked migrations:** Use standard stacked MikroORM migrations (`yarn db:generate` + updating `migrations/.snapshot-open-mercato.json`, per `packages/core/AGENTS.md`). Legacy `squash-only` / `zero-DDL` rules are retired — do not store new persistent schema fields in JSONB, spans, or module-config stand-ins to avoid DDL.
- **No BC until GA:** every contract surface this module owns, `modules/agent_orchestrator/**` import paths included, may change or be removed without bridges or waivers; still add an `upgrade-notes/unreleased/` fragment. Other exports and shared/core contracts follow `BACKWARD_COMPATIBILITY.md`.

## Always

1. **Keep every agent propose-only** — return `{ kind: 'research', data }`, `{ kind: 'proposal', proposal }`, or `{ kind: 'artifact', artifacts[], summary? }`; domain writes happen ONLY via `proposal → disposition → effector` on the command bus (`executeProposal.ts`). Fail-closed `agentNoBypassSubscriber` rejects flush-time writes outside an agent's command path.
2. **Dispatch through DI** — resolve `agentRuntime`, `dispositionService`, `guardrailService`, etc. via `container.resolve(...)`; never import and call runners directly.
3. **Separate `agentType` and `resultKind`** — `agentType` (`researcher | decision_maker | action`) is authoring intent; `resultKind` (`research | proposal | artifact`) is runtime output. Never assert equality or reintroduce retired wire values (`informative`/`actionable`, guarded by `__tests__/agent-taxonomy-rename.test.ts`).
4. **Use the single `WorkflowInstance` engine** — every `ProcessDefinition` targets a `WorkflowDefinition` (single-agent mode materializes a real workflow). `ProcessInstance` is a derived read-model projection (`status` from `workflow_instances`); execution identity belongs to the workflow principal, never `ProcessInstance.triggeredBy`.
5. **Enforce fail-closed auto-approval** — `DispositionService` (`lib/disposition/autoApprovalPolicy.ts`) treats confidence as evidence, not authorization. Check tenant switch, guardrails (`holdsAutoApproval`), trace completeness (`≥1 AgentSpan` persisted before `run()` returns), and server-side action risk (`WorkflowSafeCommandDefinition.risk`, undeclared = `high`; agent risk only raises) before confidence; missing/null confidence always routes to a human `USER_TASK`.
6. **Never auto-derive a Caseload option** — `selectedOptionId` must come from human choice (multi-option preselects nothing; `leadProposalOption` is display-only, guarded by `__tests__/caseload-option-set.test.tsx`).
7. **Preserve file-agent propose-only gates and OUTCOME subset** — native `readOnly` + `mutationPolicy: 'read-only'` and `loadFileAgents` rejection of `isMutation: true` or unknown tools. Keep OUTCOME schemas in `lib/sdk/outcomeSchema.ts`'s subset (no `oneOf`/`anyOf`/`allOf`/`$ref`/`format`).
8. **Run `yarn generate` after editing `agents/<id>/`** — regenerates `generated/file-agents.generated.ts` (loaded directly by the native runtime; no external container restart needed).
9. **Scope every query by `tenantId` + `organizationId`** — except global pricing rows (null-scoped `agent_model_price_schedules`, unscoped `agent_pricing_discrepancies`). Treat `AgentSpan`, `AgentToolCall`, `AgentEvalResult`, `AgentGuardrailCheck`, `AgentContextBundle`, `AgentRunReview` and terminal `AgentRun` rows as append-only.
10. **Sync `encryption.ts` plain-string `entityId` maps** — update `defaultEncryptionMaps` whenever entities/columns change and keep `__tests__/encryption-map-entity-ids.test.ts` green so encrypted fields never silently persist as plaintext.
11. **Keep ACLs, egress gates, and tool intersection fail-closed** — mirror every new `acl.ts` feature in `setup.ts` `defaultRoleFeatures`, run `yarn mercato auth sync-role-acls`, and keep `acl-coverage.test.ts` green. Gate invocations via `requiredFeatures` at `enforceAgentInvocable`. Reuse `agent_orchestrator.agents.run` for read-only file-agent MCP tools, EXCEPT network egress / side-effecting tools which require dedicated default-off features (`agent_orchestrator.web_search`, `agent_orchestrator.web_fetch`). Default `OM_AGENT_TOOL_ACL_MODE=intersect` (fail-closed `409 agent_principal_missing` when a declared principal is missing).
12. **Enforce SSRF, OTel, and public rate limits** — web egress (`@open-mercato/web-research`) runs server-side with socket-level SSRF + per-hop DNS pinning; OTel tenant endpoints use `resolveOtelExportDestination` (vetted, pinned, fail-closed) with zero `@opentelemetry/*` imports; `/identity/*` and `/trace/ingest` call `enforcePublicEndpointRateLimit` BEFORE credential checks.
13. **Run gated integration tests** after changing run, trace, or OTel export code: `.ai/qa/gated-integration-tests.md`.
14. **Return run content only through `lib/access/`** — input, output, errors, tool payloads and artifacts go to the run's starter or a `trace.view_content` holder (`runContentAccess.ts`); every surface uses `runContentRedaction.ts` and sets `contentRedacted`. List each new GET route in `__tests__/run-content-routes.guard.test.ts`.
15. **Treat every tool as reading private data** unless `lib/runtime/toolDataFlow.ts` names it — after such a tool ran, `runWebAccess.ts` limits `web_search`/`web_fetch` for the whole run tree.

## Ask First

- Weakening the OUTCOME → Zod compiler subset, `FileAgentDescriptor` shape, or core tool ids (`load_skill`, `run_skill_script`, `delegate_agent`).
- Changing disposition threshold semantics, auto-approve vs `user_task` boundaries, or `agentNoBypassSubscriber`.
- Changing identity credential modes (`internal`/`oauth_client`/`authmd`), `/identity/*` OAuth/ID-JAG contracts, delegation-grant revocation, or trace-ingest HMAC.
- Raising the `isolated-vm` sandbox 30s timeout or widening sandbox globals.
- Applying migrations locally with `yarn db:migrate`; PRs ship migration files + `.snapshot-open-mercato.json`.

## Never

- Never let a file-agent script or local tool touch `fs`, net, `require`, or `process`, mutate domain state, or escape `isolated-vm` (30s / 32 MB cap).
- Never reference an app-module `defineAiTool` (`apps/<app>/src/modules/**`) from a file agent's `tools:` unless it is Node-safe (no UI/Next.js imports), read-only (`isMutation: false`), and declares `requiredFeatures`.
- Never include `agents/**/scripts/**` or `agents/**/tools/**` in `tsconfig.json` builds — keep them excluded.
- Never hand-edit `generated/file-agents.generated.ts`.
- Never trust model-reported active agent/skill/outcome — resolve active run identity from trusted runtime ALS (`runContext.ts`).
- Never give a sub-agent a `proposal` outcome or nested `subAgents` (depth cap = 1, research-only, caller scope).
- Never expose cross-tenant data, mutate append-only audit rows, or query encrypted `action_logs.context_json` directly (use `actionLogService.listByCorrelationKeys`).

## Validation Commands

```bash
yarn workspace @open-mercato/enterprise test src/modules/agent_orchestrator
yarn workspace @open-mercato/enterprise typecheck
yarn workspace @open-mercato/cli test agent-files --passWithNoTests=false
yarn generate
```

## Task Router — Detailed Reference Docs

| Topic | Guide |
|---|---|
| Taxonomy (`agentType`/`resultKind`), action vocabulary, Caseload disposal | [`.ai/docs/agent-orchestrator/taxonomy-and-caseload.md`](../../../../../.ai/docs/agent-orchestrator/taxonomy-and-caseload.md) |
| Process model, triggers, milestones, outcomes, runtime selection, lifecycle | [`.ai/docs/agent-orchestrator/process-model.md`](../../../../../.ai/docs/agent-orchestrator/process-model.md) |
| Trace capture, encrypted content artifacts, OTel export, output integrity | [`.ai/docs/agent-orchestrator/trace-otel-and-integrity.md`](../../../../../.ai/docs/agent-orchestrator/trace-otel-and-integrity.md) |
| Principals, tool ACL `intersect`, audit correlation, web egress & env vars | [`.ai/docs/agent-orchestrator/identity-and-web-egress.md`](../../../../../.ai/docs/agent-orchestrator/identity-and-web-egress.md) |
| File agents (`agents/<id>/`), DI, API routes, rate limits, cockpit, preview UI | [`.ai/docs/agent-orchestrator/file-agents-and-surfaces.md`](../../../../../.ai/docs/agent-orchestrator/file-agents-and-surfaces.md) |
| Entity constraints (`data/entities.ts`) & stacked migration policy | [`.ai/docs/agent-orchestrator/data-model.md`](../../../../../.ai/docs/agent-orchestrator/data-model.md) |
| Offline evals, record/replay, per-case tool mocks (`cases[].mocks`) | `apps/docs/docs/framework/ai-assistant/agent-eval-ci.mdx` |
| Scaling & worker-fleet sizing | `apps/docs/docs/deployment/agent-orchestration-scaling.mdx` |
| Peer guides | `packages/enterprise/AGENTS.md`, `packages/ai-assistant/AGENTS.md`, `packages/core/src/modules/workflows/AGENTS.md`, `packages/core/AGENTS.md`, `packages/cli/AGENTS.md` |
| Design specs | `.ai/specs/enterprise/agent-orchestrator/` |
