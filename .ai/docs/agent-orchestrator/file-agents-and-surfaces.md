# Agent Orchestrator — File Agents, DI, API, Cockpit & Module Layout

Reference extracted from `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`.
Spec: `.ai/specs/2026-06-22-opencode-file-defined-agents.md`.

## File Agents — the `agents/<id>/` convention

Author file agents under `packages/<pkg>/src/modules/<module>/agents/<agent_id>/` (or an app module). To scaffold end-to-end use the **`om-create-opencode-agent`** skill (`.ai/skills/om-create-opencode-agent/SKILL.md`, symlinked from this module).

```text
agents/<agent_id>/
├── AGENT.md            # frontmatter (id,label,description,provider?,model?,tools?,skills?,subAgents?,requiredFeatures?,maxSteps?) + body = instructions
├── OUTCOME.md          # frontmatter `kind: research|proposal|artifact` + FIRST fenced ```json block = JSON-Schema; trailing prose = guidance
├── SAMPLE.json         # optional example input — Playground "Insert sample" button
├── FACTS.json          # optional Caseload fact declarations (see below)
├── GOVERNANCE.json     # optional principal / integrity / untrustedInputs / modelSettings (same keys as defineAgent)
├── rubrics/<key>.json  # optional llm_judge rubrics named by { rubricRef: "<key>" } (same shape as defineAgent evalRubrics)
├── skills/<sid>/       # SKILL.md (+ optional TEMPLATE.md, examples/*.md, scripts/*.ts run via run_skill_script)
├── sub-agents/<subid>/ # AGENT.md + OUTCOME.md; research-kind only, no further subAgents (depth cap 1)
└── tools/*.ts          # `// @ref <defineAiTool id>` (preferred, ACL-gated) OR a sandboxed `run(args)` local tool
```

- **OUTCOME.md:** frontmatter carries ONLY `kind`; the result JSON-Schema is the FIRST fenced ` ```json ` block. `research` ⇒ schema describes `data`; `proposal` ⇒ schema describes the `proposal` envelope; `artifact` uses the fixed file-plane envelope (no JSON block). Compiles to the same `z.object({ kind, data|proposal })` the in-process path uses.
- **GOVERNANCE.json** (optional, primaries and sub-agents): `{ principal?, integrity?, untrustedInputs?, modelSettings? }`, parsed by the same validators as `defineAgent`. Invalid → the agent is NOT registered. OpenCode cannot enforce `untrustedInputs`, `modelSettings`, a principal in `intersect` mode (declared or via `OM_AGENT_TOOL_ACL_MODE`), or `enforce: 'prepare_step'`, so an agent declaring them that would run there (artifact kind, `OM_AGENT_FILE_AGENT_RUNTIME=opencode`, or a native fallback) is NOT registered. Its content is part of the agent version hash. Call-time `callSettings` sent to an OpenCode agent are refused (`agent_call_settings_unsupported`; run-object → 422 `dispatch_option_unsupported`).
- **rubrics/<key>.json** (optional, primaries and sub-agents): one judge rubric per file, file name = key. The generator checks shape and key; the loader validates with `parseAgentEvalRubrics` and registers via `registerAgentRubrics`. Invalid → the agent is NOT registered. Not in context and not in the version hash (eval manifests freeze the resolved rubric).
- **Skills** inject instructions + union read-only tools into the agent's allowlist (deduped); read-only by construction.
- **FACTS.json** (optional): declares the labelled facts the Caseload decision panel shows for this agent's proposals — `{ "facts": [{ "label", "source": "input"|"payload"|"output", "path", "format"?: "text"|"number"|"boolean"|"percent" }] }` where `path` is a dot-path (array indexes allowed) into the run input / proposal payload / run output. Agents without it get a generic derivation (input primitives + summarized upstream findings). In-process agents pass the same shape as `facts` to `defineAgent`. Rendering lives in `components/ProposalFacts.tsx`; resolution helpers in `components/proposalFactsData.ts`.
- **Token usage** (file agents only): `yarn generate` bakes a per-element token estimate (AGENT.md, OUTCOME.md, each skill + its subfiles, each tool, each sub-agent) into `generated/file-agents.generated.ts` (`FileAgentDescriptor.tokenUsage`), counted with the shared `o200k_base` tokenizer (`@open-mercato/shared/lib/ai/token-count` — an estimate, not an exact model count). It surfaces on the Agent detail page ("Token usage" card, file agents only — key on `definitionSource`, never `runtime`) and via the CLI: `yarn mercato agent_orchestrator token-usage --dir <agents/<id>> [--json]` (live from raw files) or `--agent <id>` (baked). The raw-file walker `computeAgentTokenUsageFromDir` (`lib/tokens/computeAgentTokenUsage.ts`) is MIRRORED by the generator (`packages/cli/.../extensions/agent-files.ts`); a parity test (`__tests__/agent-token-usage.test.ts`) guards the two against drift.

## DI Services

| Token | When to use |
|---|---|
| `agentRuntime` | Run an agent (dispatches in-process vs opencode) |
| `dispositionService` | Gate a proposal (auto-approve vs `user_task`) |
| `guardrailService` | Pre/post-call schema + injection (+ grounding) checks |
| `agentRunSessionStore` | Cross-process run↔session outcome handoff |
| `agentContextResolver` | Assemble per-run TDCR context bundle |
| `agentDocumentIngestService` / `agentDocumentOcrProvider` | Document OCR → field extraction |
| `agentWorkflowBridge` | Bridge the `workflows` `INVOKE_AGENT` activity (runs + dispositions proposals; `listAgentOutcomeContracts()` also projects every agent's OUTCOME schema so the workflows context ledger can type `outputMapping` targets — core reads it duck-typed, never imported) |
| `agentPrincipalService` / `agentTokenService` / `agentDelegationGrantService` / `agentAuthMdService` | Identity overlay (principals, OAuth tokens, delegation grants, ID-JAG) |

## API Routes (`/api/agent_orchestrator/`)

Generated from `api/**/route.ts` metadata. Features are shown without the `agent_orchestrator.` prefix; a feature named by a constant (`*_WRITE_FEATURES`, `EVAL_SET_*_FEATURES`) is listed by that constant because its value is owned by the command/lib file it comes from (`commands/{autoApproval,otelExport,traceCapture}.ts`, `lib/eval/evalSetAccess.ts`).

**Agents & runs**

| Route | Method | Feature | When to use |
|---|---|---|---|
| `/agents`, `/agents/:id` | GET | `agents.view` | List registry / agent detail (incl. resolved skills; `tokenUsage` for file agents) |
| `/agents/:id/files` | GET | `agents.view` | Raw definition files of a file-defined agent |
| `/agents/:id/settings` | PUT | `agents.manage` | Per-organization `icon` / `tags` (`agent_settings`); optimistic-locked |
| `/agents/:id/run` | POST | `agents.run` | **Playground / evals / diagnostics ONLY.** An engineering primitive: one agent, synchronously, with no retry, waits, signals, cancellation, or durable lifecycle. Never a business-execution API — a caller coupled to an agent id cannot be refactored around |
| `/agents/:id/metrics` | GET | `trace.view` | KPI tiles of one agent |
| `/agents/:id/principal/sync` | POST | `identity.manage` | Sync ONE agent's declared principal in the selected organization (never disables other agents' principals) |
| `/agent-api/agents/:id/run` | POST | agent-token Bearer (`requireAuth: false`) | External agent principal runs one agent; 404 unless `OM_AGENT_API_ENABLED`; rate-limited before token verification |
| `/runs`, `/runs/:id` | GET | `trace.view` | Run list/detail (filters: agent, source, status, window, eval-fail, low-confidence, needs-review, entry point, correlation id, invoker, integrity outcome) |
| `/runs/:id/actions` | GET | `trace.view` + `audit_logs.view_tenant` | Action-log entries correlated with the run |
| `/runs/:id/artifact` | GET | `trace.view` | Fetch a full offloaded trace artifact |
| `/runs/:id/artifacts` | GET | `trace.view` | List the run's captured file artifacts |
| `/artifacts/file/:id` | GET | `trace.view` | Stream one captured artifact's decrypted bytes |
| `/runs/:id/compare` | GET | `trace.view` | Diff two runs and one model call side by side |
| `/runs/:id/review` | POST | `guardrail.manage` | Append-only review acknowledgement (`agent_run_reviews`) |
| `/runs/:id/flag` | POST | `trace.correct` | Flag or unflag a run for triage |
| `/runs/:id/rerun` | POST | `agents.run` | Execute the run again with its original input |
| `/runs/:id/eval-case` | POST | `eval.manage` | Draft a golden-run eval case from the run |
| `/tokens/estimate` | POST | `agents.view` | Count `o200k_base` tokens of arbitrary text |

**Proposals, corrections, processes**

| Route | Method | Feature | When to use |
|---|---|---|---|
| `/proposals` | GET | `proposals.view` | Caseload list (`source = runtime` only) |
| `/proposals/:id/dispose` | POST | `proposals.dispose` | Human verdict (approve/edit/reject + reason); optimistic-locked on `updated_at` |
| `/corrections` | POST | `trace.correct` | Record a human correction (flywheel). There is no GET |
| `/processes` | CRUD | `processes.view` / `processes.manage` | Author process definitions; optimistic-locked on `updated_at` |
| `/processes/:id` | GET | `processes.view` | One process definition with its declared triggers |
| `/processes/:id/executions` | POST | `processes.run` | **The external contract.** Start one business execution — 403 without a declared `manual` trigger; always async, `202 { executionId }` |
| `/processes/:id/kpis` | GET | `processes.view` | Goal, KPIs, value vs cost and insights of a process |
| `/executions`, `/executions/:id` | GET | `processes.view` | The ONE business-execution surface: derived status, milestones reached, proposals, outcome |
| `/features` | GET | `processes.manage` | Declared ACL feature ids/titles for the definition permissions picker |
| `/audit/by-instigator/:humanUserId` | GET | `identity.read` | Actions a human caused directly and via agents |

**Evals**

| Route | Method | Feature | When to use |
|---|---|---|---|
| `/eval-cases` | GET/POST/PUT | `eval.manage` | Manage eval cases |
| `/eval-cases/:id` | GET | `eval.manage` | One eval case |
| `/eval-cases/:id/approve`, `/eval-cases/:id/archive` | POST | `eval.manage` | Approve / archive an eval case |
| `/eval-cases/export` | GET | `eval.export` | Export approved eval cases in the versioned eval-case format |
| `/eval-assertions` | GET/POST/PUT/DELETE | `eval.manage` | Manage assertions (config validated against the scorer at write time) |
| `/eval-assertions/preview` | POST | `eval.manage` | Dry-run a scorer or judge rubric against a historical run |
| `/eval-scorers` | GET | `eval.manage` | Scorer registry descriptors for the assertion form |
| `/eval-sets/import`, `/eval-sets/:version/export` | POST / GET | `EVAL_SET_IMPORT_FEATURES` / `EVAL_SET_EXPORT_FEATURES` | Import an eval-set file (undoable `evalSets.import`, idempotent by key); export `current` or `sha256:` as JSON/YAML |
| `/eval-runs` | GET / POST | `eval.manage` / `eval.run` | List suite runs / start one |
| `/eval-runs/:id` | GET | `eval.manage` | Suite run detail |
| `/eval-runs/:id/cancel` | POST | `eval.run` | Cancel a suite run |
| `/eval-runs/:id/case-runs/:caseRunId/results` | GET | `eval.manage` | Per-assertion verdicts of one case run |
| `/eval-runs/:id/report` | GET | `eval.export` | Suite run report as JSON, Markdown or JUnit |
| `/eval-runs/compare`, `/eval-runs/trend` | GET | `eval.manage` | Compare two suite runs; pass-score trend across agent versions |

**Observability, cost & pricing**

| Route | Method | Feature | When to use |
|---|---|---|---|
| `/metrics/overview` | GET | `proposals.view` | Cockpit overview KPIs |
| `/metrics/agents` | GET | `agents.view` | Batch per-agent window metrics |
| `/cost-stats` | GET | `agents.view` | Exact AI cost per agent, process, model or day |
| `/pricing/models`, `/pricing/history` | GET | `agents.view` | Effective model prices for the tenant; every price version of a model |
| `/pricing/discrepancies` | GET | `agents.view` | Price discrepancies between the catalogs |
| `/pricing/discrepancies/:id` | PATCH | `pricing.manage` | The organization's accept/dismiss review |
| `/pricing/overrides`, `/pricing/watched` | POST/DELETE | `pricing.manage` | Tenant price override versions; watched models |
| `/pricing/sync` | POST | `pricing.manage` | Queue a catalog sync |
| `/context-bundles` | GET | `context.read` | Inspect TDCR bundles |
| `/guardrail-checks` | GET | `guardrail.read` | Inspect guardrail audit |
| `/trace/ingest` | POST | HMAC (no user auth) | Runtime-adapter trace webhook; idempotent on (runtime, externalRunId) |

**Settings & web search**

| Route | Method | Feature | When to use |
|---|---|---|---|
| `/auto-approval/settings` | GET / PUT | `agents.view` / `AUTO_APPROVAL_WRITE_FEATURES` | Tenant auto-approval policy |
| `/trace-capture/settings` | GET / PUT | `trace.view` / `TRACE_CAPTURE_WRITE_FEATURES` | Tenant trace capture policy |
| `/otel-export/settings` | GET / PUT | `trace.view` / `OTEL_EXPORT_WRITE_FEATURES` | Tenant OTel export settings |
| `/otel-export/test` | POST | `OTEL_EXPORT_WRITE_FEATURES` | Send a test span (rate-limited, `AGENT_ORCH_OTEL_EXPORT_TEST`) |
| `/web-search/settings` | GET / PUT | `agents.view` / `agents.manage` | Resolved web-search policy + adapter catalogue / save the tenant policy |
| `/web-search/health` | GET | `proposals.view` | Health of every installed web-search adapter |
| `/web-search/preview` | POST | `agents.manage` | Run one search and compare adapter results |

**Identity**

| Route | Method | Feature | When to use |
|---|---|---|---|
| `/identity/well-known`, `/identity/token`, `/identity/agent/auth` | GET/POST | public / no-user-auth | OAuth discovery, client-credentials, ID-JAG |
| `/identity/grants/:id/revoke` | POST | `identity.tokens` | Revoke a delegation grant |

Every route file MUST export `openApi`. Custom write routes MUST wire the mutation-guard contract.

### Public-endpoint rate limits

The three `/identity/*` routes, `/trace/ingest` and `/agent-api/agents/:id/run` take no staff session, and most of them spend real CPU per request (bcrypt per candidate client secret, ID-JAG signature verification, trace HMAC + a write). Each therefore enforces a per-client-IP ceiling through `enforcePublicEndpointRateLimit` (`lib/guardrails/publicEndpointRateLimit.ts`), called **before** any credential verification — checking it afterwards leaves the CPU-amplification vector open. An unregistered `rateLimiterService` fails **open** (deployments without a limiter keep working); a registered-but-unusable one fails **closed** with 503, as does a limiter that cannot produce a real decision.

| Route | env prefix | points | duration | blockDuration |
|---|---|---|---|---|
| `/identity/token` | `AGENT_ORCH_IDENTITY_TOKEN` | 10 | 60 | 300 |
| `/identity/agent/auth` | `AGENT_ORCH_IDENTITY_AGENT_AUTH` | 10 | 60 | 300 |
| `/identity/well-known` | `AGENT_ORCH_IDENTITY_WELL_KNOWN` | 60 | 60 | — |
| `/trace/ingest` | `AGENT_ORCH_TRACE_INGEST` | 120 | 60 | — |
| `/agent-api/agents/:id/run` | `AGENT_ORCH_AGENT_API_RUN` | 30 | 60 | 60 |

Override per deployment with `RATE_LIMIT_{PREFIX}_{POINTS,DURATION,BLOCK_DURATION}`.

## ACL Features (`acl.ts`) & Events (`events.ts`)

- Read `acl.ts` for the current feature set (all ids prefixed `agent_orchestrator.`).
- `processes.view` is ONE feature covering both the projection list and the definitions list — the retired `tasks.view` merged into it rather than adding a fourth id, so definition authors now transitively inherit its `dependsOn: proposals.view`. That privilege change is deliberate and recorded in the spec.
- Read `events.ts` for the current event set (all ids prefixed `agent_orchestrator.`). There are deliberately no `task_event_trigger.*` events: a trigger edit IS a definition update. Several set `clientBroadcast: true` for the cockpit. Declare new events here with `as const`.

## Backend Cockpit (`backend/`)

`overview` (KPI tiles + needs-attention queue), `agents` + `agents/:id` (registry with runtime tags), `playground`, `caseload` + `caseload/:proposalId` (operator dispose flow), `processes` + `processes/:id` (running executions — the read model), `processes/definitions` + `processes/definitions/:id` (definition authoring; detail nav-hidden), `traces` + `traces/:id` (span/tool-call tree), `costs` (cost stats), `eval-cases/:id`, `eval-runs/:id` + `eval-runs/compare` (nav-hidden), `audit` + `audit/by-instigator/:humanUserId` (by-instigator nav-hidden). Settings pages (`backend/settings/`, Settings nav group): `auto-approval`, `model-pricing`, `otel-export`, `trace-capture`, `web-search`. Components: `ProposalCard`, `ProposalFacts` (Caseload facts grid + reasoning, FACTS.json-driven with generic fallback), `SkillDrawer`, the trace view in `components/trace/` (`TraceExplorer`, `TraceContent`, …).

### Operator tags + registry filters

Agents are code/file-defined and global, so a tenant's own taxonomy lives in `agent_settings.tags` (jsonb, alongside the `icon` override), keyed by agent id and NOT an FK, so tags outlive an agent missing from the live registry. Normalize on BOTH sides with `normalizeAgentTags` (`data/agentTags.ts`, server-safe like `agentIcons.ts`) or a differently-cased tag silently fails to match. Read via `getAgentPresentationMaps` (one query for icons + tags), written through the existing `PUT /agents/:id/settings`: `icon` and `tags` are both optional there and an omitted field is left unchanged, so the tag editor and the icon picker share one optimistic-locked row. Registry filtering is in-memory in `backend/agents/agentListFilters.ts` (the list endpoint returns the whole registry, unpaged); values OR inside a facet, facets AND together, tags included in free-text search.

### Preview UI flag

`isAgentPreviewUiEnabled()` (`lib/featureFlags.ts`, `NEXT_PUBLIC_OM_AGENT_ORCHESTRATOR_PREVIEW_UI`, **default off**) hides the cockpit surfaces built ahead of their backend: New agent / Export / Duplicate / Disable, agent Pause + the Configure drawer, process Pause / Reassign / Take over, the overview interventions card and its two `Needs backend` tiles, the caseload `Closed today` tile, and the trace model comparison. Anything that renders illustrative figures or is toast-only belongs behind it, never on the default path; `__tests__/preview-ui-flag.test.ts` asserts each gated file still reads the flag.

## Runtime Split — Key Files

- **Registry + `runtime` field:** `lib/sdk/defineAgent.ts` (`registerFileAgent`, `ensureAgentsLoaded`, load-time propose-only mutation gate).
- **Parsers + loader:** `lib/sdk/agentMarkdown.ts`, `lib/sdk/outcomeSchema.ts`, `lib/sdk/skillMarkdown.ts`, `lib/sdk/defineFileAgent.ts` (`loadFileAgentDir`).
- **Generator:** `packages/cli/src/lib/generators/extensions/agent-files.ts` (scans `agents/<id>/`, fails on malformed dirs, emits the manifest + `docker/opencode/{agents,skills}/`). The CLI cannot import `@open-mercato/core`, so it reimplements the tiny parsers — keep them in sync.
- **Runner + dispatch:** `lib/runtime/agentRuntime.ts`, `lib/runtime/openCodeAgentRunner.ts` (per-run session token, `agent: <name>`, poll/SSE-idle, one corrective nudge then fail-closed), `lib/runtime/agentRunSessionStore.ts`, `lib/runtime/persistence.ts`, `lib/runtime/executeProposal.ts` (effector), `lib/runtime/invokeAgentForWorkflow.ts` (workflow bridge), `lib/runtime/runContext.ts` (AsyncLocalStorage parent-run trace).
- **Sandbox:** `lib/runtime/sandboxedScript.ts` reuses the ai-assistant `isolated-vm` sandbox (no fs/net/require/process, 30s cap).
- **Overlays:** `lib/disposition/` (incl. the auto-approval POLICY), `lib/identity/`, `lib/guardrails/`, `lib/context/`, `lib/trace/`, `lib/eval/`, `lib/metrics/`.
- **Business process:** `lib/processes/materializeAgentWorkflow.ts` (the generated single-agent workflow), `lib/processes/processProjection.ts` (the execution read model), `lib/tasks/{triggers,milestones,outcome,outcomeLink,schedule}.ts` (client-safe readers), `commands/processes.ts` (the one start command), `workers/process-execution-starter.ts` (starts the one durable execution).

## Module Structure

```text
agent_orchestrator/
├── ai-agents.ts ai-tools.ts ai-skills.ts   # in-process agents + MCP tools + skill registry
├── di.ts acl.ts events.ts setup.ts encryption.ts index.ts
├── cli.ts integration.ts notifications.ts privacy.ts runtime.ts
├── data/{entities.ts,validators.ts,…}
├── lib/{sdk,runtime,disposition,processes,tasks,identity,guardrails,context,trace,eval,metrics,costs,pricing,tokens,settings,webSearch,workInbox,notifications,access,demo}/
├── api/{agents,agent-api,runs,artifacts,proposals,corrections,processes,executions,features,audit,
│        eval-cases,eval-assertions,eval-scorers,eval-sets,eval-runs,context-bundles,guardrail-checks,
│        metrics,cost-stats,pricing,tokens,trace,trace-capture,otel-export,auto-approval,web-search,identity}/
├── backend/{overview,agents,playground,caseload,processes,traces,costs,eval-cases,eval-runs,audit,settings}/
├── components/  commands/  subscribers/  workers/  migrations/  i18n/  widgets/
├── skills/  examples/  generated/file-agents.generated.ts   # file agents live in app modules' agents/<id>/
└── __tests__/  __integration__/
```

## Known Follow-Ups

- OpenCode-native `task` sub-agent delegation runs sub-agents inside OpenCode (not our runner), so per-sub-agent `AgentRun` rows exist only for the in-process `delegate_agent` path today (`agent_runs.parent_run_id` is wired for that path). Native nested-run recording is a follow-up.
- The pinned `OPENCODE_VERSION` and installer version-pin env var are ASSUMPTION-to-verify against the running image (phase-0 findings §6); confirm in an end-to-end smoke test.
- Native-skill bundling of `TEMPLATE.md`/`examples`/`scripts` is unconfirmed; the `load_skill` / `run_skill_script` MCP path is the authoritative carrier regardless.
