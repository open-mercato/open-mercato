# Per-Tool MCP Mutation Modes & Policies UI

Extends: .ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md
Extends: .ai/specs/2026-12-11-ai-tools-external-runtime-channel.md

> **Status:** Draft · **Date:** 2026-12-23 · **Primary package:** `@open-mercato/ai-assistant` (`ai_assistant`) · **Optional enterprise consumers (additive):** `@open-mercato/enterprise` (`agent_orchestrator`), `@open-mercato/enterprise-elevenlabs` (`elevenlabs`)

---

## 📝 TLDR

Today a single process-wide environment variable (`OM_MCP_MUTATION_MODE` = `deny | approval | direct`) governs every write tool across all MCP servers and the `external-runtime` channel, forcing operators to either block all unattended writes or unlock every destructive tool (including Code Mode `execute`) globally. This specification proposes **per-tool mutation-mode overrides** persisted per tenant/organization in PostgreSQL, while keeping `OM_MCP_MUTATION_MODE` as a read-only deployment default (with an implicit hard `'deny'` ceiling when `OM_MCP_MUTATION_MODE=deny` is set without an explicit ceiling so existing write-prohibited deployments upgrade fail-closed) and adding an optional explicit ceiling (`OM_MCP_MAX_MUTATION_MODE` / CLI `--max-mutation-mode`, plus unconditional CLI `--mutation-mode deny`). Operators manage per-tool modes on a new **MCP Tools** settings page (`/backend/config/ai-assistant/mcp-tools`) gated by a dedicated permission (`ai_assistant.mcp_policies.manage`), and the same per-tool mode governs both MCP servers and `external-runtime` callers (such as ElevenLabs voice agents via `agent_orchestrator`), with a live PostgreSQL policy recheck (`bypassCache: true`) before executing any mutation on any transport.

---

## 📝 Overview

This specification extends `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md` and `.ai/specs/2026-12-11-ai-tools-external-runtime-channel.md` by replacing the single process-wide mutation-mode toggle with tenant/organization-scoped per-tool write policies managed in PostgreSQL. Core policy storage, resolution, RBAC (`ai_assistant.mcp_policies.manage`), audited undo/redo command handling, HTTP APIs, and the dedicated `/backend/config/ai-assistant/mcp-tools` settings UI live in `@open-mercato/ai-assistant` (OSS), while `@open-mercato/enterprise` (`agent_orchestrator`) and `@open-mercato/enterprise-elevenlabs` (`elevenlabs`) consume the exported per-tool resolver additively.

---

## 📝 Problem Statement

Verified against the current codebase on `2026-12-23`:

1. **All-or-nothing blast radius across ~20 heterogeneous write tools.** `resolveMcpExposureConfig` (`packages/ai-assistant/src/modules/ai_assistant/lib/mcp-exposure.ts`) resolves one scalar `mutationMode` for every `isMutation: true` tool. Low-risk/non-destructive tools (`staff.start_timer`, `privacy.record_request`, `waitlist_example.book_offered_slot`) cannot be set to `direct` without simultaneously granting unapproved `direct` execution to destructive or conditionally destructive tools (`customers.manage_deal_comment` with predicate `isDestructive` on `operation === 'delete'`, `catalog.bulk_update_products`, `workflows.update_definition`) and arbitrary JavaScript REST access via Code Mode `execute`.
2. **Cross-channel conflict between MCP and external runtimes (`agent_orchestrator` / ElevenLabs).** `externalToolGateway.ts` (`packages/enterprise/src/modules/agent_orchestrator/lib/runtime/externalToolGateway.ts:686-701`) reads `resolveMcpExposureConfig(env)` and refuses all writes unless `OM_MCP_MUTATION_MODE=direct` is set globally (`resolveExternalRuntimeWriteGate` in `tool-executor.ts:207-224`). Consequently, allowing a voice agent to call a single opt-in booking tool currently requires disabling approval globally for every MCP write tool in the deployment.
3. **Env drift between MCP sidecar and app process.** `pending-action-recheck.ts:719` checks `resolveMcpExposureConfig(process.env, {})` in the Next.js app process, which can drift from a standalone `mcp:serve-http` or `mcp:serve` process started with CLI flags.
4. **Buried, read-only UI with flat noise.** `McpExposureSection` (`packages/ai-assistant/src/modules/ai_assistant/components/McpExposureSection.tsx`) sits collapsed (`defaultCollapsed`) at the bottom of the 900-line `/backend/config/ai-assistant/settings` page, displays one global `Mutation mode` line, and renders a flat, unsearchable list of 100+ tools where read-only tools drown out the ~20 write tools.
5. **No separation between AI model/prompt configuration and unattended-write authority.** Today `ai_assistant.settings.manage` gates model/prompt settings, leaving no way to let an AI admin tune prompts/models while restricting who may enable `direct` writes over MCP.

---

## 📝 Prior spec drift

| Prior spec | What prior spec states | What current code does | Code reference |
|---|---|---|---|
| `2026-10-21-mcp-tool-exposure-parity-and-audit.md` (§1, Q1, §3) | Unset `OM_MCP_MUTATION_MODE` defaults to `direct` (updated in Changelog 2026-12-10 to `approval` in `NODE_ENV=production` only). | `DEFAULT_MCP_EXPOSURE_CONFIG.mutationMode` is unconditionally `'approval'` across all environments; `explicitDirectMode` is `true` only when `direct` is explicitly configured via CLI or env. | `packages/ai-assistant/src/modules/ai_assistant/lib/mcp-exposure.ts:39-44, 142-151` |
| `2026-10-21-mcp-tool-exposure-parity-and-audit.md` (§Future Work) | Lists `ai_mcp_tool_policies` table + settings UI as deferred Future Work. | Not implemented; no policy table or per-tool override resolver exists. | `packages/ai-assistant/src/modules/ai_assistant/data/entities.ts` |
| `2026-12-11-ai-tools-external-runtime-channel.md` (§Executor Step 7) | External-runtime writes require global `OM_MCP_MUTATION_MODE=direct` (`explicitDirectMode: true`). | Confirmed in `resolveExternalRuntimeWriteGate` and `areExternalWritesEnabled` (`elevenlabs/lib/tool-candidates.ts:35-38`). | `packages/ai-assistant/src/modules/ai_assistant/lib/tool-executor.ts:219-223`, `packages/enterprise-elevenlabs/src/modules/elevenlabs/lib/tool-candidates.ts:35-38` |

---

## 📝 Proposed Solution

### Locked Product & UX Decisions (Confirmed 2026-12-23)

1. **ENV vs UI/DB model:** `OM_MCP_MUTATION_MODE` remains the **read-only deployment default** (fallback `approval`). The UI and DB store **only per-tool overrides** (`deny | approval | direct`) per `(tenant_id, organization_id)`. An optional server ceiling — `OM_MCP_MAX_MUTATION_MODE` env var or `--max-mutation-mode` CLI flag, an unconditional CLI `--mutation-mode deny` hard lock on dedicated read-only sidecars, and an **implicit `'deny'` ceiling when `OM_MCP_MUTATION_MODE=deny` is set without an explicit ceiling** — caps effective modes fail-closed so DB overrides can never exceed the server's ceiling or activate writes on an upgraded `OM_MCP_MUTATION_MODE=deny` deployment unless the operator explicitly opts in (by setting `OM_MCP_MAX_MUTATION_MODE=approval|direct` or changing `OM_MCP_MUTATION_MODE`).
2. **Dedicated permission:** Add `ai_assistant.mcp_policies.manage` (depending on `ai_assistant.view`), separate from `ai_assistant.settings.manage`. Users with `ai_assistant.view` (including `ai_assistant.settings.manage` holders without `mcp_policies.manage`) see the screen in **read-only** mode and cannot switch tools to `direct` or persist changes.
3. **Dedicated Settings page:** New page `/backend/config/ai-assistant/mcp-tools` (*MCP Tools* / *Narzędzia MCP*) under Settings (`pageContext: 'settings'`, `pageGroupKey: 'settings.sections.moduleConfigs'`). `/backend/config/ai-assistant/settings` keeps `Connections` and `Developer Tools`, replacing the collapsed `McpExposureSection` + redundant `MCP Tools` accordion with a compact summary card linking to `/backend/config/ai-assistant/mcp-tools`.
4. **Toolbar `SegmentedControl` without duplicating tabs:** One toolbar row combining `SearchInput` + native DS `SegmentedControl` (`Write | Read-only | All` with live search match counts in each segment), paired with a top KPI posture strip, compact ENV baseline bar, module grouping with per-module bulk actions, compact `SegmentedControl` (`size="sm"`) per write tool (`Deny | Approval | Direct`) + `Default`/`Custom` tag + reset button (`↺`), confirmation dialog when enabling `Direct` on `isDestructive` or `explicitDirectOnly` tools, and a sticky save bar with diff preview.
5. **Unified per-tool enforcement across MCP and `external-runtime`:** One resolver `resolveToolMutationMode(tool, policy)` governs all MCP servers (`mcp:serve-http`, `mcp:serve`, `mcp:dev`), `pending-action-recheck`, `agent_orchestrator/lib/runtime/externalToolGateway.ts`, and `enterprise-elevenlabs` (`tool-candidates.ts` + `ToolSelector.tsx`). Setting a single `external.allowMutation: true` tool to `direct` activates writes for that tool on `external-runtime` without unlocking any other mutation tool.

### Market Reference & Alternatives Considered

- **Market reference:** GitHub's MCP server offers `--read-only` and `--toolsets` (deployment-level only); AWS Bedrock AgentCore Gateway and WorkOS/Cloudflare MCP gateways separate read/write tool policies per tool/grant with a server-side ceiling so an admin UI cannot escalate a read-only gateway. **Adopted:** per-tool write policy + server ceiling + risk-proportional confirmation for destructive tools. **Skipped:** per-API-key override matrices in v1 (API key RBAC already gates *which* tools a key can call; per-key mutation modes are deferred to Future Work to keep the policy model comprehensible).
- **Rejected alternative — Env always as hard ceiling (`OM_MCP_MUTATION_MODE` as ceiling for `approval` too):** Would force operators to set `OM_MCP_MUTATION_MODE=direct` globally just to enable `direct` on one safe tool, recreating the exact blast-radius problem we are solving. Separating the default (`OM_MCP_MUTATION_MODE`) from an explicit ceiling (`OM_MCP_MAX_MUTATION_MODE`) while keeping an implicit `'deny'` ceiling for legacy `OM_MCP_MUTATION_MODE=deny` deployments (unless an explicit ceiling opts out) gives safe-by-default ergonomics, strict-ceiling lockdown when needed, and fail-closed upgrade compatibility.
- **Rejected alternative — Disjoint 2-way `Write | Read-only` with no `All` view:** Rejected during UX review because operators auditing or searching a module want the ability to inspect all tools together.
- **Confirmed transport decision (2026-12-23) — Keep strict `tools/list == callable set` on HTTP MCP:** `mcp:serve-http` keeps `tools/list` strictly scoped to `listPrincipal`'s `(tenantId, organizationId)` policy rather than widening `tools/list` for shared delegation keys. Multi-tenant HTTP MCP callers that want per-tenant widening overrides (e.g. enabling `execute = direct` in Tenant B while a shared key belongs to Tenant A) identify their tenant/org at the transport layer via a tenant-scoped API key (e.g. `POST /api/ai_assistant/mcp-key`) or the `x-om-session-token` header.

---

## 📝 Delta

### Capability: mcp-tool-write-policies

#### ADDED Requirement: Per-tool MCP mutation mode overrides
The system SHALL store optional per-tool mutation mode overrides (`deny | approval | direct`) scoped to `(tenant_id, organization_id)` and resolve each mutation tool's effective mode independently from the deployment default (`OM_MCP_MUTATION_MODE`).

##### Scenario: Single tool set to direct while deployment default remains approval
- WHEN `OM_MCP_MUTATION_MODE` is `approval` (or unset) and tenant A stores override `staff.start_timer = direct`
- THEN `staff.start_timer` executes directly over MCP without creating an `AiPendingAction`, while `catalog.update_product` (no override) continues to queue a pending action for approval and tenant B remains unaffected.

##### Scenario: Newly installed module tool inherits deployment default
- WHEN a new module registers a mutation tool with no override row in `ai_mcp_tool_policies`
- THEN its effective mode resolves to the deployment default (`OM_MCP_MUTATION_MODE`, fallback `approval`) without manual configuration.

##### Scenario: Tool code-level approval refusal is preserved
- WHEN a tool declares `mcp.approvalMode = 'refuse'` (such as Code Mode `execute`)
- THEN `PUT /api/ai_assistant/mcp-policies` rejects setting that tool to `approval` with `400 approval_not_supported`, and when the deployment default is `approval` with no override, the tool resolves to `deny` (hidden from `tools/list` and refused at call time).

##### Scenario: Organization scope inherits tenant-wide override
- WHEN tenant A has a tenant-wide override (`organization_id = null`) setting `staff.start_timer = direct` and org 1 has no org-scoped override for that tool
- THEN org 1 resolves `staff.start_timer` to `direct` (`mutationModeSource: 'tenant_override'`), and an org-scoped override in org 1 (`deny`) takes precedence over the tenant-wide row without affecting org 2.

