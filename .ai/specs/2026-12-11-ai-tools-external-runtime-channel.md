# AI tools: external runtime channel

**Status**: Implemented (Phases 1 and 2), not yet deployed
**Scope**: OSS (`packages/shared`, `packages/ai-assistant`, access-log labels in `packages/core` `audit_logs`)
**Date**: 2026-12-11

Related:
- [`2026-12-11-workflows-invoke-agent-deferred-outcome.md`](2026-12-11-workflows-invoke-agent-deferred-outcome.md) - sibling OSS prerequisite.
- `2026-10-21-mcp-tool-exposure-parity-and-audit` - the `mcp` / `tools-api` channels, mutation modes and audit this spec extends.
- Enterprise consumer: `enterprise/2026-12-10-elevenlabs-voice-agents-integration.md` (Part B).

## TLDR

Adds a fourth tool execution channel, `external-runtime`, for tools that a third-party agent runtime calls
during a live session (for example a voice agent calling "find a free slot" mid-call). The runtime is hosted
outside Open Mercato, so the default is closed: a tool is callable on this channel only when its definition
opts in through a new `external` field. Write tools need a second opt-in and an explicitly configured
`direct` mutation mode; otherwise writes are refused, because a live call cannot wait for a human. The
channel carries a server-built `externalScope`, and the executor itself pins a tool's record-id argument to
the conversation's subject, so scoping does not depend on each handler.

No database change, no new route, no new dependency.

## Overview

`executeTool` (`ai-assistant/lib/tool-executor.ts`) already serves three channels: `agent` (in-process),
`mcp` and `tools-api`. Each has a gate: exposure (`mcp.expose`), ACL (`requiredFeatures`), input validation,
the mutation gate (`OM_MCP_MUTATION_MODE`) and a rate limit for expensive tools. An external agent runtime is
a different trust situation from both MCP and the in-process agent:

- The caller is a provider (ElevenLabs, later others), not a user or an API key holder. The orchestrator
  calling `executeTool` binds the principal and the tenant from its own stored run.
- The tool list is fixed per binding by an administrator and provisioned into the provider, so exposure
  must be explicit per tool, not "exposed unless hidden" as for MCP.
- The call happens inside a conversation with a latency budget of a few seconds. A pending action that
  waits for approval is not a usable result.

## Problem statement

1. There is no way to mark a tool as safe for a third-party runtime. Reusing `mcp.expose` would expose every
   MCP tool by default, which is the wrong default for a provider that executes on prompts from the public.
2. `McpToolContext.channel` and `ToolExecutionChannel` are closed unions of the three existing channels.
3. Handlers have no server-trusted place to read "which record is this conversation about". Taking a
   customer id from tool arguments lets the remote model act on any record the principal can see.
4. The mutation gate either runs writes (`direct`) or queues/refuses them per channel. The `approval`
   queueing path is wrong for a live call.
5. The provisioning UI needs the list of externally callable tools with JSON Schemas and descriptions.

## Proposed solution

### Tool definition opt-in (`packages/shared/src/lib/ai/tool-types.ts`)

```ts
export interface AiToolExternalOptions {
  /** Must be true for the tool to be callable on the external-runtime channel. Default false. */
  expose: boolean
  /** Required in addition to `isMutation` for a write tool to run on the channel. Default false. */
  allowMutation?: boolean
  /** Caller-facing description used when the tool is provisioned in the remote runtime. */
  description?: string
  /** Latency budget hint for the caller, in milliseconds. Default 3000, max 30000. */
  timeoutMs?: number
  /**
   * Name of the top-level argument that addresses the conversation's subject record. The executor fills it
   * from `externalScope.subject.id` when absent and refuses a call whose value differs.
   */
  subjectArg?: string
  /** Optional entity type the executor requires for a pinned subject. */
  subjectEntityType?: string
  /** Explicit declaration that the tool addresses no subject record (e.g. "list free slots"). */
  subjectFree?: boolean
}

export interface AiToolExternalScope {
  /** The orchestrator run the call belongs to. */
  runId: string
  /** Runtime key, e.g. 'elevenlabs'. */
  runtimeKey: string
  /** The record the conversation is about, set by the server from the stored run. */
  subject?: { entityType: string; id: string }
}

interface AiToolDefinition {
  // existing fields unchanged
  external?: AiToolExternalOptions
}

interface McpToolContext {
  // existing fields unchanged
  channel?: 'agent' | 'mcp' | 'tools-api' | 'external-runtime'
  externalScope?: AiToolExternalScope
}
```

A tool is externally exposed only when `external.expose === true` **and** it declares exactly one of
`subjectArg` or `subjectFree`. Declaring neither (or both) keeps it hidden, and the module registry logs a
warning at load. A tool with `agentRef` (a synthesized agent-as-tool) is never externally exposed in v1: it is
expensive and would let a remote runtime start nested agent runs. A tool whose `isDestructive` is `true` (or
returns `true` for the input) is refused on the channel.

