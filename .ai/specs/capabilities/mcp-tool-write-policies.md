# Capability: mcp-tool-write-policies

Tenant- and organization-scoped per-tool MCP mutation write policies (`deny | approval | direct`) with fail-closed server ceilings, audited undoable updates, immediate cross-process live enforcement, and a dedicated MCP Tools backoffice UI.

## Requirement: Per-tool MCP mutation mode overrides
The system SHALL store optional per-tool mutation mode overrides (`deny | approval | direct`) scoped to `(tenant_id, organization_id)` and resolve each mutation tool's effective mode independently from the deployment default (`OM_MCP_MUTATION_MODE`).

### Scenario: Single tool set to direct while deployment default remains approval
- WHEN `OM_MCP_MUTATION_MODE` is `approval` (or unset) and tenant A stores override `staff.start_timer = direct`
- THEN `staff.start_timer` executes directly over MCP without creating an `AiPendingAction`, while `catalog.update_product` (no override) continues to queue a pending action for approval and tenant B remains unaffected.

### Scenario: Newly installed module tool inherits deployment default
- WHEN a new module registers a mutation tool with no override row in `ai_mcp_tool_policies`
- THEN its effective mode resolves to the deployment default (`OM_MCP_MUTATION_MODE`, fallback `approval`) without manual configuration.

### Scenario: Tool code-level approval refusal is preserved
- WHEN a tool declares `mcp.approvalMode = 'refuse'` (such as Code Mode `execute`)
- THEN `PUT /api/ai_assistant/mcp-policies` rejects setting that tool to `approval` with `400 approval_not_supported`, and when the deployment default is `approval` with no override, the tool resolves to `deny` (hidden from `tools/list` and refused at call time).

### Scenario: Organization scope inherits tenant-wide override
- WHEN tenant A has a tenant-wide override (`organization_id = null`) setting `staff.start_timer = direct` and org 1 has no org-scoped override for that tool
- THEN org 1 resolves `staff.start_timer` to `direct` (`mutationModeSource: 'tenant_override'`), and an org-scoped override in org 1 (`deny`) takes precedence over the tenant-wide row without affecting org 2.

### Scenario: Destructive confirmation gate and safe bulk action
- WHEN an administrator transitions an `isDestructive` (boolean `true` OR predicate function `typeof tool.isDestructive === 'function'`, matching `buildMcpToolAnnotations` conservative semantics) or `explicitDirectOnly` tool from non-`direct` to `direct`
- THEN `PUT /api/ai_assistant/mcp-policies` requires the tool name in `confirmDestructiveDirect` (failing with `400 destructive_confirmation_required` otherwise), whereas saving unrelated tools while an existing destructive `direct` override remains unchanged does not re-require confirmation; module bulk action `Safe → Direct` skips all statically destructive (`true` or predicate) tools.

Source: .ai/specs/2026-12-23-mcp-per-tool-mutation-modes.md

## Requirement: Optional server-side mutation ceiling and fail-closed `deny` upgrade lock
The system SHALL enforce explicit `OM_MCP_MAX_MUTATION_MODE` / CLI `--max-mutation-mode`, unconditional CLI `--mutation-mode deny`, and implicit env `OM_MCP_MUTATION_MODE=deny` (when no explicit ceiling is configured) as a fail-closed upper bound (`deny < approval < direct`) that tenant DB overrides cannot exceed.

### Scenario: Existing `OM_MCP_MUTATION_MODE=deny` deployment upgrades safely without activating writes
- WHEN an existing deployment runs with `OM_MCP_MUTATION_MODE=deny` and neither `OM_MCP_MAX_MUTATION_MODE` nor CLI `--max-mutation-mode` / `--mutation-mode` is set, and a tenant has or attempts to save a per-tool override (`approval` or `direct`)
- THEN `resolveMcpExposureConfig` derives an implicit `'deny'` ceiling (`maxMutationMode: 'deny'`, `maxMutationModeSource: 'env_deny_implicit'`), `resolveToolMutationMode` clamps every mutation tool to `'deny'` (zero writes activated), `PUT /api/ai_assistant/mcp-policies` rejects overrides above `'deny'` with `400 exceeds_env_ceiling`, and the UI displays an alert explaining that `OM_MCP_MUTATION_MODE=deny` locks writes to `deny` until the operator explicitly sets `OM_MCP_MAX_MUTATION_MODE` or changes `OM_MCP_MUTATION_MODE`.

### Scenario: Operator explicitly opts into deny-by-default with per-tool overrides
- WHEN an operator sets both `OM_MCP_MUTATION_MODE=deny` AND `OM_MCP_MAX_MUTATION_MODE=approval` (or `direct`)
- THEN unconfigured mutation tools default to `'deny'`, while tenant/org per-tool overrides up to `OM_MCP_MAX_MUTATION_MODE` take effect normally (still capped by that explicit ceiling; CLI `--mutation-mode deny` on a dedicated read-only sidecar still unconditionally locks that process to `'deny'`).