##### Scenario: Destructive confirmation gate and safe bulk action
- WHEN an administrator transitions an `isDestructive` (boolean `true` OR predicate function `typeof tool.isDestructive === 'function'`, matching `buildMcpToolAnnotations` conservative semantics) or `explicitDirectOnly` tool from non-`direct` to `direct`
- THEN `PUT /api/ai_assistant/mcp-policies` requires the tool name in `confirmDestructiveDirect` (failing with `400 destructive_confirmation_required` otherwise), whereas saving unrelated tools while an existing destructive `direct` override remains unchanged does not re-require confirmation; module bulk action `Safe → Direct` skips all statically destructive (`true` or predicate) tools.

#### ADDED Requirement: Optional server-side mutation ceiling and fail-closed `deny` upgrade lock
The system SHALL enforce explicit `OM_MCP_MAX_MUTATION_MODE` / CLI `--max-mutation-mode`, unconditional CLI `--mutation-mode deny`, and implicit env `OM_MCP_MUTATION_MODE=deny` (when no explicit ceiling is configured) as a fail-closed upper bound (`deny < approval < direct`) that tenant DB overrides cannot exceed.

##### Scenario: Existing `OM_MCP_MUTATION_MODE=deny` deployment upgrades safely without activating writes
- WHEN an existing deployment runs with `OM_MCP_MUTATION_MODE=deny` and neither `OM_MCP_MAX_MUTATION_MODE` nor CLI `--max-mutation-mode` / `--mutation-mode` is set, and a tenant has or attempts to save a per-tool override (`approval` or `direct`)
- THEN `resolveMcpExposureConfig` derives an implicit `'deny'` ceiling (`maxMutationMode: 'deny'`, `maxMutationModeSource: 'env_deny_implicit'`), `resolveToolMutationMode` clamps every mutation tool to `'deny'` (zero writes activated), `PUT /api/ai_assistant/mcp-policies` rejects overrides above `'deny'` with `400 exceeds_env_ceiling`, and the UI displays an alert explaining that `OM_MCP_MUTATION_MODE=deny` locks writes to `deny` until the operator explicitly sets `OM_MCP_MAX_MUTATION_MODE` or changes `OM_MCP_MUTATION_MODE`.

##### Scenario: Operator explicitly opts into deny-by-default with per-tool overrides
- WHEN an operator sets both `OM_MCP_MUTATION_MODE=deny` AND `OM_MCP_MAX_MUTATION_MODE=approval` (or `direct`)
- THEN unconfigured mutation tools default to `'deny'`, while tenant/org per-tool overrides up to `OM_MCP_MAX_MUTATION_MODE` take effect normally (still capped by that explicit ceiling; CLI `--mutation-mode deny` on a dedicated read-only sidecar still unconditionally locks that process to `'deny'`).

##### Scenario: Ceiling caps stored direct override without deleting it
- WHEN a tenant has `staff.start_timer = direct` stored in PostgreSQL and the MCP server runs with `OM_MCP_MAX_MUTATION_MODE=approval`
- THEN `resolveToolMutationMode` resolves `staff.start_timer` to `approval` (queuing writes instead of running directly), `GET /api/ai_assistant/mcp-policies` reports both the stored override (`direct`) and the capped effective mode (`approval`), and the UI disables selecting `direct` with a ceiling notice.

##### Scenario: Invalid mode or ceiling refuses server startup and fails closed
- WHEN `OM_MCP_MUTATION_MODE` (without a valid CLI `--mutation-mode` override), `--mutation-mode`, `OM_MCP_MAX_MUTATION_MODE`, or `--max-mutation-mode` contains an unrecognized non-blank value
- THEN MCP server startup (`assertValidMcpExposureConfig`) throws and refuses to start, and non-server readers (API/UI/recheck) fail closed with `envCeiling: 'deny'` and `envCeilingInvalid: true` (even if another ceiling flag/env is permissive) so the UI surfaces an explicit configuration-error alert rather than silently masquerading as a normal ceiling; a valid CLI `--mutation-mode` continues to override an invalid `OM_MCP_MUTATION_MODE` (preserving existing CLI precedence), while either invalid ceiling value always fails closed and blank/whitespace env strings parse as unset.

##### Scenario: Policy database unavailable during MCP call fails closed
- WHEN PostgreSQL is unreachable while loading tenant overrides during `tools/list` or `tools/call`
- THEN mutation tools fail closed to `deny` (hidden/refused) and a structured error + `reportError` telemetry event is emitted, while read-only tools continue to function.

#### ADDED Requirement: Dedicated permission and audited undoable policy writes
The system SHALL gate per-tool MCP mutation-policy edits behind `ai_assistant.mcp_policies.manage` (depending on `ai_assistant.view`), enforce optimistic locking via the platform header `x-om-ext-optimistic-lock-expected-updated-at` (`OPTIMISTIC_LOCK_HEADER_NAME` / `buildUpsertOptimisticLockHeader` + `enforceCommandOptimisticLockWithGuards`), and persist writes through a Command Bus command supporting audit logs and undo.

##### Scenario: AI settings admin without mcp_policies.manage gets read-only access
- WHEN a user holds `ai_assistant.settings.manage` and `ai_assistant.view` but NOT `ai_assistant.mcp_policies.manage`
- THEN `GET /api/ai_assistant/mcp-policies` returns `200` with `canManage: false`, the MCP Tools page renders read-only controls with a notice, and `PUT`/`DELETE /api/ai_assistant/mcp-policies` returns `403`.

##### Scenario: Concurrent policy edits return 409 optimistic_lock_conflict
- WHEN two authorized administrators load `/backend/config/ai-assistant/mcp-tools`, admin 1 saves an override, and admin 2 submits with the stale `x-om-ext-optimistic-lock-expected-updated-at` version (or `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION` against a newly created scope)
- THEN the server returns `409` (`OptimisticLockConflictBody` with `code: 'optimistic_lock_conflict'`) without overwriting admin 1's changes, and the UI surfaces a conflict prompt via `surfaceRecordConflict`.

##### Scenario: Policy save is audited and undoable
- WHEN an administrator saves per-tool overrides via `PUT /api/ai_assistant/mcp-policies`
- THEN an `action_logs` entry is recorded for command `ai_assistant.mcp_tool_policy.save` containing before/after snapshots, and executing Undo restores the exact previous override set and invalidates the policy cache.

##### Scenario: Undo and redo recheck permission, tenant-wide authority, and server ceiling
- WHEN a caller invokes `POST /api/audit_logs/audit-logs/actions/undo` or `/redo` on an `ai_assistant.mcp_tool_policy.save` entry without `ai_assistant.mcp_policies.manage` in the entry's `(tenantId, organizationId)` scope (or without unrestricted tenant-wide authority when the entry's `organizationId` is `null`), OR when the target override set to be restored/replayed exceeds the current `envCeiling`
- THEN `authorizeReplay` rejects unauthorized replay with `403` (even if the caller holds `audit_logs.undo_tenant` / `audit_logs.redo_tenant`), and ceiling-violating replay fails closed with `400 exceeds_env_ceiling` without modifying policy rows.

#### MODIFIED Requirement: MCP server exposure and tool execution mutation gate
The system SHALL evaluate MCP tool visibility (`tools/list`), call-time gating (`executeTool`), and pending-action confirmation re-checks (`checkRawToolExposure`) using the tool's resolved effective mutation mode for the authenticated `(tenantId, organizationId)` scope rather than a single process-wide scalar mode.

##### Scenario: Per-tool deny hides only that tool in tools/list and refuses calls
- WHEN tenant A sets `catalog.bulk_update_products = deny` while `OM_MCP_MUTATION_MODE=approval`
- THEN `tools/list` on `mcp:serve-http`, `mcp:serve`, and `mcp:dev` omits `catalog.bulk_update_products` for tenant A, keeps other mutation tools visible, and a direct `tools/call` for `catalog.bulk_update_products` fails with `NOT_FOUND` (audited as `denied`).

##### Scenario: Pending-action confirm honors live DB policy
- WHEN a pending action for `catalog.update_product` was queued under `approval` (either as a raw MCP tool call or by an `agentRef` agent on `mcp`/`tools-api`) and an admin subsequently sets `catalog.update_product = deny` before confirmation
- THEN `POST /api/ai_assistant/ai/actions/:id/confirm` re-reads the live DB policy (bypassing cache) and refuses confirmation with `403 tool_not_exposed`.

##### Scenario: Revoking direct mode blocks or queues immediately across runtime processes on any transport
- WHEN an administrator revokes a tool's override from `direct` to `approval` or `deny` via `PUT`/`DELETE /api/ai_assistant/mcp-policies` (or Undo) while another runtime process (`mcp:serve-http`, `mcp:serve`, `mcp:dev`, or `external-runtime` / `agent_orchestrator`) still holds a cached `direct` policy entry — including under local in-memory cache with no cross-process invalidation
- THEN the very next mutation execution (`tools/call` on any MCP transport or `externalToolGateway` on `external-runtime`) bypasses the policy cache (`bypassCache: true`), reads the committed PostgreSQL state before invoking the tool handler, and immediately refuses (`deny`) or queues for approval (`approval`) with zero stale `direct` executions.

##### Scenario: Agent-as-tool inner mutation tools respect per-tool deny
- WHEN an agent tool (`agentRef`) runs on `mcp` or `tools-api` in deployment `approval` mode (where `agent-channel-policy.ts` lifts the `read-only` channel downgrade per `2026-10-21` §3.1) and one of its `allowedTools` has an effective per-tool mode of `deny`
- THEN `resolveAiAgentTools` strips that inner mutation tool, while non-denied mutation tools (including tools overridden to `direct` for raw MCP/`external-runtime`) continue to queue via `prepareMutation` (never running unattended `direct` from an agent tool); under deployment `direct` or `deny` mode, `agent-channel-policy.ts` keeps its existing `read-only` downgrade unchanged.

##### Scenario: Exposure view endpoint reflects per-tool overrides additively
- WHEN a caller requests `GET /api/ai_assistant/tools?view=mcp`
- THEN the response preserves all existing fields (`mutationMode`, `allowlist`, `denylist`, `agentToolsEnabled`, `tools[]`), reflects per-tool overrides in each tool's `exposed` and `hiddenReason`, and includes additive `envCeiling`, `effectiveMutationMode`, `mutationModeSource`, `isDestructive`, and `externalWriteEligible`.

Frozen by: `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/mcp-exposure.test.ts` and `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/pending-action-recheck.test.ts`

#### MODIFIED Requirement: External runtime write gate and ElevenLabs tool availability
The system SHALL permit writes on the `external-runtime` channel for a tool with `external.expose === true`, `external.allowMutation === true`, and non-destructive input whenever that tool's live DB-verified effective mutation mode (`bypassCache: true`) is explicitly `direct` (either via a per-tool DB override or explicit `OM_MCP_MUTATION_MODE=direct`, subject to server ceiling), without requiring global `direct` mode.

##### Scenario: Voice booking tool runs directly while other MCP writes stay on approval
- WHEN `OM_MCP_MUTATION_MODE=approval` and tenant A sets `waitlist_example.book_offered_slot = direct`
- THEN `externalToolGateway` allows `waitlist_example.book_offered_slot` to execute on `external-runtime` (`explicitDirectMode: true` for that tool), `GET /api/elevenlabs/tool-candidates` reports `writeActive: true` for that tool and `writeActive: false` for other mutation tools, `GET /api/elevenlabs/status` reports tenant/org-scoped `writesEnabled: true` for tenant A (and `false` for tenant B), `ConfigurationPanel` reflects that scoped status, `planProvisioning` raises `write_tools_inactive` only for selected mutation tools whose per-tool `writeActive` is `false`, and `ToolSelector` renders per-tool write status with a link to `/backend/config/ai-assistant/mcp-tools`.

Frozen by: `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/tool-executor.external-runtime.test.ts` and `packages/enterprise-elevenlabs/src/modules/elevenlabs/__tests__/tool-route.test.ts`

#### MODIFIED Requirement: AI Assistant Settings MCP exposure UI
The system SHALL move the full MCP tool exposure & write-policy interface to `/backend/config/ai-assistant/mcp-tools` and display a compact read-only summary card with a link on `/backend/config/ai-assistant/settings`.

##### Scenario: Operator navigates from AI Settings to MCP Tools
- WHEN an operator opens `/backend/config/ai-assistant/settings`
- THEN `Connections` and `Developer Tools` remain intact, and the MCP exposure section shows counts (`Direct`, `Approval`, `Deny`, `Read-only`), the ENV default, and a button linking to `/backend/config/ai-assistant/mcp-tools`.

Frozen by: `packages/ai-assistant/src/modules/ai_assistant/components/__tests__/McpExposureSection.test.tsx`

---

## 📝 Architecture

### High-Level Flow