### Executor (`packages/ai-assistant/src/modules/ai_assistant/lib/tool-executor.ts`)

`ToolExecutionChannel` gains `'external-runtime'`. `ExecuteToolOptions` gains `externalScope?:
AiToolExternalScope`, copied into the handler context by `buildHandlerContext`. Callers MUST set it from
server state only.

Gate order for `channel: 'external-runtime'` (other channels unchanged):

| Step | Rule | Result on failure |
|------|------|-------------------|
| 1. Lookup | tool exists | `NOT_FOUND` |
| 2. Exposure | `external.expose === true`, exactly one of `subjectArg` / `subjectFree`, no `agentRef` | `NOT_EXPOSED` (new) |
| 3. ACL | `requiredFeatures` against the bound principal | `UNAUTHORIZED` |
| 4. Subject pin | With `subjectArg`, require a subject in scope and a matching entity type when `subjectEntityType` is declared. Fill the missing argument from the scoped ID and refuse a different ID. | `SUBJECT_MISMATCH` (new) |
| 5. Validation | `inputSchema` on the pinned arguments | `VALIDATION_ERROR` |
| 6. Write opt-in | `isMutation` requires `external.allowMutation === true`; `isDestructive` refused | `MUTATION_NOT_ALLOWED` (new) |
| 7. Mutation mode | writes run only when `mutationMode === 'direct'` **and** direct mode was configured explicitly (`explicitDirectMode`); an absent mode means `deny`; `deny` and `approval` refuse, never queue | `MUTATION_REQUIRES_APPROVAL` |
| 8. Rate limit | same expensive-tool limiter as `mcp` / `tools-api` (in practice only `search`) | `RATE_LIMITED` / `RATE_LIMIT_UNAVAILABLE` |

`ExecuteToolOptions` gains `explicitDirectMode?: boolean`, which callers take from `resolveMcpExposureConfig`.
That makes the channel stricter than MCP by default: the platform default `direct` is not enough, an operator
has to set `OM_MCP_MUTATION_MODE=direct` on purpose. Per-run call budgets (how many tool calls one
conversation may make) are the caller's job, because only the caller knows the run; the enterprise gateway
enforces them per binding.

The `external-runtime` channel is not a value of `AiPendingActionChannel`; `prepareRawToolMutation` is never
called for it. `mcp.approvalMode` and `mcp.explicitDirectOnly` do not apply: the channel's own rules above
are stricter. `executeTool` does not enforce `timeoutMs`: a running handler cannot be cancelled safely, so the
caller decides how long to wait and reports a late result as a timeout to the remote runtime.

### Discovery (`packages/ai-assistant/src/modules/ai_assistant/lib/external-runtime-tools.ts`)

```ts
export type ExternalRuntimeToolDescriptor = {
  name: string
  displayName: string
  description: string              // external.description ?? description
  isMutation: boolean
  mutationAllowed: boolean         // isMutation && external.allowMutation === true
  requiredFeatures: string[]
  timeoutMs: number
  subjectArg: string | null        // null means subjectFree
  inputJsonSchema: Record<string, unknown>   // subjectArg removed: the remote model never supplies it
}

export async function listExternalRuntimeTools(filter?: {
  userFeatures?: string[]
  isSuperAdmin?: boolean
}): Promise<ExternalRuntimeToolDescriptor[]>
```

Awaits `loadAllModuleTools()`, then reads the tool registry and keeps the tools that pass step 2. With a filter it also drops tools whose
`requiredFeatures` the principal lacks (wildcard-aware, through `hasRequiredFeatures`). JSON Schemas use the
same conversion as the MCP `tools/list` handler (`z.toJSONSchema(schema, { unrepresentable: 'any' })`).

### Audit (`packages/ai-assistant/src/modules/ai_assistant/lib/mcp-audit.ts`)

`McpAuditChannel` gains `'external-runtime'` and `McpAuditPrincipal` gains `'external_runtime'`.
`ERROR_CODE_OUTCOMES` maps `NOT_EXPOSED` and `SUBJECT_MISMATCH` to `denied`, and `MUTATION_NOT_ALLOWED` to
`mutation_denied`. `executeTool` still does not write audit rows; the caller records one row per execution with
`recordMcpToolCall({ channel: 'external-runtime', principal: 'external_runtime', agentRunId: runId, ... })`, so
rows land in the same access log, under the same retention policy, with localized channel and principal labels.

## Architecture