### Scenario: Ceiling caps stored direct override without deleting it
- WHEN a tenant has `staff.start_timer = direct` stored in PostgreSQL and the MCP server runs with `OM_MCP_MAX_MUTATION_MODE=approval`
- THEN `resolveToolMutationMode` resolves `staff.start_timer` to `approval` (queuing writes instead of running directly), `GET /api/ai_assistant/mcp-policies` reports both the stored override (`direct`) and the capped effective mode (`approval`), and the UI disables selecting `direct` with a ceiling notice.

### Scenario: Invalid mode or ceiling refuses server startup and fails closed
- WHEN `OM_MCP_MUTATION_MODE` (without a valid CLI `--mutation-mode` override), `--mutation-mode`, `OM_MCP_MAX_MUTATION_MODE`, or `--max-mutation-mode` contains an unrecognized non-blank value
- THEN MCP server startup (`assertValidMcpExposureConfig`) throws and refuses to start, and non-server readers (API/UI/recheck) fail closed with `envCeiling: 'deny'` and `envCeilingInvalid: true` (even if another ceiling flag/env is permissive) so the UI surfaces an explicit configuration-error alert rather than silently masquerading as a normal ceiling; a valid CLI `--mutation-mode` continues to override an invalid `OM_MCP_MUTATION_MODE` (preserving existing CLI precedence), while either invalid ceiling value always fails closed and blank/whitespace env strings parse as unset.

### Scenario: Policy database unavailable during MCP call fails closed
- WHEN PostgreSQL is unreachable while loading tenant overrides during `tools/list` or `tools/call`
- THEN mutation tools fail closed to `deny` (hidden/refused) and a structured error + `reportError` telemetry event is emitted, while read-only tools continue to function.

Source: .ai/specs/2026-12-23-mcp-per-tool-mutation-modes.md

## Requirement: Dedicated permission and audited undoable policy writes
The system SHALL gate per-tool MCP mutation-policy edits behind `ai_assistant.mcp_policies.manage` (depending on `ai_assistant.view`), enforce optimistic locking via the platform header `x-om-ext-optimistic-lock-expected-updated-at` (`OPTIMISTIC_LOCK_HEADER_NAME` / `buildUpsertOptimisticLockHeader` + `enforceCommandOptimisticLockWithGuards`), and persist writes through a Command Bus command supporting audit logs and undo.

### Scenario: AI settings admin without mcp_policies.manage gets read-only access
- WHEN a user holds `ai_assistant.settings.manage` and `ai_assistant.view` but NOT `ai_assistant.mcp_policies.manage`
- THEN `GET /api/ai_assistant/mcp-policies` returns `200` with `canManage: false`, the MCP Tools page renders read-only controls with a notice, and `PUT`/`DELETE /api/ai_assistant/mcp-policies` returns `403`.

### Scenario: Concurrent policy edits return 409 optimistic_lock_conflict
- WHEN two authorized administrators load `/backend/config/ai-assistant/mcp-tools`, admin 1 saves an override, and admin 2 submits with the stale `x-om-ext-optimistic-lock-expected-updated-at` version (or `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION` against a newly created scope)
- THEN the server returns `409` (`OptimisticLockConflictBody` with `code: 'optimistic_lock_conflict'`) without overwriting admin 1's changes, and the UI surfaces a conflict prompt via `surfaceRecordConflict`.

### Scenario: Policy save is audited and undoable
- WHEN an administrator saves per-tool overrides via `PUT /api/ai_assistant/mcp-policies`
- THEN an `action_logs` entry is recorded for command `ai_assistant.mcp_tool_policy.save` containing before/after snapshots, and executing Undo restores the exact previous override set and invalidates the policy cache.

### Scenario: Undo and redo recheck permission, tenant-wide authority, and server ceiling
- WHEN a caller invokes `POST /api/audit_logs/audit-logs/actions/undo` or `/redo` on an `ai_assistant.mcp_tool_policy.save` entry without `ai_assistant.mcp_policies.manage` in the entry's `(tenantId, organizationId)` scope (or without unrestricted tenant-wide authority when the entry's `organizationId` is `null`), OR when the target override set to be restored/replayed exceeds the current `envCeiling`
- THEN `authorizeReplay` rejects unauthorized replay with `403` (even if the caller holds `audit_logs.undo_tenant` / `audit_logs.redo_tenant`), and ceiling-violating replay fails closed with `400 exceeds_env_ceiling` without modifying policy rows.

Source: .ai/specs/2026-12-23-mcp-per-tool-mutation-modes.md

## Requirement: MCP server exposure and tool execution mutation gate
The system SHALL evaluate MCP tool visibility (`tools/list`), call-time gating (`executeTool`), and pending-action confirmation re-checks (`checkRawToolExposure`) using the tool's resolved effective mutation mode for the authenticated `(tenantId, organizationId)` scope rather than a single process-wide scalar mode.