```mermaid
flowchart TD
  UI["NEW: /backend/config/ai-assistant/mcp-tools (Next.js)"]
  EL["UPDATED: ElevenLabs ToolSelector (enterprise-elevenlabs)"]
  API["NEW: GET/PUT/DELETE /api/ai_assistant/mcp-policies"]
  CMD["NEW: Command ai_assistant.mcp_tool_policy.save + action_logs"]
  DB[("NEW: ai_mcp_tool_policies (PostgreSQL)")]
  CACHE[("EXISTING: DI cache (30s TTL — discovery/listing only)")]
  RES["NEW: resolveToolMutationMode + loadTenantMcpPolicySet"]
  MCP["UPDATED: mcp:serve-http / mcp:serve / mcp:dev"]
  EXEC["UPDATED: executeTool + pending-action-recheck"]
  GW["UPDATED: externalToolGateway (agent_orchestrator)"]

  UI --> API
  EL -->|"GET /api/elevenlabs/tool-candidates"| RES
  API -->|"runRouteMutationGuards + commandBus"| CMD
  CMD --> DB
  CMD -->|"deleteByTags(tenant)"| CACHE
  MCP -->|"tools/list (cached) · mutation tools/call (bypassCache)"| RES
  EXEC -->|"bypassCache: true"| RES
  GW -->|"mutation calls (bypassCache: true)"| RES
  RES -->|"discovery reads"| CACHE
  RES -->|"mutation execution / writes / miss"| DB
```

**Takeaway:** A single resolver in `@open-mercato/ai-assistant` (`lib/mcp-tool-policies.ts` + `lib/mcp-exposure.ts`) becomes the authoritative source of per-tool mutation modes across the Next.js app, all three MCP server processes, pending-action re-checks, and the optional enterprise `externalToolGateway` / ElevenLabs surfaces. Discovery surfaces use DI cache for speed, while every mutation execution across every transport re-reads live PostgreSQL (`bypassCache: true`) before running.

### Resolution Precedence (`resolveToolMutationMode`)

For any tool `tool` and resolved `McpEffectivePolicyContext` (`envConfig`, `orgOverrides`, `tenantOverrides`):

1. **Non-mutation tool (`tool.isMutation !== true`):** `resolveToolMutationMode` returns `null` (no per-tool DB override applies).
   - **Exposure invariant (`resolveToolHiddenReason`):** Keep the `tool.mcp?.explicitDirectOnly` check for non-mutation tools against the ceiling-clamped deployment `mutationMode` / `explicitDirectMode` (returning `null` from `resolveToolMutationMode` must not skip `explicitDirectOnly`).
   - **Execution invariant (`executeTool` / `agent-tool.ts`):** When `resolveToolMutationMode` returns `null` (read-only and `agentRef` tools), callers MUST pass the ceiling-clamped deployment `mutationMode` (`min(envConfig.mutationMode, envConfig.maxMutationMode)` when a ceiling is set) into `executeTool` (`context.mutationMode`) — never `undefined` — so `agent-tool.ts` → `resolveAgentRunMutationPolicyOverride` (which defaults missing `mutationMode` to `'direct'`) preserves write queueing under deployment `approval` mode and downgrades to `read-only` if a ceiling clamps deployment mode to `deny`.
2. **Determine candidate mode & provenance:**
   - If `orgOverrides[tool.name]` exists → `candidate = orgOverrides[tool.name]`, `source = 'tool_override'`, `explicitDirect = (candidate === 'direct')`.
   - Else if `tenantOverrides[tool.name]` exists → `candidate = tenantOverrides[tool.name]`, `source = 'tenant_override'`, `explicitDirect = (candidate === 'direct')`.
   - Else → `candidate = envConfig.mutationMode` (from `--mutation-mode` / `OM_MCP_MUTATION_MODE`, fallback `'approval'`), `source = envConfig.mutationModeSource` (`'cli' | 'env' | 'default'`), `explicitDirect = envConfig.explicitDirectMode === true`.
3. **Apply server ceiling (`envConfig.maxMutationMode`):**
   - Restrictiveness rank: `deny = 0`, `approval = 1`, `direct = 2`. Blank/whitespace env values (`""`, `"  "`, as forwarded by Compose `${OM_MCP_MAX_MUTATION_MODE:-}`) parse as unset.
   - Ceiling resolution precedence (first matching rule wins):
     1. **Invalid config fail-closed:** For the mode pair (`--mutation-mode` / `OM_MCP_MUTATION_MODE`), preserve existing `findMcpExposureConfigError` precedence (a valid CLI `--mutation-mode` overrides an invalid `OM_MCP_MUTATION_MODE`; an invalid CLI `--mutation-mode`, or an invalid `OM_MCP_MUTATION_MODE` when no valid CLI `--mutation-mode` is provided, is an error). For the ceiling pair (`--max-mutation-mode` / `OM_MCP_MAX_MUTATION_MODE`), **either** unrecognized non-blank value is an error (fail-closed regardless of the other value). Whenever an error exists, MCP server startup (`assertValidMcpExposureConfig`) throws and refuses to start, and non-server readers resolve fail-closed to ceiling `'deny'` with `maxMutationModeInvalid: true`.
     2. **Unconditional CLI read-only sidecar lock:** If CLI `--mutation-mode deny` is passed → ceiling is `'deny'` (`maxMutationModeSource: 'cli'`), even when `OM_MCP_MAX_MUTATION_MODE` or `--max-mutation-mode` is set (so `--mutation-mode deny --max-mutation-mode direct` still locks a dedicated read-only sidecar to `'deny'`).
     3. **Explicit server ceiling:** Else if `--max-mutation-mode` and/or `OM_MCP_MAX_MUTATION_MODE` is set → ceiling is the **strictest** (`min` rank) of the configured explicit ceiling values (`maxMutationModeSource: 'cli'` when CLI is strictly tighter or equal, else `'env'`). Setting an explicit ceiling alongside `OM_MCP_MUTATION_MODE=deny` is the operator's explicit opt-in to deny-by-default with per-tool DB overrides permitted up to that ceiling.
     4. **Backward-compatible implicit env `deny` ceiling:** Else if `OM_MCP_MUTATION_MODE=deny` (and CLI did not override `--mutation-mode` to `approval` or `direct`) → implicit ceiling `'deny'` (`maxMutationModeSource: 'env_deny_implicit'`), preserving existing deployment-wide write prohibition across upgrades so no saved DB override can activate writes until the operator explicitly configures `OM_MCP_MAX_MUTATION_MODE` or changes `OM_MCP_MUTATION_MODE`.
     5. **No ceiling:** Otherwise (`OM_MCP_MUTATION_MODE` unset, `approval`, or `direct`, with no ceiling env/CLI configured) → ceiling is `null` (`maxMutationModeSource: null`).
   - If `ceiling !== null && rank(candidate) > rank(ceiling)`: `effective = ceiling`, `cappedByCeiling = true`, `explicitDirect = false`.
4. **Apply tool-level hard invariants:**
   - If `effective === 'approval'` and `tool.mcp?.approvalMode === 'refuse'` (Code Mode `execute`): downgrade to `'deny'` (hidden from `tools/list`, refused at call time).
   - If `tool.mcp?.explicitDirectOnly === true` and (`effective !== 'direct'` or `!explicitDirect`): hidden from `tools/list` (`hiddenReason = 'mutation_mode'`) and refused at call time.

### Observability & Process-Local CLI Boundaries

- **Process-local CLI flags:** `--mutation-mode` and `--max-mutation-mode` apply only to the MCP server process started with those flags; Next.js app routes (`GET /api/ai_assistant/mcp-policies`, `GET /api/ai_assistant/tools?view=mcp`, and `pending-action-recheck.ts`) read `process.env` with `{}` CLI args and cannot inspect flags passed to a separate sidecar. Operators MUST set `OM_MCP_MUTATION_MODE` and `OM_MCP_MAX_MUTATION_MODE` via environment variables (forwarded to both `app` and `mcp` containers in Compose) for deployment-wide policy, reserving CLI flags for dedicated process-local overrides such as a read-only sidecar.
- **Health & startup output:** `buildExposureHealth` (unauthenticated `/health` on `mcp:serve-http`) additively reports `maxMutationMode: exposureConfig.maxMutationMode ?? null` and `perToolPoliciesEnabled: true` — never exposing tenant IDs, org IDs, or DB override counts. `describeMcpExposureConfig` additively includes `maxMutationMode` and `maxMutationModeSource`. Startup logs and `buildDirectMutationModeWarning` report both the deployment default and active ceiling, and note when per-tenant DB overrides may run mutation tools directly up to the ceiling (i.e. whenever `maxMutationMode` is `null` or `'direct'`).

### Cross-Module Coupling & Optional Enterprise Consumers

- **`@open-mercato/ai-assistant` (OSS) owns everything core:** entity, migration, repository, command, resolver, API routes, ACL feature, and `/backend/config/ai-assistant/mcp-tools` UI. It never imports `@open-mercato/enterprise` or `@open-mercato/enterprise-elevenlabs`.
- **`@open-mercato/enterprise` (`agent_orchestrator/lib/runtime/externalToolGateway.ts`)** calls the new exported async helper `resolveExternalRuntimeToolMutationMode(container, tool, { tenantId, organizationId, env })` from `@open-mercato/ai-assistant`. When enterprise is disabled, OSS works standalone.
- **`@open-mercato/enterprise-elevenlabs` (`lib/tool-candidates.ts`, `api/tool-candidates/route.ts`, `api/status/route.ts`, `commands/provisioning.ts`, `lib/provisioning.ts`, `components/ToolSelector.tsx`, `components/ConfigurationPanel.tsx`)** calls the exported helper to compute per-tool `writeActive` and scoped `writesEnabled`, uses per-tool `writeActive` in `planProvisioning`, and links directly to `/backend/config/ai-assistant/mcp-tools?q=<toolName>`.
- **Agent-as-tool (`agentRef`) behavior:** Agent tools keep their existing wrapper contract (`isMutation: false` on the wrapper; never exposed on `external-runtime` per `2026-12-11` spec) and preserve `resolveAgentMutationPolicyForChannel` in `lib/agent-channel-policy.ts` unchanged (`2026-10-21` §3.1: global `direct` and `deny` deployment modes continue to downgrade agent-as-tool runs on `mcp`/`tools-api` to `read-only`, while deployment `approval` mode lifts the downgrade so writes queue via `prepareMutation`). Inside `resolveAiAgentTools` (`lib/agent-tools.ts`, which already receives `input.container` and `input.authContext` tenant/org scope), when an agent runs over `mcp` or `tools-api` in non-`read-only` mode, each inner mutation tool in `agent.allowedTools` is checked against its resolved per-tool mode: if `deny`, the inner tool is stripped; if `approval` or `direct`, the agent still queues writes through `prepareMutation` (an agent-as-tool never executes unattended `direct` writes over MCP). At confirmation time, `runPendingActionConfirmationRechecks` (`lib/pending-action-recheck.ts`) also re-checks live DB per-tool `deny` (`bypassCache: true`) for non-raw pending actions on non-`agent` channels (`mcp`/`tools-api`), failing closed with `403 tool_not_exposed` if an inner tool was switched to `deny` after queueing.
- **`POST /api/ai_assistant/tools/execute`:** Continues to refuse every raw `isMutation: true` tool with `403 DIRECT_MUTATION_DENIED` regardless of per-tool overrides; `resolveToolsApiMutationMode()` caches on both `OM_MCP_MUTATION_MODE` and `OM_MCP_MAX_MUTATION_MODE` and returns the ceiling-clamped deployment mode for `agentRef` calls (which also consult the inner-tool `deny` rule above).

### Caching & Cross-Process Consistency