```
external runtime ──HTTP──▶ provider package route (verifies secret, finds conversation)
                                    │ binds tenant, org, principal, externalScope from stored run
                                    ▼
                   orchestrator gateway (enterprise) ── per-binding allow-list, idempotency, timeout
                                    │
                                    ▼
          executeTool(name, args, ctx, { channel: 'external-runtime', mutationMode, externalScope })
          lookup → external.expose → ACL → zod → allowMutation → mutation mode → rate limit → handler
                                    │
                                    ▼
                      recordMcpToolCall({ channel: 'external-runtime' })
```

Nothing in OSS exposes the channel over HTTP. Only server code that has already authenticated the remote
runtime can call it.

## Data models

None. No entity, no migration.

## API contracts

No HTTP route changes. TypeScript contract changes, all additive:

| Surface | Change |
|---------|--------|
| `AiToolDefinition` | optional `external?: AiToolExternalOptions` |
| `McpToolContext` | `channel` union gains `'external-runtime'`; optional `externalScope` |
| `AiToolExternalOptions` | `subjectArg`, `subjectEntityType`, `subjectFree` |
| `ToolExecutionChannel`, `ExecuteToolOptions` | new channel value; optional `externalScope`, `explicitDirectMode` |
| `ToolExecutionResult.errorCode` | gains `NOT_EXPOSED`, `MUTATION_NOT_ALLOWED`, `SUBJECT_MISMATCH` |
| `McpAuditChannel`, `McpAuditPrincipal`, outcome map | `'external-runtime'`, `'external_runtime'`, three new codes |
| new export | `listExternalRuntimeTools`, `ExternalRuntimeToolDescriptor`, `AiToolExternalOptions`, `AiToolExternalScope` |

## Handler guidance (documented in `apps/docs/docs/framework/ai-assistant`)

- Declare `subjectArg` for the argument that names the record the conversation is about; the executor pins
  it. Declare `subjectFree` only for tools that address no specific record. A tool that takes any other record
  id (for example a related order) MUST check it against `context.externalScope.subject` itself; the opt-in
  review checklist calls this out.
- Set `subjectEntityType` alongside `subjectArg` when the tool addresses a specific entity type. The executor
  compares it with the server-resolved subject before filling or validating the argument. Existing tool
  definitions without this optional field retain ID-only pinning.
- Return small, speakable results. The remote model reads them aloud.
- Mark a tool `external.allowMutation` only when it is idempotent or keyed by the caller's idempotency key.

## Migration and backward compatibility

- Every change is an optional field or a widened union. Existing tools are not externally callable, because
  the default is closed.
- Widening `McpToolContext.channel` can break third-party code that switches exhaustively over it. A repo
  search finds no exhaustive switch; the in-repo checks compare against specific values. An upgrade-note fragment
  says: treat an unknown channel like a non-agent channel.
- No new contract is frozen beyond the exports listed above.

## Implementation plan

### Phase 1 - Types and gate
1. Add `AiToolExternalOptions`, `AiToolExternalScope`, `external`, the channel value and `externalScope` to
   `tool-types.ts`; re-export from `ai-assistant` types.
2. Extend `ToolExecutionChannel`, `ExecuteToolOptions`, `ToolExecutionResult.errorCode`; implement exposure,
   subject pin, write opt-in, `isDestructive` refusal and the explicit-direct-only mutation rule; include the
   channel in the expensive-tool rate limit; copy `externalScope` in `buildHandlerContext`; registry warning for
   exposed tools without `subjectArg`/`subjectFree`.
3. Unit tests: the gate matrix (exposed/not, missing subject declaration, `agentRef`, subject absent/equal/
   different/no scope subject, read/write, `allowMutation`, `isDestructive`, absent mode → deny, `direct` with
   and without `explicitDirectMode`, `deny`, `approval`), `externalScope` reaches the handler, other channels
   unchanged.

### Phase 2 - Discovery and audit
1. `listExternalRuntimeTools` (async) with feature filtering, `subjectArg` removed from the schema; unit tests
   with wildcard features.
2. Audit channel, principal and outcome mapping; i18n labels in the access log (all locales); unit test of
   `buildMcpAuditAccessLogInput`.
3. Docs page section and upgrade-note fragment (`upgrade-notes/unreleased/`).

## Testing strategy

| Level | Coverage |
|-------|----------|
| Unit | gate matrix; rate limit applies; `externalScope` propagation; descriptor filtering and schema |
| Integration | none new: no HTTP surface. Regression: the `POST /api/ai_assistant/tools/execute` route cannot select `external-runtime` (the channel is set by the server, not by the body) |
| Enterprise | end-to-end through the orchestrator gateway, in the enterprise spec |

## Risks and impact review