### Scenario: Per-tool deny hides only that tool in tools/list and refuses calls
- WHEN tenant A sets `catalog.bulk_update_products = deny` while `OM_MCP_MUTATION_MODE=approval`
- THEN `tools/list` on `mcp:serve-http`, `mcp:serve`, and `mcp:dev` omits `catalog.bulk_update_products` for tenant A, keeps other mutation tools visible, and a direct `tools/call` for `catalog.bulk_update_products` fails with `NOT_FOUND` (audited as `denied`).

### Scenario: Pending-action confirm honors live DB policy
- WHEN a pending action for `catalog.update_product` was queued under `approval` (either as a raw MCP tool call or by an `agentRef` agent on `mcp`/`tools-api`) and an admin subsequently sets `catalog.update_product = deny` before confirmation
- THEN `POST /api/ai_assistant/ai/actions/:id/confirm` re-reads the live DB policy (bypassing cache) and refuses confirmation with `403 tool_not_exposed`.

### Scenario: Revoking direct mode blocks or queues immediately across runtime processes on any transport
- WHEN an administrator revokes a tool's override from `direct` to `approval` or `deny` via `PUT`/`DELETE /api/ai_assistant/mcp-policies` (or Undo) while another runtime process (`mcp:serve-http`, `mcp:serve`, `mcp:dev`, or `external-runtime` / `agent_orchestrator`) still holds a cached `direct` policy entry — including under local in-memory cache with no cross-process invalidation
- THEN the very next mutation execution (`tools/call` on any MCP transport or `externalToolGateway` on `external-runtime`) bypasses the policy cache (`bypassCache: true`), reads the committed PostgreSQL state before invoking the tool handler, and immediately refuses (`deny`) or queues for approval (`approval`) with zero stale `direct` executions.

### Scenario: Agent-as-tool inner mutation tools respect per-tool deny
- WHEN an agent tool (`agentRef`) runs on `mcp` or `tools-api` in deployment `approval` mode (where `agent-channel-policy.ts` lifts the `read-only` channel downgrade per `2026-10-21` §3.1) and one of its `allowedTools` has an effective per-tool mode of `deny`
- THEN `resolveAiAgentTools` strips that inner mutation tool, while non-denied mutation tools (including tools overridden to `direct` for raw MCP/`external-runtime`) continue to queue via `prepareMutation` (never running unattended `direct` from an agent tool); under deployment `direct` or `deny` mode, `agent-channel-policy.ts` keeps its existing `read-only` downgrade unchanged.

### Scenario: Exposure view endpoint reflects per-tool overrides additively
- WHEN a caller requests `GET /api/ai_assistant/tools?view=mcp`
- THEN the response preserves all existing fields (`mutationMode`, `allowlist`, `denylist`, `agentToolsEnabled`, `tools[]`), reflects per-tool overrides in each tool's `exposed` and `hiddenReason`, and includes additive `envCeiling`, `effectiveMutationMode`, `mutationModeSource`, `isDestructive`, and `externalWriteEligible`.

Source: .ai/specs/2026-12-23-mcp-per-tool-mutation-modes.md

## Requirement: External runtime write gate and ElevenLabs tool availability
The system SHALL permit writes on the `external-runtime` channel for a tool with `external.expose === true`, `external.allowMutation === true`, and non-destructive input whenever that tool's live DB-verified effective mutation mode (`bypassCache: true`) is explicitly `direct` (either via a per-tool DB override or explicit `OM_MCP_MUTATION_MODE=direct`, subject to server ceiling), without requiring global `direct` mode.

### Scenario: Voice booking tool runs directly while other MCP writes stay on approval
- WHEN `OM_MCP_MUTATION_MODE=approval` and tenant A sets `waitlist_example.book_offered_slot = direct`
- THEN `externalToolGateway` allows `waitlist_example.book_offered_slot` to execute on `external-runtime` (`explicitDirectMode: true` for that tool), `GET /api/elevenlabs/tool-candidates` reports `writeActive: true` for that tool and `writeActive: false` for other mutation tools, `GET /api/elevenlabs/status` reports tenant/org-scoped `writesEnabled: true` for tenant A (and `false` for tenant B), `ConfigurationPanel` reflects that scoped status, `planProvisioning` raises `write_tools_inactive` only for selected mutation tools whose per-tool `writeActive` is `false`, and `ToolSelector` renders per-tool write status with a link to `/backend/config/ai-assistant/mcp-tools`.

Source: .ai/specs/2026-12-23-mcp-per-tool-mutation-modes.md

## Requirement: AI Assistant Settings MCP exposure UI
The system SHALL move the full MCP tool exposure & write-policy interface to `/backend/config/ai-assistant/mcp-tools` and display a compact read-only summary card with a link on `/backend/config/ai-assistant/settings`.

### Scenario: Operator navigates from AI Settings to MCP Tools
- WHEN an operator opens `/backend/config/ai-assistant/settings`
- THEN `Connections` and `Developer Tools` remain intact, and the MCP exposure section shows counts (`Direct`, `Approval`, `Deny`, `Read-only`), the ENV default, and a button linking to `/backend/config/ai-assistant/mcp-tools`.

Source: .ai/specs/2026-12-23-mcp-per-tool-mutation-modes.md
