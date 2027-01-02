# Agent Orchestrator — Identity, Audit Correlation & Web Egress

Reference extracted from `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`.
Specs: `.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-invocation-access-and-identity-binding.md`, `.ai/specs/enterprise/2026-07-11-agent-web-search-tool.md`.

## Agent Principals and Audit Correlation (`lib/identity/`)

`defineAgent({ principal: { roleFeatures, toolAcl?, required? } })`.

- `syncAgentPrincipals` (setup hook, `principals:sync` CLI) provisions one principal per organization (key `<agentId>@<orgId>`) through core `provisionExecutionPrincipal`; never write User/Role/ACL rows here.
- `runAs` is bound once in the runtime (`resolveRunAsForAgent`); never bind it per entry point. A `required` principal that is missing refuses with 409 `agent_principal_missing`.
- **Tool ACL:** `principal.toolAcl` or `OM_AGENT_TOOL_ACL_MODE` (default `intersect` everywhere); `intersect` uses `intersectFeatureGrants`. When `mode === 'intersect'` and no principal is bound, an agent declaring `principal` refuses fail-closed (`409 agent_principal_missing`); an agent without a `principal` declaration falls back to caller ACL with explicit `effective_mode: 'caller'` and `fallback_reason: 'no_principal'` in `om.tool_acl`. Denied tools never reach the model and are recorded in the manifest (`om.tool_acl`).
- Token minting, token verification and signed assertions all require an enabled agent that is not deleted. An assertion never re-creates a deleted agent.
- The `principal` summary on `GET /agents` / `/agents/:id` is for `agents.manage` holders only.
- Run writes carry `agentRunId` (and effector writes `proposalId`) in action-log `correlation_keys`: pass `auditCorrelation` on command contexts, or wrap tool phases in `withAuditCorrelation`. `GET /runs/:id/actions` reads them through `actionLogService.listByCorrelationKeys`; never query `context_json` (encrypted). A `proposalId` on an entry is trusted only when the proposal belongs to the `agentRunId` or `workflowInstanceId` on the same entry (`resolveVerifiedProposalIds` / `verifiedProposalId` in `lib/identity/actionAgentAttribution.ts`) — workflow effectors copy it from the user-writable context, so never link or list by an unverified one.

## Web Egress (`web_search` / `web_fetch`)

Read-only web access for agents. Two `defineAiTool`s on the existing `open-mercato` MCP server; agents opt in via `tools: [agent_orchestrator.web_search, agent_orchestrator.web_fetch]` in `AGENT.md` (example: `apps/mercato/src/modules/agent_examples/agents/deal_web_researcher/`).

- **Egress runs server-side** in the OM process through the `@open-mercato/web-research` engine (`lib/webSearch/`) — never the `isolated-vm` sandbox. The sandbox no-net rule and the renderer are untouched; the tools are ordinary `agent_orchestrator__web_search` / `agent_orchestrator__web_fetch` ids that ride the existing allowlist.
- **Sources are adapter packages**, discovered from `openMercato.webResearchAdapter` in each package's `package.json` and emitted as a static registry by `yarn generate`. Shipped: `-serp` (crawler, no deps), `-model` (LLM-native, reuses the existing LLM key), `-firecrawl`, `-tavily`, `-exa`, `-searxng` (client only — SearXNG is AGPL, we never bundle the server), and `-browser` (the browser renderer `web_fetch` escalates to for JavaScript shells) — each a `packages/web-research-*` workspace package. Adding one: `.ai/skills/om-create-web-research-adapter/SKILL.md`.
- **Several adapters race under one deadline.** `settleMode` is `race` / `quorum` (default) / `exhaustive`; results are deduped and fused by reciprocal rank. `policy.lastResort` (default `model-native`) runs when everything else came up short, *even if disabled* — that is what makes "always returns something" true. A confidence threshold never empties the set; it relaxes and flags `degraded`.
- **Only `model-native` is enabled by default.** SERP scraping is opt-in per deployment (`OM_WEB_SEARCH_ADAPTERS`) or per tenant.
- **`web_fetch` is adapter-independent** — it uses the engine's hardened HTTP client directly, so it works with no search adapter configured. `render: 'auto'` escalates to a browser adapter when the plain read classifies as a JavaScript shell.
- **Gates:** default-off `agent_orchestrator.web_search` (search) and `agent_orchestrator.web_fetch` (arbitrary URL retrieval, requires both) ACL features, re-checked per MCP call; always-on SSRF at the socket boundary with DNS pinning per redirect hop; domain allow/deny; separate per-run search and fetch budgets plus a per-tenant window. Both tools are `isMutation: false`.
- **Workspace data first, web later:** `lib/runtime/toolDataFlow.ts` treats every tool as reading private data unless it is listed. `runWebAccess.ts` holds one state for the whole run tree, and `lib/webSearch/runEgress.ts` decides. After private data, attachments or a non-native sub-agent, `web_search` is refused and `web_fetch` reaches only links from earlier searches or allow-listed hosts (`private_data_web_access`). Opt-in: guardrail `searchAfterPrivateData` or `OM_WEB_SEARCH_AFTER_PRIVATE_DATA`.
- **Run correlation:** the per-run budget resolves its run id from AsyncLocalStorage `getCurrentRunId()` inside the in-process native runtime.
- **Live status:** every adapter transition emits `agent_orchestrator.web_search.progress` (`clientBroadcast`, summary-only — the SSE frame cap is 4 KB). Rendered by `components/WebSearchActivity.tsx`.
- **Ops env:** `OM_WEB_SEARCH_ADAPTERS` (ordered, comma-separated; default `model-native`), plus optional `OM_WEB_SEARCH_{SETTLE_MODE,CONCURRENCY,MIN_RESULTS,SOFT_DEADLINE_MS,HARD_DEADLINE_MS,CACHE_TTL_MS,LAST_RESORT,ALLOW_DOMAINS,DENY_DOMAINS,RATE_PER_RUN,RATE_PER_TENANT_PER_MINUTE}` and `OM_WEB_FETCH_{RATE_PER_RUN,MAX_BYTES}`. Per-tenant overrides live in `ModuleConfigService` under `agent_orchestrator` / `web_search`, edited at **Agents → Web search**.