- **Strict discovery vs mutation-execution split:**
  - **Cached discovery path (30s TTL via DI `cache`):** Used ONLY for read-only listing/UI surfaces (`tools/list`, `GET /api/ai_assistant/tools?view=mcp`, `GET /api/ai_assistant/mcp-policies`, `GET /api/elevenlabs/tool-candidates`, `mcp:list-tools --as-api-key`). Goes through DI `container.resolve('cache')` (`@open-mercato/cache`) when registered, falling back to direct PostgreSQL reads when unregistered (e.g. unit tests or cacheless CLI). **Every** DI `cache` read (`get`), write (`set`), and invalidation (`deleteByTags`) inside `lib/mcp-tool-policies.ts` MUST be wrapped in `runWithCacheTenant(tenantId, ...)` (`@open-mercato/cache`) so standalone MCP servers (which do not run inside the Next.js API dispatcher's `runWithCacheTenant`) use the exact same `tenant:<tenantId>:*` Redis key/tag prefix as Next.js API routes instead of `tenant:global:*`.
  - **Mandatory live PostgreSQL recheck before every mutation (`{ bypassCache: true }`):** Every mutation execution (`tool.isMutation === true`) across **all transports and runtime processes** MUST fork a clean EntityManager via `em.fork({ clear: true })` (preventing MikroORM's shared Identity Map in long-lived MCP server containers from serving stale entity rows across requests) and re-read the current committed PostgreSQL policy directly (`bypassCache: true`) right before invoking the tool handler (a single indexed lookup on `ai_mcp_tool_policies_tenant_org_active_idx`, optionally filtered to `tool_name = ?` via `loadToolPolicyLive(em, { tenantId, organizationId, toolName })`, touching 0–2 rows in <1 ms):
    - `mcp:serve-http` (`http-server.ts` `tools/call` for mutation tools, evaluated against `effectiveContext`'s `(tenantId, organizationId)`)
    - `mcp:serve` (`mcp-server.ts` `tools/call` for mutation tools)
    - `mcp:dev` (`mcp-dev-server.ts` `tools/call` for mutation tools)
    - `external-runtime` (`externalToolGateway.ts` via `resolveExternalRuntimeToolMutationMode` for mutation tools)
    - `pending-action-recheck.ts` (`checkRawToolExposure` and non-raw `mcp`/`tools-api` confirm re-checks)
    - `agent-tools.ts` (`resolveAiAgentTools` when filtering inner mutation tools for `agentRef` calls on `mcp`/`tools-api`)
    - Policy mutations (`PUT`/`DELETE /api/ai_assistant/mcp-policies` and Command Bus `undo`)
  - Consequently, revoking `direct` to `approval` or `deny` takes effect **immediately (0 ms stale-execution window)** across all runtime processes (Next.js app, standalone MCP HTTP/stdio/dev sidecars, and external-runtime workers), even when `CACHE_STRATEGY=memory` (local in-memory cache) is configured or Redis invalidation has not yet propagated.
- **Discovery cache key:** `ai_assistant:mcp_tool_policies:${tenantId}:${organizationId ?? 'null'}`.
- **Policy-namespaced tags (no cross-module eviction):**
  - Every cached discovery entry (both `null` and org-scoped merged entries) is tagged with `ai_assistant:mcp_tool_policies:tenant:${tenantId}`.
  - Org-scoped entries additionally carry `ai_assistant:mcp_tool_policies:org:${tenantId}:${organizationId}`.
- **Discovery cache TTL & invalidation:**
  - TTL: `30_000` ms (30 seconds).
  - Saving or undoing a **tenant-wide** (`organizationId === null`) change calls `cache.deleteByTags(['ai_assistant:mcp_tool_policies:tenant:' + tenantId])`, atomically evicting the tenant-wide entry AND all org-scoped merged entries for that tenant without touching any unrelated module cache.
  - Saving or undoing an **org-scoped** change calls `cache.deleteByTags(['ai_assistant:mcp_tool_policies:org:' + tenantId + ':' + organizationId])`.
  - Both emit `ai_assistant.mcp_tool_policy.updated`. Under Redis cache (production / Docker full-app), `tools/list` and UI discovery reflect changes immediately across processes; under local in-memory cache, `tools/list` converges within ≤30 s while any mutation call against a still-listed tool is still blocked/queued immediately by the mandatory live DB recheck above.
- **Null-org fallback:** Like `ai_agent_mutation_policy_overrides`, org-scoped reads load both `(tenant_id, organization_id)` and `(tenant_id, null)` in one query (`organization_id = ? OR organization_id IS NULL`) and layer org overrides on top of tenant-wide overrides before falling back to ENV default.

---

## 📝 Data Model

### Entity: `AiMcpToolPolicy` (`ai_mcp_tool_policies`)

Normalized per-tool override rows in `packages/ai-assistant/src/modules/ai_assistant/data/entities.ts` (zero JSONB blobs; bounded cardinality — at most one active row per registered mutation tool per scope):

| Column | Type | Nullable | Notes |
|---|---|---|---|
| `id` | `uuid` PK | no | `defaultRaw: 'gen_random_uuid()'` |
| `tenant_id` | `uuid` | no | Mandatory tenant isolation |
| `organization_id` | `uuid` | yes | `null` = tenant-wide override; non-null = org-scoped override |
| `tool_name` | `text` | no | Exact registered `AiToolDefinition.name` (e.g. `staff.start_timer`) |
| `mutation_mode` | `text` | no | Check constraint / Zod enum: `'deny' \| 'approval' \| 'direct'` |
| `updated_by_user_id` | `uuid` | yes | Staff audit reference (last editor) |
| `created_at` | `timestamptz` | no | Default `now()` |
| `updated_at` | `timestamptz` | no | Updated on every write and soft-delete (optimistic lock anchor) |
| `deleted_at` | `timestamptz` | yes | Soft-delete tombstone when reset to default (so `MAX(updated_at)` advances for 409 detection) |

### Indexes & Constraints

- **Partial unique index (org-scoped active):** `ai_mcp_tool_policies_tenant_org_tool_uq` on `("tenant_id", "organization_id", "tool_name") WHERE "organization_id" IS NOT NULL AND "deleted_at" IS NULL`
- **Partial unique index (tenant-wide active):** `ai_mcp_tool_policies_tenant_tool_null_org_uq` on `("tenant_id", "tool_name") WHERE "organization_id" IS NULL AND "deleted_at" IS NULL`
- **Scope lookup index:** `ai_mcp_tool_policies_tenant_org_active_idx` on `("tenant_id", "organization_id", "deleted_at")` — serves the single-query scope load (point/range scan over ≤50 rows; zero N+1).
- **Version watermark index:** `ai_mcp_tool_policies_tenant_org_updated_idx` on `("tenant_id", "organization_id", "updated_at" DESC)` — serves `MAX(updated_at)` for optimistic locking in O(1).

### Optimistic Locking, Tombstone Hygiene & Undo Atomicity

- **Scope watermark (`updatedAt`):** Computed as `MAX(updated_at)` across all rows (active and soft-deleted tombstones) visible to the scope — i.e., `(tenant_id, organization_id)` plus `(tenant_id, null)` when editing an org scope — so a concurrent tenant-wide edit that alters an org's inherited baseline also surfaces as `409`. Returns `null` when no row has ever existed for that scope.
- **Header & precision contract:** Uses the platform's canonical `buildUpsertOptimisticLockHeader(updatedAt)` (emitting `x-om-ext-optimistic-lock-expected-updated-at` / `OPTIMISTIC_LOCK_HEADER_NAME` with `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION` = `'1970-01-01T00:00:00.000Z'` when `updatedAt === null`) and enforces it server-side via `enforceCommandOptimisticLockWithGuards` (`packages/shared/src/lib/crud/optimistic-lock-command.ts`, matching `AiAgentRuntimeOverrideRepository` and `optimistic-lock-command-coverage.test.ts`). When `updatedAt === null` and another admin creates the first override row concurrently, comparing the expected `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION` against the winner's real `updatedAt` throws `CrudHttpError(409, OptimisticLockConflictBody)` (`{ error: 'record_modified', code: 'optimistic_lock_conflict', currentUpdatedAt, expectedUpdatedAt }`). Consistent with the platform's strictly additive optimistic-lock contract (`optimistic-lock-command.ts`), direct API callers that omit the header are not rejected while the UI always sends `buildUpsertOptimisticLockHeader(updatedAt)` on `PUT`/`DELETE`.
- **Atomic transaction, monotonic watermark & tombstone reuse:** `PUT`, `DELETE`, `undo`, and `redo` serialize tenant-wide and org-scoped mutations using the canonical advisory-lock helper from `@open-mercato/shared/lib/db/advisoryLock` (`acquireAdvisoryXactLock(txEm, 'ai_mcp_tool_policies:' + tenantId)` when already inside `ctx.transactionalEm`, or `withAdvisoryXactLock` when opening the transaction — never raw `pg_advisory_xact_lock`), verify the lock watermark, compute a monotonic `nextUpdatedAt = new Date(Math.max(Date.now(), (currentWatermark?.getTime() ?? 0) + 1))` (matching `AiAgentRuntimeOverrideRepository`), and reuse any existing soft-deleted row for `(tenant_id, organization_id, tool_name)` (`deleted_at = null, mutation_mode = next, updated_at = nextUpdatedAt`) instead of accumulating duplicate tombstones on repeated toggle/reset cycles.
- **Undo & Redo contract:** `ai_assistant.mcp_tool_policy.save` sets `atomicReplay: true`, stores `{ scope, beforeOverrides, afterOverrides, expectedAfterUpdatedAt }` in `action_logs` (returning `{ skipLog: true }` from `buildLog()` on no-op writes — never `null`, because `CommandBus` promotes `null` metadata to a loggable entry on undoable commands), and implements explicit `authorizeReplay`, `undo`, and `redo` handlers (all reading `extractUndoPayload(logEntry)` and reusing `ctx.transactionalEm` inside the Bus-managed replay transaction, following `packages/core/src/modules/configs/commands/dateLocale.ts`). `PUT`/`DELETE` pass `organizationScope: targetOrganizationId === null ? { ...scope, selectedId: null } : scope` and `selectedOrganizationId: targetOrganizationId` in `CommandRuntimeContext` so `persistLog` preserves `organizationId: null` for tenant-wide entries. `authorizeReplay` reads `payload.scope` authoritatively (rejecting with `403` if `payload.scope.tenantId !== logEntry.tenantId`, `ctx.auth.tenantId !== payload.scope.tenantId`, or `(payload.scope.organizationId ?? null) !== (logEntry.organizationId ?? null)`), checks `rbac.userHasAllFeaturesWithEntityManager(em, ctx.auth.sub, ['ai_assistant.mcp_policies.manage'], { tenantId, organizationId })` (`403` if missing), and when `organizationId === null` additionally requires `rbac.resolveFeatureOrganizationAccess(ctx.auth.sub, ['ai_assistant.mcp_policies.manage'], { tenantId })` to return `unrestricted: true` (`403 tenant_wide_authority_required` otherwise) — plus for `operation === 'redo'` requires `resolveOperationLookupScope(ctx).organizationId === null` (imported from `@open-mercato/shared/lib/commands/operation-recovery`; `403 tenant_wide_scope_required` if the caller is scoped to a concrete org, preventing `CommandBus.persistLog`'s `metadata.organizationId ?? operationScope.organizationId` fallback from stamping a concrete org ID onto a redone tenant-wide audit row without modifying `packages/core/src/modules/audit_logs`). Inside the `ctx.transactionalEm` advisory-locked transaction, both `undo` and `redo` reject any target override set that exceeds the current `envCeiling` (or when `envCeilingInvalid` is true) with `400 exceeds_env_ceiling` and verify no newer write superseded the entry (`409` — `undo` verifies `MAX(updated_at) === expectedAfterUpdatedAt` and active overrides match `afterOverrides`; `redo` verifies active overrides still match `beforeOverrides`), apply the target overrides (`beforeOverrides` for `undo`, `afterOverrides` for `redo`) with monotonic `nextUpdatedAt`, and defer policy-scoped cache tag invalidation (wrapped in `runWithCacheTenant(tenantId, ...)`) + `ai_assistant.mcp_tool_policy.updated` event emission to post-commit by checking `getTransactionLifetime(em)` and registering `onTransactionLifetimeComplete(em, (outcome) => { if (outcome !== 'committed') return; ... })` (running immediately after commit when no ambient transaction lifetime is active).

### Data Model Graph

```mermaid
erDiagram
  ai_mcp_tool_policies {
    uuid id PK
    uuid tenant_id
    uuid organization_id "nullable"
    text tool_name
    text mutation_mode "deny|approval|direct"
    uuid updated_by_user_id "nullable"
    timestamptz created_at
    timestamptz updated_at
    timestamptz deleted_at "nullable"
  }
```

### Privacy, Encryption & Data Exit

- **Encryption:** No PII, customer data, credentials, or free-text notes about people are stored — only tool identifiers and enum modes. No `encryption.ts` field entry required; repository reads still respect tenant/org scope strictly.
- **`privacy.ts`:** Add `ai_mcp_tool_policies` to `exemptTables` with reason: *"Tenant/organization MCP tool write-mode configuration; updated_by_user_id is a staff audit reference."*
- **`data-exit.ts`:** Register `'ai_assistant:ai_mcp_tool_policy'` under `gdprReturn.entities` (leaving `includeTenantSharedRowsInOrgScope` unset to preserve strict org isolation, and omitting `tenant_id` to match `ai_agent_mutation_policy_override`):
  ```ts
  'ai_assistant:ai_mcp_tool_policy': {
    allowFields: [
      'id',
      'organization_id',
      'tool_name',
      'mutation_mode',
      'updated_by_user_id',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  },
  ```
- **Migration:** Stacked MikroORM migration generated via `yarn db:generate` plus updated `packages/ai-assistant/src/modules/ai_assistant/migrations/.snapshot-open-mercato.json`.

---

## 📝 API Contracts

### Scope & Authority Resolution (`GET` / `PUT` / `DELETE /api/ai_assistant/mcp-policies` and `GET /api/ai_assistant/tools?view=mcp`)

All policy endpoints (and `GET /api/ai_assistant/tools?view=mcp` so AI Settings and MCP Tools stay consistent) resolve the active `(tenantId, organizationId)` scope via a shared helper built on `resolveFeatureCheckContext({ container, auth, request })` (`packages/core/src/modules/directory/utils/organizationScope.ts`, reusing the API dispatcher's bound scope):
- Reject missing `tenantId` (`(scope.tenantId ?? auth.tenantId ?? null) === null`) with `400` (`tenant_required`).
- Reject `isExplicitlyEmptyOrganizationScope(scope)` with `403`.
- Reject `scope.selectionRejected` with `422` (`code: 'organization_selection_invalid'`, expiring the stale `om_selected_org` cookie on `GET`, matching `resolveAuthorizedOrganizationIdForRequest`).
- **Explicit `"All organizations"` detection (prevents dispatcher-narrowing bypass):** Compute `allOrgsSelected = isAllOrganizationsSelection(getSelectedOrganizationFromRequest(request)) || (isSuperAdminAuth(auth) && auth.orgId === null) || (scope.selectedId === null && scope.filterIds === null)`. When `allOrgsSelected` is `true`, ALWAYS set target `organizationId = null` (never fall back to a dispatcher-narrowed org ID when a non-superadmin with org-restricted `mcp_policies.manage` submits `om_selected_org=__all__`); otherwise set target `organizationId = scope.selectedId ?? checkedOrgId`.
- **Tenant-wide authority check:** When target `organizationId === null`, verify `rbacService.resolveFeatureOrganizationAccess(auth.sub, ['ai_assistant.mcp_policies.manage'], { tenantId })` returns `unrestricted: true` in addition to `userHasAllFeatures(..., ['ai_assistant.mcp_policies.manage'], { tenantId, organizationId: null })`. Without `unrestricted: true`, `GET` returns `canManage: false` and `PUT`/`DELETE` return `403 tenant_wide_authority_required`.

### 1. `GET /api/ai_assistant/mcp-policies`

- **Auth & ACL:** `metadata = { GET: { requireAuth: true, requireFeatures: ['ai_assistant.view'] } }`
- **Behavior:** Resolves target scope per the rule above, loads all module tools (`loadAllModuleTools()`), and computes `canManage` (`userHasAllFeatures` for `ai_assistant.mcp_policies.manage` in the target scope, plus `unrestricted: true` when `organizationId === null`). When `canManage === true`, returns all registered tools so policy administrators have complete visibility without missing overrides; when `canManage === false` (read-only viewer), filters `tools[]` by the caller's tool `requiredFeatures` (`hasRequiredFeatures`). Reads `(tenantId, organizationId)` + `(tenantId, null)` overrides and computes effective modes, exposure reasons, and KPI counts.
- **Destructive classification rule (`isDestructive`):** `AiToolDefinition.isDestructive` may be a boolean or an input predicate `(input) => boolean` (`packages/shared/src/lib/ai/tool-types.ts:236`, e.g. `customers.manage_deal_comment`). Without call arguments, static metadata, `counts.directDestructive`, `confirmDestructiveDirect`, UI `Destructive` badges, and bulk `Safe → Direct` exclusion classify a tool conservatively as destructive whenever `tool.isDestructive === true || typeof tool.isDestructive === 'function'` (matching `buildMcpToolAnnotations` in `mcp-tool-annotations.ts`). At execution time on `external-runtime`, `tool-executor.ts` keeps its existing per-call `resolvesDestructive(tool, parsedInput)` check so non-destructive branches of a predicate tool are not blocked unless the call input itself evaluates destructive.
- **KPI count rule:** `counts.direct`, `counts.directDestructive`, `counts.approval`, and `counts.deny` count **mutation tools only** (`isMutation === true`); a mutation tool hidden by `OM_MCP_TOOL_ALLOWLIST`, `OM_MCP_TOOL_DENYLIST`, or `mcp.expose === false` is excluded from `counts.direct`/`counts.approval` and counted under `counts.hiddenByExposure` so the `Direct` counter never over-reports an unreachable tool.
- **Response `200`:**
  ```ts
  {
    scope: {
      kind: 'tenant' | 'organization'
      organizationId: string | null
      organizationName: string | null
    }
    envDefault: 'deny' | 'approval' | 'direct'
    envDefaultSource: 'env' | 'default'
    envCeiling: 'deny' | 'approval' | 'direct' | null
    envCeilingSource: 'env' | 'env_deny_implicit' | null
    envCeilingInvalid: boolean
    allowlist: string[] | null
    denylist: string[]
    agentToolsEnabled: boolean
    canManage: boolean
    updatedAt: string | null
    counts: {
      direct: number
      directDestructive: number
      approval: number
      deny: number
      hiddenByExposure: number
      readOnly: number
    }
    tools: Array<{
      name: string
      displayName: string
      description: string
      module: string
      isMutation: boolean
      isDestructive: boolean
      approvalRefused: boolean
      explicitDirectOnly: boolean
      externalWriteEligible: boolean
      requiredFeatures: string[]
      agentRef: { agentId: string; engine: string } | null
      exposed: boolean
      hiddenReason: McpToolHiddenReason | 'agent_unavailable' | null
      effectiveMutationMode: 'deny' | 'approval' | 'direct' | null
      storedOverride: 'deny' | 'approval' | 'direct' | null
      mutationModeSource: 'tool_override' | 'tenant_override' | 'env' | 'default' | null
      cappedByCeiling: boolean
      allowedMutationModes: Array<'deny' | 'approval' | 'direct'>
    }>
  }
  ```
- **Errors:** `400` (`tenant_required`), `401`, `403`, `422` (`organization_selection_invalid`), `500`.

### 2. `PUT /api/ai_assistant/mcp-policies`

- **Auth & ACL:** `metadata = { PUT: { requireAuth: true, requireFeatures: ['ai_assistant.mcp_policies.manage'] } }`. When `organizationId === null`, additionally verifies tenant-wide write authority (`403 tenant_wide_authority_required` if restricted to specific orgs).
- **Headers:** Platform optimistic-lock header `x-om-ext-optimistic-lock-expected-updated-at` via `buildUpsertOptimisticLockHeader(updatedAt)` (sends `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION` when `updatedAt === null`).
- **Request body (Zod validated — patch/merge semantics only, so unseen tools are never silently wiped):**
  ```ts
  z.object({
    overrides: z.record(
      z.string().min(1).max(160),
      z.enum(['deny', 'approval', 'direct']).nullable(),
    ),
    confirmDestructiveDirect: z.array(z.string().min(1).max(160)).optional(),
  })
  ```
  - Only keys present in `overrides` are modified: a mode string upserts that tool's override; `null` soft-deletes (resets) that tool's override back to inherited/ENV default; omitted tools remain untouched.
  - Validation rules (fail-closed `400`):
    - Reject unknown tool names (`unknown_tool`).
    - Reject non-mutation tools (`not_a_mutation_tool`).
    - Reject `approval` for tools with `mcp.approvalMode === 'refuse'` (`approval_not_supported`).
    - Reject transitioning a statically destructive (`tool.isDestructive === true || typeof tool.isDestructive === 'function'`) or `explicitDirectOnly` tool **into** `direct` (when its current stored override is not already `'direct'`) unless the tool name is listed in `confirmDestructiveDirect` (`destructive_confirmation_required`). Re-saving unrelated tools while a destructive tool is already `direct` does not fail.
    - Reject requested modes exceeding `envCeiling` (`exceeds_env_ceiling`) — existing stored overrides higher than a newly lowered ceiling remain preserved untouched unless explicitly edited.
- **Execution path:** Runs `runRouteMutationGuards` (`@open-mercato/shared/lib/crud/route-mutation-guard`, `operation: 'update'`, invoking returned `afterSuccessCallbacks` after command commit), executes Command Bus command `ai_assistant.mcp_tool_policy.save` (which writes transactionally under `acquireAdvisoryXactLock`/`withAdvisoryXactLock`, verifies optimistic lock, returns `{ skipLog: true }` from `buildLog()` on zero net changes, writes `action_logs` with undo payload on change, invalidates policy-scoped DI cache tags inside `runWithCacheTenant(tenantId, ...)`, and emits `ai_assistant.mcp_tool_policy.updated`).
- **Response `200`:** Updated `GET` snapshot + `{ ok: true, actionLogId: string | null }`.
- **Errors:** `400`, `401`, `403`, `409` (`OptimisticLockConflictBody` with `code: 'optimistic_lock_conflict'` on stale optimistic lock), `422` (`organization_selection_invalid`), `500`.

### 3. `DELETE /api/ai_assistant/mcp-policies`

- **Auth & ACL:** `metadata = { DELETE: { requireAuth: true, requireFeatures: ['ai_assistant.mcp_policies.manage'] } }` (same tenant-wide write authority guard when `organizationId === null`).
- **Behavior:** Runs `runRouteMutationGuards` (`operation: 'delete'`, invoking `afterSuccessCallbacks`) and soft-deletes all active override rows for `(tenantId, organizationId)` via `ai_assistant.mcp_tool_policy.save` (with explicit `resetAll: true`, optimistic-locked, undoable; returns `{ skipLog: true }` from `buildLog()` and `cleared: 0, actionLogId: null` idempotently when already empty).
- **Response `200`:** `{ ok: true, cleared: number, updatedAt: string | null, actionLogId: string | null }`.

### 4. Additive updates to existing endpoints

- **`GET /api/ai_assistant/tools?view=mcp`:** Keeps all existing response fields (`mutationMode`, `allowlist`, `denylist`, `agentToolsEnabled`, `tools[]`). Resolves `(tenantId, organizationId)` via the shared scope helper above, applies the caller's tenant/org per-tool overrides when computing `exposed` and `hiddenReason`, and adds optional `envCeiling` at top level plus `effectiveMutationMode`, `mutationModeSource`, `isDestructive`, `externalWriteEligible` per tool.
- **`GET /api/elevenlabs/tool-candidates`:** Keeps top-level `writesEnabled` (true if any eligible tool has `writeActive: true` in the caller's scope) and adds per-item `writeActive: boolean` and `effectiveMutationMode: 'deny' | 'approval' | 'direct' | null`.
- **`GET /api/elevenlabs/status`:** Keeps `writesEnabled: boolean`, now resolved per `(tenantId, organizationId)` scope (true when at least one eligible external mutation tool has `writeActive: true` in `ctx.scope`).

### 5. New ACL Feature & Event

- **`packages/ai-assistant/src/modules/ai_assistant/acl.ts`:**
  ```ts
  {
    id: 'ai_assistant.mcp_policies.manage',
    title: 'Manage MCP Tool Write Policies',
    module: 'ai_assistant',
    dependsOn: ['ai_assistant.view'],
  }
  ```
  Mirrored in `setup.ts` (`defaultRoleFeatures.admin`) and `packages/core/src/modules/auth/i18n/{en,pl,de,es,ko}.json` (`auth.acl.features.ai_assistant.mcp_policies.manage`).
- **`packages/ai-assistant/src/modules/ai_assistant/events.ts`:** Add `ai_assistant.mcp_tool_policy.updated` (singular entity, past tense).

---

## 📝 UI/UX

Proposed UI mockup: attached inline in spec PR `#14141` (validated via an interactive Playwright-verified prototype across light/dark themes; kept out of the codebase so implementation uses native `@open-mercato/ui` primitives directly).

### Screen & Interaction Design (`/backend/config/ai-assistant/mcp-tools`)

1. **Page shell:** `<Page>` / `<PageHeader>` / `<PageBody>` (`pageContext: 'settings'`, `pageGroupKey: 'settings.sections.moduleConfigs'`, `pageOrder: 434`, `requireFeatures: ['ai_assistant.view']`). Header shows the active scope badge from `scope` (`Tenant-wide default` vs `Organization: <organizationName>`) so operators always know whether saves affect one organization or the whole tenant. Header action: *Reset overrides* (`Button variant="outline" size="sm"`, shown only when `canManage` and overrides > 0, confirmed via `useConfirmDialog` naming the active scope).
2. **KPI Posture Strip (4 interactive cards):** `Direct` (highlights `status-error` when any `isDestructive` tool is `direct`, `status-warning` otherwise), `Approval` (`status-info`), `Deny` (`status-neutral`), `Read-only`. Clicking any card toggles filtering directly to that bucket.
3. **ENV Baseline & Ceiling Banner:**
   - Always shows the read-only ENV default (`OM_MCP_MUTATION_MODE`), compact `Allowlist` / `Denylist` summary, and a brief note that this reflects the app's environment variables (not process-local CLI flags on separate MCP sidecars) and that widening HTTP MCP overrides apply to tenant-scoped API keys or `x-om-session-token` requests.
   - When `envCeiling` is active, renders an `<Alert status="information">` explaining the cap and naming any stored overrides currently clamped; when `envCeilingSource === 'env_deny_implicit'`, explicitly explains that `OM_MCP_MUTATION_MODE=deny` acts as a hard read-only ceiling for upgrade safety and instructs the operator to set `OM_MCP_MAX_MUTATION_MODE` (or change `OM_MCP_MUTATION_MODE`) to permit per-tool overrides.
   - When `!canManage`, renders an `<Alert status="information">` explaining that viewing is allowed while changing modes requires `ai_assistant.mcp_policies.manage`, and disables all write controls.
4. **Unified Toolbar (zero duplicating tabs):**
   - Row 1: `SearchInput` + native `@open-mercato/ui/primitives/segmented-control` (`size="default"`) with **`Write (N) | Read-only (M) | All (N+M)`** (default: `Write`). All three segment counters update live on search; when the active segment has 0 matches while another has matches, `<EmptyState>` offers a 1-click button to switch segments.
   - Row 2: filter chips (`Custom only`, `Destructive`, `External runtime`) + `Clear filters` + custom override count.
5. **Module-Grouped Tool List:**
   - Grouped alphabetically by `tool.module`; group header shows module name, count, and (when `canManage` and group has writable tools) a compact per-module bulk selector (`All → Deny`, `All → Approval`, `Safe (non-destructive) → Direct`, `Reset to default`). Bulk `Direct` never silently flips `isDestructive` tools.
   - Each mutation tool row shows: `tool.name` (opens detail `<Sheet>`/`Drawer` with ACL features, MCP vs `external-runtime` behavior, `approvalMode`), `tool.description`, semantic `<StatusBadge>` / `<Badge>` indicators (`Destructive`, `External runtime`, `Approval unavailable`), `Default`/`Custom` indicator + icon-only reset `<IconButton aria-label=...>` (`↺`), and `@open-mercato/ui/primitives/segmented-control` (`size="sm"`) with `Deny | Approval | Direct` (disabling `Approval` when `approvalRefused`, disabling `Direct` when blocked by `envCeiling`).
   - Each read-only / agent tool row (in `Read-only` or `All` view) shows no write switcher — only `Read-only` (or `Agent`) badge and `Exposed` / `Hidden: <reason>` `<StatusBadge>`.
6. **Proportional Risk Confirmation:** Switching a `isDestructive` or `explicitDirectOnly` tool to `Direct` opens a confirmation dialog stating the target scope (`Tenant-wide` vs `Organization: <name>`) (`Escape` cancels, `Cmd/Ctrl+Enter` submits once the explicit acknowledgment checkbox is checked) and adds the tool to `confirmDestructiveDirect` in the `PUT` payload.
7. **Sticky Save Bar:** Appears when draft differs from saved state, showing change count, concise diff pills (`staff.start_timer: Approval → Direct`), `Discard`, and `Save changes` (sending only changed keys as a merge patch, wrapped in `useGuardedMutation`, optimistic-lock header via `withScopedApiRequestHeaders(buildUpsertOptimisticLockHeader(updatedAt), ...)`, 409 handled via `surfaceRecordConflict`, success via `flash(..., 'success')`).
8. **Entry Points (Updated):**
   - `McpExposureSection.tsx` on `/backend/config/ai-assistant/settings`: shrinks to a clean summary card showing the 4 posture counts, ENV default, and a `<Link>` button *Manage MCP tools →* to `/backend/config/ai-assistant/mcp-tools` (removing the duplicate flat `MCP Tools` accordion below it on the same page).
   - `packages/enterprise-elevenlabs/src/modules/elevenlabs/components/ToolSelector.tsx` and `ConfigurationPanel.tsx`: `ToolSelector` uses per-tool `tool.writeActive` instead of global `candidates.writesEnabled`, showing `Direct · writes active` (`warning` badge) or `Writes blocked (Approval/Deny)` (`neutral` badge) with a link to `/backend/config/ai-assistant/mcp-tools?q=<tool.name>`; `ConfigurationPanel` consumes the scoped `status.writesEnabled` and links to `/backend/config/ai-assistant/mcp-tools` when no external write tools are active for the scope.
9. **i18n & DS rules:** All copy via `useT()` / `resolveTranslations()` across `en`, `pl`, `de`, `es`, `ko`. Semantic status tokens only (no hardcoded Tailwind color shades, no `dark:` overrides, `lucide-react` icons in page body, inline SVG only in `page.meta.ts`).

### Frontend Architecture Contract

- **Server/Client boundary:**
  - `packages/ai-assistant/src/modules/ai_assistant/backend/config/ai-assistant/mcp-tools/page.tsx`: **Server Component** (zero `"use client"`), renders `<Page>` shell and mounts `<McpToolsPolicyPageClient />`.
  - `packages/ai-assistant/src/modules/ai_assistant/backend/config/ai-assistant/mcp-tools/McpToolsPolicyPageClient.tsx`: **`"use client"`** (justified: interactive segmented filters, draft override state, destructive confirmation dialog, sticky diff bar, TanStack Query keyed with `useOrganizationScopeVersion()` from `@open-mercato/shared/lib/frontend/useOrganizationScope` + `useGuardedMutation`).
  - `McpExposureSection.tsx`: existing **`"use client"`** component (simplified — smaller client bundle than today; also key its query with `useOrganizationScopeVersion()`).
- **Client blob & bundle guardrail:** Zero new npm dependencies; reuses `@open-mercato/ui` primitives (`SegmentedControl`, `StatusBadge`, `Alert`, `EmptyState`, `LoadingMessage`, `ErrorMessage`, `Dialog`, `Button`, `Select`, `useConfirmDialog`). Payload from `GET /api/ai_assistant/mcp-policies` is bounded to registered tool metadata (~100 items, <40 KB JSON, no input JSON schemas included).
- **Provider/bootstrap scope:** Consumes existing `QueryClientProvider` and `I18nProvider` from the backend shell; adds no new global providers.
- **Hydration & interactivity verification:** Playwright integration spec verifies zero hydration warnings, keyboard traversal across `SegmentedControl` (`ArrowLeft`/`ArrowRight`), `Escape` closing the risk modal and detail drawer, and optimistic-lock 409 recovery.

---

## 📝 Edge Cases & Failure Scenarios

| Scenario | Expected behavior |
|---|---|
| Tool removed or disabled via `aiToolOverrides` after an override row was saved | Orphaned override rows are silently ignored during exposure resolution and omitted from `GET /api/ai_assistant/mcp-policies`; `DELETE` (`resetAll`) cleans them up without error. |
| Tenant has `organizationId = null` (tenant-wide) vs specific `organizationId` | Org-scoped override takes precedence over tenant-wide override for the same tool; resetting an org-scoped override falls back to tenant-wide override (shown with `Tenant override` source badge) or ENV default. |
| `mcp:serve-http` receives request with `x-om-session-token` header OR per-call `_sessionToken` argument from a different tenant/org than the transport key | `tools/list` stays strictly scoped to `listPrincipal`'s `(tenantId, organizationId)` policy (preserving `tools/list == callable set`). At `tools/call` time (`http-server.ts`), re-evaluate `resolveToolMutationMode` (live DB for mutations), `isToolExposed`, and `explicitDirectOnly` against `effectiveContext`'s `(tenantId, organizationId)` and pass the resolved `mutationMode` + `explicitDirectMode` into `executeTool`, failing closed (`NOT_FOUND` / audited `denied`) if the tool is `deny` in the session principal's org even when exposed to `listPrincipal`. Widening overrides beyond a shared transport key's tenant/org require identifying the caller's tenant/org at transport time via a tenant-scoped API key or the `x-om-session-token` header. |
| Standalone MCP sidecar started with process-local CLI `--max-mutation-mode` or `--mutation-mode` | CLI flags govern only that MCP process and are invisible to the Next.js app process (`GET /api/ai_assistant/mcp-policies`, `pending-action-recheck.ts`, which read `process.env`). Use env vars (`OM_MCP_MUTATION_MODE`, `OM_MCP_MAX_MUTATION_MODE`) for deployment-wide policy; reserve CLI flags for dedicated process-local sidecars. |
| PostgreSQL temporarily unreachable during `tools/list` or `tools/call` on MCP server | Fail-closed: log structured error + `reportError`, do NOT fall back to `direct`; treat unresolved DB policy as `deny` for mutation tools (read-only tools continue working). |
| Redis cache unavailable | Soft-fallback to direct PostgreSQL query via `em`; log warning once. |
| `OM_MCP_MUTATION_MODE=deny` on an upgraded deployment without `OM_MCP_MAX_MUTATION_MODE` | Implicit hard ceiling `'deny'` (`maxMutationModeSource: 'env_deny_implicit'`): all mutation tools stay locked to `'deny'`, `PUT` rejects overrides above `'deny'` with `400 exceeds_env_ceiling`, and any pre-existing stored rows cannot activate writes until the operator explicitly opts in via `OM_MCP_MAX_MUTATION_MODE=approval\|direct` (or changes `OM_MCP_MUTATION_MODE`). |
| `OM_MCP_MUTATION_MODE=deny` with explicit `OM_MCP_MAX_MUTATION_MODE=approval\|direct` | Explicit operator opt-in: unconfigured mutation tools default to `'deny'`, while tenant/org overrides up to `OM_MCP_MAX_MUTATION_MODE` are permitted (CLI `--mutation-mode deny` on a dedicated read-only sidecar still unconditionally locks that process to `'deny'`). |
| Operator revokes `direct` → `approval`/`deny` while another runtime process has `direct` cached in memory | Every mutation call across all transports (`mcp:serve-http`, `mcp:serve`, `mcp:dev`, `external-runtime`, and `pending-action-recheck`) re-reads PostgreSQL with `bypassCache: true` before executing, so revocation takes effect immediately (0 ms stale-execution window) even under local in-memory cache; `tools/list` discovery refreshes immediately under Redis or within ≤30 s under in-memory cache. |
| `OM_MCP_MAX_MUTATION_MODE=deny` with stored `direct` overrides | All mutation tools resolve to `deny` and are hidden from `tools/list`; stored DB rows remain intact so relaxing the ceiling later restores configuration without data loss. |
| Code Mode `execute` under `OM_MCP_MUTATION_MODE=approval` with no override | Resolves to `deny` (`approvalMode: 'refuse'`). Can only be enabled by explicitly overriding `execute = direct` (requires destructive confirmation dialog AND no ceiling below `direct`). |
| Admin clicks `Save` with 0 net changes | Save button is hidden when dirty diff is empty; direct API `PUT` with identical state succeeds idempotently without writing a noisy empty `action_logs` entry. |

---

## 📝 Migration & Backward Compatibility

Per `BACKWARD_COMPATIBILITY.md`:

- **Database schema:** Additive-only new table `ai_mcp_tool_policies` via stacked MikroORM migration + snapshot update. Rollback = revert code (table is ignored by older builds) or run migration `down()`.
- **Environment variables & CLI flags:** `OM_MCP_MUTATION_MODE` and `--mutation-mode` keep exact existing behavior when no DB overrides exist, **and** existing deployments running with `OM_MCP_MUTATION_MODE=deny` (and `OM_MCP_MAX_MUTATION_MODE` unset) stay hard-locked to `'deny'` via an implicit ceiling (`maxMutationModeSource: 'env_deny_implicit'`) so upgrading never allows a saved DB policy to activate writes. Operators who intentionally want deny-by-default with per-tool opt-in explicitly set `OM_MCP_MAX_MUTATION_MODE=approval|direct` (or `--max-mutation-mode`). `OM_MCP_MAX_MUTATION_MODE` and `--max-mutation-mode` are purely additive. (Per-tool env/CLI map syntax such as `OM_MCP_TOOL_MUTATION_MODES` is explicitly deferred to Future Work.)
- **Public TypeScript surfaces (`@open-mercato/ai-assistant`, `@open-mercato/shared`):**
  - `McpExposureConfig` gains optional `maxMutationMode?: McpMutationMode | null`, `mutationModeSource?: 'cli' | 'env' | 'default'`, `maxMutationModeSource?: 'cli' | 'env' | 'env_deny_implicit' | null`, and `maxMutationModeInvalid?: boolean` — all existing fields (`allow`, `deny`, `mutationMode`, `includeAgentTools`, `explicitDirectMode`) stay intact.
  - `resolveMcpExposureConfig`, `isToolExposed`, `filterToolsForCaller`, `executeTool`, `AiToolDefinition`, `McpToolContext` keep existing required signatures; new parameters/fields are optional.
- **HTTP APIs:**
  - `GET /api/ai_assistant/tools?view=mcp` preserves all existing fields; new fields are optional additions.
  - `GET /api/elevenlabs/tool-candidates` preserves top-level `writesEnabled`; adds per-item `writeActive` and `effectiveMutationMode`.
  - `/api/ai_assistant/mcp-policies` is a new additive route.
- **ACL & Upgrade notes:** Add an `upgrade-notes/unreleased/` fragment documenting: (1) the new `ai_assistant.mcp_policies.manage` feature (run `yarn mercato auth sync-role-acls` for existing `admin` roles to gain edit access), (2) that existing deployments with `OM_MCP_MUTATION_MODE=deny` remain hard-locked to `deny` unless `OM_MCP_MAX_MUTATION_MODE` is explicitly configured (or `OM_MCP_MUTATION_MODE` is changed), and (3) that deployments without DB overrides keep identical runtime behavior.

---

## 📝 Risks & Impact Review

| Risk | Severity | Affected area | Mitigation | Residual risk |
|---|---|---|---|---|
| **Unintended `direct` escalation via UI, audit replay, or `OM_MCP_MUTATION_MODE=deny` upgrade** (compromised/careless account enables `direct` on `execute` or bulk write tool, an `audit_logs.undo_tenant` user replays an admin's revocation, or upgraded `OM_MCP_MUTATION_MODE=deny` deployment unexpectedly permits writes) | High | MCP servers, `external-runtime`, audit replay, tenant data integrity | Dedicated `ai_assistant.mcp_policies.manage` permission (separate from `settings.manage`), `authorizeReplay` rechecking `mcp_policies.manage` + tenant-wide authority + `envCeiling` on undo/redo, destructive confirmation gate (`confirmDestructiveDirect`), implicit hard `'deny'` ceiling when `OM_MCP_MUTATION_MODE=deny` has no explicit `OM_MCP_MAX_MUTATION_MODE`, explicit `OM_MCP_MAX_MUTATION_MODE` / CLI `--mutation-mode deny` ceiling (forwarded through all full-app Compose files), full `action_logs` audit, and API-key ACL still enforced per call. | Medium: an authorized `mcp_policies.manage` holder can deliberately enable `direct` on non-`deny` deployments unless `OM_MCP_MAX_MUTATION_MODE` is set. |
| **Stale policy across separate runtime processes on revocation** (admin revokes `direct` → `deny`/`approval` while MCP HTTP/stdio/dev sidecar or `external-runtime` has cached `direct`) | High | `mcp:serve-http`, `mcp:serve`, `mcp:dev`, `external-runtime` (`agent_orchestrator`) | Every mutation execution across all transports unconditionally re-reads live PostgreSQL policy (`bypassCache: true`) before invoking the tool handler (0 ms direct-execution revocation window across processes and cache backends); DI Redis cache is also invalidated via `deleteByTags` for immediate `tools/list` freshness. | Low (only read-only `tools/list` discovery retains ≤30 s TTL under local in-memory cache; any call against a stale listing is still refused/queued at call time). |
| **DB failure during MCP call accidentally fails open** | High | `mcp-exposure`, `tool-executor`, `externalToolGateway` | Fail-closed policy loader: any DB error while loading overrides forces mutation tools to `deny` and emits telemetry `reportError`. | Low. |
| **Cross-tenant or cross-org override leakage** | High | `AiMcpToolPolicyRepository`, DI cache keys | Mandatory `tenant_id` filter on every query, partial unique indexes separating `organization_id IS NULL` vs non-null, tenant-prefixed cache keys, strict `data-exit.ts` org isolation, and dedicated isolation integration tests. | Low. |
| **Concurrent admin edits clobbering overrides** | Medium | `PUT`/`DELETE /api/ai_assistant/mcp-policies` | Transaction-scoped advisory lock + `MAX(updated_at)` watermark (including soft-delete tombstones) checked via `enforceCommandOptimisticLockWithGuards` (`x-om-ext-optimistic-lock-expected-updated-at` + `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION`) → `409 optimistic_lock_conflict`. | Low. |
| **Agent-as-tool bypassing approval via per-tool `direct`** | Medium | `lib/agent-tools.ts`, `lib/agent-channel-policy.ts`, `lib/pending-action-recheck.ts` | `agent-channel-policy.ts` preserves its `2026-10-21` §3.1 channel downgrade under global `direct`/`deny`; under `approval`, agent tools on `mcp`/`tools-api` still route non-denied writes through `prepareMutation` (only `deny` strips the inner tool and blocks confirm re-check); unattended `direct` applies only to direct raw MCP calls and `external-runtime` opt-in tools. | Low. |

---

## 📋 Phasing

- **Phase 1 — Core Resolver, Schema, ACL & Command (OSS backend):** Pure per-tool resolver + ceiling logic, `ai_mcp_tool_policies` entity/migration/privacy/data-exit, `ai_assistant.mcp_policies.manage` ACL feature, DI-cached policy loader, and undoable `ai_assistant.mcp_tool_policy.save` command.
- **Phase 2 — Runtime Enforcement & API Routes (OSS):** Wire all 3 MCP servers, `tool-executor`, `pending-action-recheck`, `agent-tools`, `GET/PUT/DELETE /api/ai_assistant/mcp-policies`, and additive `GET /api/ai_assistant/tools?view=mcp`.
- **Phase 3 — Dedicated MCP Tools UI & Settings Integration (OSS):** Build `/backend/config/ai-assistant/mcp-tools` matching the verified prototype (`SegmentedControl` toolbar, KPI strip, destructive confirm modal, sticky save bar, read-only permission state), simplify `McpExposureSection` on AI Settings, add i18n keys across all locales.
- **Phase 4 — Enterprise Consumers (`external-runtime` + ElevenLabs):** Wire `agent_orchestrator/lib/runtime/externalToolGateway.ts` and `enterprise-elevenlabs` (`tool-candidates.ts`, `api/tool-candidates/route.ts`, `api/status/route.ts`, `commands/provisioning.ts`, `lib/provisioning.ts`, `ToolSelector.tsx`, `ConfigurationPanel.tsx`) to per-tool resolution.
- **Phase 5 — Integration Coverage, Docs & Delta Archive:** Self-contained Playwright API + UI integration tests, docs/upgrade note updates, and archiving the Delta into `.ai/specs/capabilities/mcp-tool-write-policies.md`.

---

## 📋 Implementation Plan

### Phase 1 — Core Resolver, Schema, ACL & Command
1. **Characterize existing exposure & recheck behavior:** Add/verify characterization tests in `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/mcp-exposure.test.ts` and `pending-action-recheck.test.ts` pinning current scalar `mutationMode` behavior before changes.
2. **Extend `mcp-exposure.ts` with per-tool resolution & ceiling:** Add `maxMutationMode`, `mutationModeSource`, `maxMutationModeSource`, `maxMutationModeInvalid`, pure `resolveToolMutationMode`, and additive ceiling/override observability in `describeMcpExposureConfig` and `buildDirectMutationModeWarning` per `§Architecture` (preserving mode-pair CLI override precedence and `explicitDirectOnly` on non-mutation tools, failing closed on either invalid ceiling value, and treating blank env strings as unset) with full unit-test matrix.
3. **Add `AiMcpToolPolicy` entity, migration, privacy & data-exit:** Add entity to `packages/ai-assistant/src/modules/ai_assistant/data/entities.ts`, generate stacked migration + update `.snapshot-open-mercato.json`, update `privacy.ts` (`exemptTables`), `data-exit.ts` (explicit `allowFields` per `§Data Model`), `data/__tests__/schema-unique-indexes.test.ts`, and `__tests__/data-exit.test.ts`.
4. **Implement `AiMcpToolPolicyRepository` & DI-cached / live-recheck loader:** Add `packages/ai-assistant/src/modules/ai_assistant/data/repositories/AiMcpToolPolicyRepository.ts` and `lib/mcp-tool-policies.ts` (`acquireAdvisoryXactLock` / `withAdvisoryXactLock` batch upsert/soft-delete with `MAX(updated_at)` optimistic lock enforced via `enforceCommandOptimisticLockWithGuards` + `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION`, tenant+org fallback, DI cache 30s TTL + tag invalidation wrapped in `runWithCacheTenant(tenantId, ...)` for cross-process Redis prefix parity, dedicated `{ bypassCache: true }` / single-tool `loadToolPolicyLive` live PostgreSQL path using `em.fork({ clear: true })` for every mutation execution, fail-closed DB error handling) with unit tests verifying stale in-memory cache and long-lived EM identity map are bypassed on mutation execution and `runWithCacheTenant` scopes cache reads/invalidations.
5. **Add ACL feature & Command Bus handler:** Add `ai_assistant.mcp_policies.manage` to `acl.ts`, `setup.ts`, and auth i18n files (`en/pl/de/es/ko`); add `ai_assistant.mcp_tool_policy.updated` to `events.ts`; register undoable command `ai_assistant.mcp_tool_policy.save` (`atomicReplay: true`, `authorizeReplay`, `{ skipLog: true }` in `buildLog()` for no-ops, explicit `undo` + `redo` reusing `ctx.transactionalEm`, post-commit cache/event hook via `getTransactionLifetime` + `onTransactionLifetimeComplete`, monotonic `nextUpdatedAt` per `§Data Model`) in `commands/mcp-tool-policies.ts` with unit tests covering execute, no-op `skipLog: true`, audit snapshot, authorized undo+redo round-trip, `403` replay without `mcp_policies.manage` or tenant-wide authority/scope, `409` superseded undo/redo, and `400 exceeds_env_ceiling` on replay.

### Phase 2 — Runtime Enforcement & API Routes
6. **Add `/api/ai_assistant/mcp-policies` (`GET`/`PUT`/`DELETE`)**: Implement the shared scope helper (`resolveFeatureCheckContext` + `isAllOrganizationsSelection(getSelectedOrganizationFromRequest(request))` + missing-tenant/empty/rejected scope guards + tenant-wide `unrestricted` check per `§API Contracts`), Zod schemas, `openApi` doc, `metadata`, `runRouteMutationGuards` (+ `afterSuccessCallbacks`), destructive confirmation check, optimistic-lock `409` handling, and command dispatch passing `organizationScope` + `selectedOrganizationId`; add route unit tests covering RBAC (`view` vs `settings.manage` vs `mcp_policies.manage`), `om_selected_org=__all__` with org-restricted `mcp_policies.manage` (`403 tenant_wide_authority_required` without mutating any org), missing-tenant (`400`), empty/rejected scope (`403`/`422`), validation, ceiling rejection, and `409`.
7. **Wire MCP servers, `pending-action-recheck`, `agent-tools`, `cli.ts` & `/api/ai_assistant/tools` routes:**
   - Update `http-server.ts`, `mcp-server.ts`, `mcp-dev-server.ts` to resolve tenant/org overrides per request/principal (`tools/list` stays strictly scoped to `listPrincipal` and may use DI cache; **`tools/call` for any `isMutation: true` tool MUST pass `{ bypassCache: true }` / `loadToolPolicyLive`** to re-read committed PostgreSQL policy right before executing). Pass each mutation tool's resolved `mutationMode` + `explicitDirectMode` into `filterToolsForCaller` and `executeTool`; when `resolveToolMutationMode` returns `null` (read-only and `agentRef` tools), pass the ceiling-clamped deployment `mutationMode` into `executeTool` (never `undefined`). In `http-server.ts`, re-evaluate per-tool policy (live for mutations), `isToolExposed`, and `explicitDirectOnly` against `effectiveContext`'s `(tenantId, organizationId)` at `tools/call` time whenever `_sessionToken` switches scope from `listPrincipal`, and update `buildExposureHealth` + `http-server.list-filter.test.ts` per `§Architecture`.
   - Update `pending-action-recheck.ts` to read live DB policy (`bypassCache: true`) keyed on `{ tenantId: action.tenantId, organizationId: action.organizationId ?? null }` (never `ctx.organizationId`, so an approver operating in `"All organizations"` still honors org-scoped `deny` overrides) both in `checkRawToolExposure` and for non-raw pending actions on non-`agent` channels (`mcp`/`tools-api`).
   - Update `agent-tools.ts` (keeping `agent-channel-policy.ts`'s `2026-10-21` §3.1 global `direct`/`deny` read-only downgrade intact) to read live DB policy (`bypassCache: true`) and strip inner mutation tools whose resolved per-tool mode is `deny` on `mcp`/`tools-api` while keeping queued `prepareMutation` approval for allowed writes (including inner tools set to `direct`). Add a regression test confirming an `agentRef` tool receives ceiling-clamped deployment `mutationMode` (`approval`) and continues queueing writes rather than downgrading to `read-only`.
   - Extend `api/tools/route.ts` (`?view=mcp`) additively using the shared scope helper; update `resolveToolsApiMutationMode()` in `api/tools/execute/route.ts` to cache on both `OM_MCP_MUTATION_MODE` and `OM_MCP_MAX_MUTATION_MODE` and return the ceiling-clamped deployment mode; update `cli.ts` help/flags for `--max-mutation-mode` and wire `mcp:list-tools --as-api-key` to apply the API key's tenant/org DB overrides (while `--effective` without `--as-api-key` stays ENV/CLI-only).
   - Add cross-process revocation unit tests covering every MCP transport (`http-server`, `mcp-server`, `mcp-dev-server`) and `pending-action-recheck` where an in-memory cache holds a stale `direct` entry and a DB write revokes it to `approval` or `deny` — asserting immediate block/queue with zero stale direct executions.
   - Keep the zero-override scalar-default and CLI-precedence characterization tests from Step 1 passing intact alongside new per-tool scenario tests, and run `yarn workspace @open-mercato/ai-assistant test`.

### Phase 3 — Dedicated MCP Tools UI & Settings Integration
8. **Build `/backend/config/ai-assistant/mcp-tools`:** Add `page.meta.ts`, Server Component `page.tsx`, and `McpToolsPolicyPageClient.tsx` implementing KPI posture strip, ENV baseline/ceiling alert, `SearchInput` + `SegmentedControl` (`Write | Read-only | All`), module grouping + bulk actions, per-row `SegmentedControl` (`size="sm"`), tool detail drawer, destructive confirmation dialog (`Cmd/Ctrl+Enter`, `Escape`), sticky diff save bar (`useGuardedMutation`, `surfaceRecordConflict`), and read-only view when `!canManage`.
9. **Update `McpExposureSection` & i18n:** Simplify `McpExposureSection.tsx` on `/backend/config/ai-assistant/settings` into the compact posture summary card with link to `/backend/config/ai-assistant/mcp-tools`, remove the duplicate flat `MCP Tools` accordion, add all i18n keys (`en/pl/de/es/ko`), and add component unit tests. Run `yarn generate`, `yarn i18n:check-sync`, and `yarn i18n:check-values --baseline` (updating `scripts/i18n-baseline.json` via `yarn i18n:check-values --update-baseline` if removed/modified keys such as `ai_assistant.mcp.exposure.agentTool` reduce recorded baseline debt).

### Phase 4 — Enterprise Consumers (`external-runtime` + ElevenLabs)
10. **Characterize existing `external-runtime` gate & ElevenLabs tool candidates:** Verify/pin tests in `tool-executor.external-runtime.test.ts` and `packages/enterprise-elevenlabs/src/modules/elevenlabs/__tests__/tool-route.test.ts`.
11. **Wire `externalToolGateway.ts` & ElevenLabs surfaces:** Update `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/externalToolGateway.ts` to resolve per-tool effective mode (`resolveExternalRuntimeToolMutationMode` with `{ bypassCache: true }` for every mutation call so revoking `direct` stops external-runtime writes immediately across runtime processes); update `packages/enterprise-elevenlabs/src/modules/elevenlabs/` across `lib/tool-candidates.ts`, `api/tool-candidates/route.ts`, `api/status/route.ts` (scoped tenant/org-aware `writesEnabled`), `commands/provisioning.ts` (pass scoped candidates), `lib/provisioning.ts` (`planProvisioning` checks per-tool `candidate.writeActive` when raising `write_tools_inactive`), `components/ConfigurationPanel.tsx`, and `components/ToolSelector.tsx` (per-tool write status + deep link to `/backend/config/ai-assistant/mcp-tools?q=<toolName>`). Add revocation and provisioning unit tests alongside characterization tests and run enterprise unit tests.

### Phase 5 — Integration Tests, Docs & Delta Archive
12. **Add self-contained Playwright integration tests:**
    - `TC-AI-MCP-POLICY-020-per-tool-modes.spec.ts`: API + UI flow creating per-tool override (`direct` vs `deny`), verifying `403` for `settings.manage`-only user, `409` optimistic-lock conflict, destructive confirm dialog, MCP server enforcement (one tool `direct`, another `approval`, another `deny`), immediate cross-process revocation (revoking `direct` → `approval`/`deny` via the app API immediately blocks/queues the very next call on the separate MCP server process without waiting for cache TTL), and audit log Undo restoring defaults (cleaning up fixtures in `finally`).
    - Extend `TC-ELEVENLABS-004-server-tools.spec.ts` (or add sibling spec) verifying a single `external.allowMutation` tool runs under per-tool `direct` while `OM_MCP_MUTATION_MODE=approval`, and is immediately refused after revoking `direct`.
13. **Update Compose env forwarding, docs & upgrade notes:**
    - Add `OM_MCP_MAX_MUTATION_MODE: ${OM_MCP_MAX_MUTATION_MODE:-}` to both `app` and `mcp` services in all six full-app Compose files (`docker-compose.fullapp.yml`, `docker-compose.fullapp.dev.yml`, `starters/docker/compose.fullapp.yml`, `starters/docker/compose.fullapp.dev.yml`, `packages/create-app/template/docker-compose.fullapp.yml`, `packages/create-app/template/docker-compose.fullapp.dev.yml`) and extend `scripts/__tests__/fullapp-compose-runtime-env.test.mjs` (Railway already forwards `input.env` in `packages/cli/src/lib/deploy/railway/env.ts`).
    - Update `apps/docs/docs/framework/ai-assistant/mcp.mdx` (including the tenant-scoped API key / `x-om-session-token` requirement for HTTP MCP widening overrides and process-local CLI caveat), `apps/docs/docs/enterprise/elevenlabs-voice-agents.mdx`, `apps/mercato/.env.example` + `packages/create-app/template/.env.example` (`yarn template:sync:fix`), and add `upgrade-notes/unreleased/` fragment covering `ai_assistant.mcp_policies.manage` role sync and the backward-compatible `OM_MCP_MUTATION_MODE=deny` implicit ceiling / explicit `OM_MCP_MAX_MUTATION_MODE` opt-in upgrade path.
14. **Archive the Delta:** Create `.ai/specs/capabilities/mcp-tool-write-policies.md` from `## 📝 Delta` on the implementation PR.

---

## ✅ Final Compliance Report

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/ai-assistant/AGENTS.md`
- `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`
- `packages/core/AGENTS.md` (Cross-Module Coupling, Access Control, Encryption, Privacy/Data Exit)
- `.ai/specs/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | Tenant + org scoping on every query | Compliant | Mandatory `tenant_id`, partial unique indexes for `organization_id`, strict `data-exit.ts` isolation |
| root `AGENTS.md` | Optimistic locking default ON | Compliant | `MAX(updated_at)` watermark (including tombstones) + advisory lock + `x-om-ext-optimistic-lock-expected-updated-at` (`buildUpsertOptimisticLockHeader` + `enforceCommandOptimisticLockWithGuards`) + `surfaceRecordConflict` |
| root `AGENTS.md` | Update `privacy.ts` & `data-exit.ts` for new tables | Compliant | Both explicitly specified in Data Model |
| root `AGENTS.md` | Canonical UI primitives & DS tokens | Compliant | `SegmentedControl`, `StatusBadge`, `Alert`, `EmptyState`, `useGuardedMutation`, `apiCall`, semantic tokens only |
| root `AGENTS.md` | Mirror `.env.example` & Compose into `create-app` template | Compliant | Step 13 (`yarn template:sync:fix` + all 6 full-app Compose files + `fullapp-compose-runtime-env.test.mjs`) |
| `packages/ai-assistant/AGENTS.md` | Fail-closed MCP & mutation guards | Compliant | DB failure → `deny`; implicit `'deny'` ceiling on legacy `OM_MCP_MUTATION_MODE=deny`; live DB policy recheck (`bypassCache: true`) before every mutation on every transport; `execute` refuses `approval`; `/tools/execute` remains read-only |
| `packages/core/AGENTS.md` | Cross-module decoupling | Compliant | OSS `ai_assistant` owns policy engine; enterprise consumers call exported helper only |
| `BACKWARD_COMPATIBILITY.md` | Additive-only on STABLE surfaces + Migration section | Compliant | All env/CLI/API/TS changes additive; upgrade-note fragment included |
| `.ai/qa/AGENTS.md` | Self-contained integration tests in same change | Compliant | Phase 5 covers API + UI + MCP + ElevenLabs with clean fixture teardown |

---

## Changelog

### 2026-12-23
- Initial specification drafted from codebase investigation, 5 user-confirmed product/UX decisions, and a Playwright-verified UI mockup (attached inline to spec PR `#14141`; prototype HTML omitted from the repo).

### Review — 2026-12-23
- **Reviewer:** Fresh-context independent subagent (`Spec Scope Reviewer`) + author remediation pass
- **Scope Cohesion:** **PASS** — one cohesive capability (`mcp-tool-write-policies`) with optional additive enterprise wiring; trimmed unmotivated `OM_MCP_TOOL_MUTATION_MODES` env map to Future Work.
- **Security:** Passed after remediation — fixed RBAC/replace wipe bug (switched `PUT` to merge-patch only, full tool visibility for `canManage: true`, tenant-wide authority guard on `PUT`/`DELETE`), enforced strictest ceiling (`min` rank for `--mutation-mode deny` vs `--max-mutation-mode`), scoped `confirmDestructiveDirect` to transitions into `direct`, added `envCeilingInvalid` visibility.
- **Performance & Cache:** Passed after remediation — switched to policy-namespaced tags (`ai_assistant:mcp_tool_policies:tenant:<id>` / `:org:<id>:<orgId>`) so tenant-wide invalidation clears merged org caches without evicting unrelated module caches; single-query org+null-org load; tombstone revival prevents unbounded soft-delete row growth.
- **Commands & Locking:** Passed after remediation — aligned optimistic locking to platform ISO millisecond header (`buildUpsertOptimisticLockHeader`) with tenant advisory lock, cross-scope `(org + null-org)` watermark, and superseded-write protection on `undo`.
- **Delta & Consistency:** Passed after remediation — added missing Delta scenarios (null-org inheritance, DB-unavailable fail-closed, `agentRef` inner `deny`, additive `tools?view=mcp`, destructive confirm / safe bulk), aligned all error codes (`approval_not_supported`) and response enums, clarified KPI `hiddenByExposure` exclusion, and preserved zero-override characterization tests.
- **Verdict:** Approved (ready for implementation or PR review).

### PR Review & Grounding Remediation — 2026-12-23
- **Reviewer:** `om-auto-review-pr` specification review on PR #14141 (`671bc537fe`)
- **Remediated findings (3 High/major, 2 Medium/minor):**
  1. Aligned optimistic locking to the real platform wire contract (`x-om-ext-optimistic-lock-expected-updated-at` / `OPTIMISTIC_LOCK_HEADER_NAME`, `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION`, `409` `OptimisticLockConflictBody` `code: 'optimistic_lock_conflict'`, `enforceCommandOptimisticLockWithGuards`, and additive missing-header semantics).
  2. Added conservative static classification for predicate `isDestructive` functions (`typeof tool.isDestructive === 'function'` treated as destructive for API metadata, `confirmDestructiveDirect`, UI badge, and bulk `Safe → Direct` exclusion, matching `buildMcpToolAnnotations`) and corrected the `customers.manage_deal_comment` example in §Problem Statement.
  3. Clarified `agentRef` interaction with `agent-channel-policy.ts` (preserving `2026-10-21` §3.1 global `direct`/`deny` read-only downgrade while stripping per-tool `deny` inner tools under `approval` mode) and extended `pending-action-recheck.ts` live DB `deny` re-check to non-raw `mcp`/`tools-api` pending actions.
  4. Added `http-server.ts` per-call `_sessionToken` scope re-evaluation (`isToolExposed` + `explicitDirectOnly` against `effectiveContext`) and `cli.ts` `mcp:list-tools --as-api-key` DB override parity in Step 7.
  5. Corrected `hiddenReason` response type reference to `McpToolHiddenReason | 'agent_unavailable' | null`.

### PR Review Remediation (Maintainer Review) — 2026-12-23
- **Reviewer:** `@haxiorz` (`PRR_kwDOPtV_vM8AAAABghJJyw` on PR #14141 at `76737760e8`)
- **Remediated findings (1 blocker, 1 major):**
  1. **[blocker] Legacy `OM_MCP_MUTATION_MODE=deny` upgrade lock:** Treated `OM_MCP_MUTATION_MODE=deny` (when neither `OM_MCP_MAX_MUTATION_MODE` nor CLI `--max-mutation-mode` / `--mutation-mode` is set) as an implicit hard `'deny'` ceiling (`maxMutationModeSource: 'env_deny_implicit'`) so existing write-prohibited deployments stay locked to read-only across upgrades; operators explicitly opting into deny-by-default with per-tool overrides set `OM_MCP_MAX_MUTATION_MODE=approval|direct` (while CLI `--mutation-mode deny` remains an unconditional sidecar lock). Added Delta scenarios, API/UI/upgrade-note coverage, and unit tests.
  2. **[major] Immediate cross-process revocation before mutation execution:** Required live PostgreSQL policy recheck (`bypassCache: true` / `loadToolPolicyLive`) right before executing any `isMutation: true` tool across every transport (`mcp:serve-http`, `mcp:serve`, `mcp:dev`, `external-runtime` / `externalToolGateway`, `agent-tools`, and `pending-action-recheck`), restricting the 30 s DI cache strictly to discovery/listing reads so revoking `direct` stops direct execution immediately across runtime processes even under local in-memory cache. Added Delta scenario, edge case, updated Risks table, and cross-process revocation unit + integration test coverage.
- **Pre-Implementation Audit Remediation (2026-12-23, Rounds 1–4 + Platform Hardening):** Resolved all verified audit findings across Rounds 1–4 and platform-helper verification: wrapped all DI cache reads/writes/invalidations in `runWithCacheTenant(tenantId, ...)` for cross-process Redis prefix parity; replaced raw `pg_advisory_xact_lock` with `acquireAdvisoryXactLock`/`withAdvisoryXactLock`; switched write routes to `runRouteMutationGuards` (+ `afterSuccessCallbacks`); required `em.fork({ clear: true })` on live policy reads in long-lived MCP servers; required `{ skipLog: true }` in `buildLog()` for no-op writes; added `useOrganizationScopeVersion()` to UI TanStack Query keys and `yarn i18n:check-values --baseline` (`scripts/i18n-baseline.json`) to Step 9; added `atomicReplay: true` + `authorizeReplay` + explicit `undo`/`redo` reusing `ctx.transactionalEm`, `extractUndoPayload(logEntry).scope` verification, `resolveOperationLookupScope(ctx).organizationId === null` (`@open-mercato/shared/lib/commands/operation-recovery`) guard for tenant-wide redo, operation-specific staleness checks (`afterOverrides` on undo vs `beforeOverrides` on redo), `getTransactionLifetime(em)` + `outcome === 'committed'` post-commit `onTransactionLifetimeComplete` invalidation/events, and monotonic `nextUpdatedAt`; forwarded `OM_MCP_MAX_MUTATION_MODE` across all 6 full-app Compose files with blank-as-unset parsing and test coverage; locked Option B preserving strict `tools/list == callable set` on HTTP MCP and documenting tenant-scoped key / `x-om-session-token` for widening overrides; added remaining ElevenLabs consumers (`api/status`, `ConfigurationPanel`, `commands/provisioning`, `lib/provisioning`); preserved mode-pair CLI override precedence while failing closed on either invalid ceiling; hardened shared scope resolution (`resolveFeatureCheckContext` + explicit `isAllOrganizationsSelection` detection to block dispatcher-narrowing bypass on `om_selected_org=__all__`, missing-tenant `400`, `403`/`422` guards, `resolveFeatureOrganizationAccess(...).unrestricted`, UI scope display, and reuse in `GET /api/ai_assistant/tools?view=mcp`); keyed `pending-action-recheck.ts` live reads on `action.{tenantId,organizationId}`; required ceiling-clamped deployment `mutationMode` for non-mutation/`agentRef` tools (including `resolveToolsApiMutationMode`) and preserved `explicitDirectOnly`; documented process-local CLI boundary and narrowed HTTP source enums; added ceiling/override observability to `/health` (without tenant data), `describeMcpExposureConfig`, and startup logs; added `## 📝 Overview`, moved `pageOrder` to `434`, and specified explicit `data-exit.ts` `allowFields`.