| Risk | Severity | Area | Mitigation | Residual |
|------|----------|------|------------|----------|
| A write tool runs on a prompt from the public | High | data integrity | two opt-ins (`external.expose`, `external.allowMutation`), `isDestructive` refused, writes only with explicitly configured `direct` mode, per-binding allow-list in the caller | Medium: an allowed write is still model-driven |
| Remote model addresses another record | High | tenant data | executor pins `subjectArg` to the scope subject; exposure requires a subject declaration | Low for the subject argument; Medium for secondary record ids, which stay a handler check |
| Caller sets `externalScope` from request data | High | scope | documented MUST; the only caller is the enterprise gateway, which reads it from the stored run | Low |
| Third-party exhaustive switch over `channel` breaks at compile time | Low | BC | upgrade-note fragment | Low |
| Remote runtime floods a tool | Medium | load | the shared limiter covers only `search`; per-run call budgets and concurrency limits are enforced by the caller (enterprise gateway) | Medium without a caller-side budget |

## Final compliance report

| Check | Result |
|-------|--------|
| Additive-only contract changes, BC section present | Pass |
| No cross-module ORM relations, no DB change | Pass |
| Tenant scope comes from server state only | Pass |
| Mutation guard not bypassed (mode still honoured, stricter for the channel) | Pass |
| Audit through the existing MCP access log | Pass |
| i18n for new user-facing label | Pass (planned in Phase 2) |
| Integration coverage for affected API paths | Pass (regression on tools-api route) |

## Changelog

### 2026-12-11 - Initial spec
- Split out of the ElevenLabs enterprise spec (Part B) as a provider-neutral OSS prerequisite.
- Closed-by-default `external` opt-in, `external-runtime` channel, refuse-only writes outside `direct` mode,
  `externalScope`, discovery helper and audit channel.
- Fresh-context review applied:
  - subject pinning in the executor (`subjectArg` / `subjectFree`);
  - writes only with an explicitly configured `direct` mode, absent mode means `deny`, `isDestructive` refused;
  - honest rate-limit scope, with per-run budgets left to the caller;
  - audit principal and outcome mapping;
  - async discovery.

### 2026-12-11 - Implementation (Phases 1 and 2)
- Implemented as specified. Deviations, each the option closest to the spec's intent:
  - Pure exposure helpers live in `lib/external-runtime-exposure.ts` (used by the executor, the registry warning and
    discovery) so `tool-registry.ts` does not import `tool-loader.ts` (import cycle).
  - The access log rendered `channel` / `principal` as raw values; no localized labels existed. Added
    `ai_assistant.audit.resources.mcp_tool_call.context.{channel,principal}.<value>` keys (all channels and principals,
    5 locales) and `formatAccessContextValue` in `audit_logs` (details dialog), following the existing
    `<module>.audit.resources.<entity>` convention; unknown values fall back to the raw value.
  - `UPGRADE_NOTES.md` is not edited in feature PRs (CI rule); the note is the fragment
    `upgrade-notes/unreleased/2026-12-11-ai-tools-external-runtime-channel.md`.
  - `isDestructive` is evaluated for every exposed tool on the channel; a throwing predicate counts as destructive.
  - Subject pin refuses non-object arguments with `SUBJECT_MISMATCH`.
  - `externalScope` reaches the handler only on `external-runtime`; a context-supplied scope is dropped there and
    other channels are untouched.
  - Defense in depth: `defineAgentTool` handlers refuse `context.channel === 'external-runtime'` with
    `AGENT_POLICY_DENIED` / `execution_mode_not_supported` (needed after widening the channel union).
  - Route regression is a unit test on `POST /api/ai_assistant/tools/execute` (body `channel`/`externalScope`/
    `explicitDirectMode` are ignored), not a Playwright test.

## Implementation Status

| Phase | Status | Date | Notes |
|-------|--------|------|-------|
| Phase 1 - Types and gate | Done | 2026-12-11 | Types, executor gate (8 steps), registry warning, gate-matrix unit tests |
| Phase 2 - Discovery and audit | Done | 2026-12-11 | `listExternalRuntimeTools`, audit channel/principal/outcomes, i18n labels, docs (`mcp.mdx`), upgrade-note fragment |

### Detailed Progress
- [x] 1.1 `AiToolExternalOptions`, `AiToolExternalScope`, `external`, channel value, `externalScope` (shared `tool-types.ts`, re-exported from `ai-assistant` types)
- [x] 1.2 Executor: `ToolExecutionChannel`, `ExecuteToolOptions.externalScope` / `explicitDirectMode`, new error codes, gate order, rate limit, handler context, registry warning
- [x] 1.3 Unit tests: `lib/__tests__/tool-executor.external-runtime.test.ts`
- [x] 2.1 `lib/external-runtime-tools.ts` + `lib/__tests__/external-runtime-tools.test.ts`
- [x] 2.2 `mcp-audit.ts` channel, principal, outcome map; i18n; `mcp-audit.test.ts`, audit_logs display tests
- [x] 2.3 Docs section in `apps/docs/docs/framework/ai-assistant/mcp.mdx`, upgrade-note fragment
