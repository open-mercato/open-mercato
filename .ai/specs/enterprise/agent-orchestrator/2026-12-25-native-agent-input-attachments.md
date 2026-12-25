# Native Agent Input Attachments

Status: Ready
Depends on: PR #14316 (OpenCode removal — hard precondition for Phase 2; Phase 1 may land ahead of it)
Extends: .ai/specs/enterprise/agent-orchestrator/2026-07-07-lightweight-agent-runtime.md
Extends: .ai/specs/enterprise/2026-10-25-agent-attachment-storage-errors.md
Extends: .ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-run-observability-full-fidelity.md
Supersedes: .ai/specs/enterprise/agent-orchestrator/next/2026-06-26-agent-attachments-and-artifacts.md — sections: Attachment-in staging, Reserved runtime input envelope (__files)

## 📝 TLDR

Callers invoking native `agent_orchestrator` agents (run API, agent-token API, rerun API, workflows, `ProcessDefinition` executions, and eval replays) need to pass existing platform attachments so the LLM inspects PDF, image, and UTF-8 text contents directly. Today, `NativeAgentRunner` drops `__files` with a warning, `ExternalAgentRunDispatcher` drops it silently, `ai-assistant`'s `resolveAttachmentParts` bypasses `attachmentService` and degrades failures to `metadata-only`, and `INVOKE_AGENT` strips `__files` from `workflowContext`. This spec introduces an opt-in, fail-closed native attachment pipeline that authorizes every file through `attachmentService`, enforces count/size/MIME/model-capability gates with explicit typed errors (never silent `metadata-only`), delivers binary images/PDFs and guardrail-screened user-message text to `runAiAgentObject`, and persists encrypted provenance on `AgentRun` for viewer-gated run detail, memory-safe traces, reruns, and eval replay.

**Out of scope:** `resultKind: 'artifact'`, ephemeral file sandboxes, UI file pickers, `POST /api/ai_assistant/ai/run-object` `attachmentIds` bridging for AO agents, external-runtime (`runtime: 'external'`) attachment delivery (rejected fail-closed with `422`), and `files.enabled` (retired in PR #14316). **Dependencies:** Phase 1 has no external prerequisite and may land ahead of PR #14316; Phase 2 (Steps 6, 10, 11) requires PR #14316 merged first (deleting `attachmentStager.ts` and OpenCode). Strictly independent of PR #14313 (UI-defined agents).

## 📝 Overview

Enables native `agent_orchestrator` agents (code-defined and `AGENT.md` file-defined) to consume `core/attachments` safely and deterministically across staff runs, API keys, agent tokens, reruns, workflows, `ProcessDefinition` executions, and eval replays.

- **Target audience:** Module/enterprise agent authors, workflow/process integrators passing `__files` into `INVOKE_AGENT`, and operators governing attachment ACLs, spend, and trace privacy.
- **Key goals:** (1) opt-in fail-closed media acceptance (`acceptedMediaTypes`), (2) zero direct `Attachment`/storage-driver reads outside `attachmentService` with mandatory bounded streaming, (3) explicit typed errors with zero silent `metadata-only` fallback or shadow OCR, and (4) encrypted provenance with viewer-gated run detail and memory-safe observability.

### Market Reference

Studied **OpenAI Responses / Files API**, **Anthropic Messages / PDF & Files API**, and **Vercel AI SDK v7 (`ai@7.x`) multimodal `ModelMessage` `FilePart`**.
- **Adopted:** Opaque platform IDs (no inline base64 in caller JSON); explicit per-modality inline byte ceilings; fail-closed MIME/modality checks; untrusted text placed in user messages (never system prompts); hash-only binary summaries in traces/OTel.
- **Rejected for v1:** Remote provider file-upload caching (OpenAI `/v1/files`, Anthropic Files API — unnecessary external retention/GDPR GC at a 20 MiB inline ceiling); automatic PDF rasterization or synchronous OCR fallback (unbilled shadow LLM calls and silent accuracy loss).

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|---|---|---|---|
| Q1 | Must native agents opt into file types, and with what vocabulary? | Opt-in via `acceptedMediaTypes?: ('image' \| 'pdf' \| 'file')[]` on `DefineAgentInput`, `AgentRegistryEntry`, `AGENT.md`, and `FileAgentDescriptor`; omitted/`[]` rejects non-empty `__files` with `422 agent_attachment_not_accepted`. `'file'` maps strictly to validated UTF-8 text MIME types. | Fail-closed prompt-injection & cost protection, 100% alignment with `AiAgentAcceptedMediaType`, clean separation from retired `files.enabled`. | reversible |
| Q2 | Under `OM_AGENT_TOOL_ACL_MODE=intersect`, how do `attachments.view` and owner policies combine? | `effectiveAcl` (invoker ∩ agent principal in `intersect` mode; invoker alone in `caller` mode) MUST authorize `attachments.view`; per-file tenant/org pinning, `BYTE_OWNER_REQUIREMENTS`, owner policies, and parent-entity ACL run via `attachmentService` as the **invoker principal** (workflow `effectiveUserId` for headless processes; regular API keys strictly as `api_key:<keyId>` without unverified `ownerUserId`). | Prevents confused-deputy escalation without forcing tenant-wide `documents.manage` or manual shares to agent service accounts. | reversible |
| Q3 | May this spec add minimal additive seams in `core/attachments`, `ai-assistant`/`shared`, and `core/workflows`? | Yes: (1) read-only `describeManyAuthorized` (`onDenied?: 'throw' \| 'omit'`) & `readAuthorized` (requiring `supportsBoundedStreamRead(driver)`, never falling back to `driver.read`) on `AttachmentService` + `LegacyPublicStorageDriver.readStream`; (2) `preResolvedAttachments`, pre-clone AI SDK v7 observer summarization, `LlmModelInfo.inputModalities`, `resolveAgentTargetModelMetadata`, and `'agent_attachment_error'` on `AiAgentDispatchDeniedError`; (3) preserve `__files` in `executeInvokeAgent` when `inputFromWorkflowContext: true`. | Required by `attachments/AGENTS.md` decoupling, eliminates silent `metadata-only` / observer memory spikes / system-prompt text injection, and unblocks single-agent processes. | reversible |
| Q4 | How to handle models lacking native PDF support or `ocrText: true`? | Fail explicitly: unsupported model → `422 agent_attachment_model_unsupported`; `ocrText: true` → `422 agent_attachment_envelope_invalid`. Never run hidden `OcrService` or downgrade to `metadata-only`. | Preserves explicit errors, transparent billing, and accuracy on visual/scanned PDFs. | reversible |
| Q5 | Where to store attachment provenance for rerun, trace, and eval replay? | Nullable encrypted `agent_runs.input_attachments` (`jsonb`, stacked migration + forward-only `buildEncryptionMapBackfillSql` migration) storing metadata + SHA-256 digests only; `agent_runs.input` stays clean business data. | Preserves existing `AgentRun.input` consumers, protects PII filenames at rest for new and existing tenants, enables clean rerun/eval reconstruction. | reversible |
| Q6 | What default per-run limits apply, and how are over-cap text files handled? | Defaults: `5` files/run (ceiling `20`), `5 MiB`/image, `10 MiB`/PDF, `512 KiB` & `128,000` chars/text, `20 MiB` total/run — configurable via `OM_AGENT_NATIVE_ATTACHMENT_*` env vars; per-agent limits may only narrow. Duplicates and over-cap text fail (`422`), never truncate. | Fits provider inline caps, bounds Node RSS, avoids proposals built on silently truncated documents. | reversible |
| Q7 | How should offline eval replay handle `AgentEvalCase.input.__files`? | Live and DB-backed eval runs resolve `attachmentId` through the full authorized pipeline; `modelReplay.ts` fingerprints `Uint8Array` bytes and canonicalizes untrusted-attachment nonces. Missing/unauthorized files fail closed. Portable DB-less fixture bundles deferred. | Minimal v1 scope with deterministic replay and no new eval-set file format. | reversible |

## 📝 Problem Statement

Native `agent_orchestrator` agents execute in-process via `NativeAgentRunner` (`packages/enterprise/src/modules/agent_orchestrator/lib/runtime/nativeAgentRunner.ts`) on `runAiAgentObject` (`packages/ai-assistant/src/modules/ai_assistant/lib/agent-runtime.ts`). With PR #14316 removing OpenCode and `attachmentStager.ts`, native agents lack safe attachment support:

1. **Silent envelope drops:** `nativeAgentRunner.ts:173-179` strips `__files` via `extractFileInput` and logs a warning; `ExternalAgentRunDispatcher.run` (`externalAgentRunner.ts:100`) strips it silently; `extractFileInput` (`fileInput.ts:42-43`) silently discards malformed `__files` as `files: null`.
2. **Unsafe `ai-assistant` hydration (`attachment-parts.ts`):** `resolveAttachmentParts` queries `Attachment` and constructs `StorageDriverFactory` directly (violating `attachments/AGENTS.md`), skips `attachments.view`/`requirePrivateReadFeature`/`requireParentEntityAccess`, widens superadmin queries, swallows storage/read failures into `source: 'metadata-only'`, ignores raw storage bytes for text files on non-OCR partitions, injects untrusted text into the **system prompt** (`appendAttachmentSummary`), and performs zero model capability checks.
3. **Workflow & process stripping:** `executeInvokeAgent` (`packages/core/src/modules/workflows/lib/activity-executor.ts:1810-1812`) strips all `__*` keys when `inputFromWorkflowContext: true` (used by `buildSingleAgentWorkflow` at `materializeAgentWorkflow.ts:100-106`), and `validateAgainstInputSchema` (`commands/processes.ts:40-59,114`) rejects `__files` with `400` on `additionalProperties: false` process schemas (`outcomeSchema.ts:109`).
4. **Lost provenance, observer memory spikes & direct-reader debt:** `AgentRun` drops attachment references (breaking rerun, `evalCases.createFromRun`, `corrections.create`, and `canonicalInputKey`); `agent-call-observer.ts` calls `cloneForObserver` (`structuredClone`) before `onModelCallStart` in both `toModelCallStartEvent` (`:163`) and `createSynthesizedModelCall().start()` (`:332`); `contentCapture.ts:135-142` misses AI SDK v7 `FileData` shapes and `URL`/`ProviderReference`; `canonicalJsonStringify` (`agent-definition-hash.ts:26-54`) drops `Uint8Array`/`URL` and stringifies base64 in full; and `access-readers.ts:8` still lists `'agent_orchestrator'` in `KNOWN_DIRECT_ATTACHMENT_READER_MODULES`.

## 📝 Prior spec drift

| Prior spec + section | What prior spec says | What code does today (`origin/main` + open PR #14316) | Code reference |
|---|---|---|---|
| `next/2026-06-26-agent-attachments-and-artifacts.md` → Attachment-in staging | File inputs are OpenCode-only via `AttachmentStager`; native stays text/JSON-only. | `NativeAgentRunner` drops `__files` with a warning; `ExternalAgentRunDispatcher` drops it silently; open PR #14316 deletes `OpenCodeAgentRunner`, `attachmentStager.ts`, `agentWorkspaceManager.ts`, and `artifactCollector.ts`, rejects `files.enabled` and `resultKind: 'artifact'` (`422`), and keeps `fileInput.ts` and `runtime: 'external'`. | `nativeAgentRunner.ts:173-179`, `externalAgentRunner.ts:100`, `fileInput.ts:11-44`, PR #14316 |
| `2026-10-25-agent-attachment-storage-errors.md` → Behavior | `OpenCodeAgentRunner` propagates `AttachmentStorageConfigurationError`; `/agents/[id]/run` and `/runs/[id]/rerun` map to localized `503`. | PR #14316 removes `OpenCodeAgentRunner`/`attachmentStager.ts`; `/agents/[id]/run` and `/runs/[id]/rerun` keep `attachmentStorageErrorResponse`, and `/agent-api/agents/[id]/run` already returns localized `503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID` via `isCrudHttpError` in `agentRunErrorResponse` (`agentRunHttp.ts:217`) — only its `openApi` `503` doc lacks `attachmentStorageErrorSchema`. | `api/agents/[id]/run/route.ts:102`, `api/runs/[id]/rerun/route.ts:149`, `api/agent-api/agents/[id]/run/route.ts:155,220-223`, `agentRunHttp.ts:217` |
| `next/2026-06-26-agent-attachments-and-artifacts.md` → `defineFileAgent` `files` block | `FileAgentDescriptor` and `AGENT.md` carry `files.enabled`. | `FileAgentDescriptor` (`agent-files.ts`) never carried `files`; PR #14316 rejects `files.enabled` on native. Native opt-in uses `acceptedMediaTypes`. | `defineAgent.ts:222-230,302` |

## 📝 Proposed Solution

Introduce a dedicated, fail-closed **Native Attachment Input Pipeline** in `agent_orchestrator` (`lib/runtime/nativeAttachmentResolver.ts`), backed by minimal additive seams in `core/attachments`, `ai-assistant`/`shared`, and `core/workflows`:

1. **Opt-in & runtime guards (`Architecture §5`):** Agents declare `acceptedMediaTypes: ('image' | 'pdf' | 'file')[]` and optional narrowing `attachmentLimits`. Omitted/`[]` rejects non-empty `__files` (`422 agent_attachment_not_accepted`). `runtime: 'external'` agents reject `acceptedMediaTypes`/`attachmentLimits` at registration and reject `__files` fail-closed in `ExternalAgentRunDispatcher`. Nested `delegate_agent` sub-runs always refuse `__files`.
2. **Two-phase pre-run authorization & bounded load (`Architecture §1–§3`):** Phase A strictly parses `__files`, verifies opt-in/count/ACL (`effectiveAcl` `attachments.view` + org-scoped `loadInvokerAcl` with `'__all__'` wildcard + lazy verified `sessionBoundUserId` for API keys), batch-authorizes metadata via read-only `attachmentService.describeManyAuthorized`, checks MIME/size caps, and validates model modality via pure `resolveAgentTargetModelMetadata`. Phase B streams bytes sequentially via `attachmentService.readAuthorized` within the remaining total-run byte budget (strictly requiring `supportsBoundedStreamRead(driver)` — zero fallback to `driver.read`, honoring `ctx.abortSignal` and `runTimeoutMs`), validates UTF-8/non-empty content, and computes SHA-256 digests.
3. **Safe model delivery (`Architecture §2`, `API Contracts §4`):** Passes `preResolvedAttachments` to `runAiAgentObject`. Raster images and PDFs attach as AI SDK v7 `ModelMessage` `FilePart`s (`Uint8Array`) after `convertToModelMessages`; text files are screened by `GuardrailService.checkInput()` (`sourceKind: 'document'`, `sourceRef: attachmentId`) and placed in the user message inside escaped nonce-delimited `<untrusted_attachment>` tags (never the system prompt).
4. **Encrypted provenance, viewer-gated detail, memory-safe traces & replay (`Architecture §4`):** Persists metadata + SHA-256 on encrypted `agent_runs.input_attachments` (+ forward-only encryption-map backfill migration), filters `GET /runs/[id]` per viewer via live `describeManyAuthorized(..., { onDenied: 'omit' })`, summarizes all AI SDK v7 file/image shapes in `agent-call-observer.ts` before `cloneForObserver`, emits non-PII budget-checked `AgentSpan`/`RunManifest` metrics, and reconstructs `__files` cleanly on rerun, `evalCases.createFromRun`, `corrections.create`, `canonicalInputKey`, and `modelReplay`.
5. **Workflow pass-through & direct-reader closure (`Architecture §1, §7`):** Preserves `__files` in `executeInvokeAgent`, strips top-level `__files` before `ProcessDefinition.inputSchema` validation, and declares `enforcesOwnerAccessOnDirectReads = true` in `agent_orchestrator/data/attachment-access.ts`.

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Forward `attachmentIds` to `runAiAgentObject`'s `resolveAttachmentParts` | Bypasses `attachmentService`/`attachments.view`, silently drops errors into `metadata-only`, skips raw text bytes on non-OCR partitions, and injects untrusted text into the system prompt. |
| Direct `Attachment` / `StorageDriverFactory` reads in `agent_orchestrator` | Violates `attachments/AGENTS.md` and keeps `agent_orchestrator` in `listUnguardedAttachmentReaders()`. |
| Store `__files` inside `agent_runs.input` | Pollutes business input (`facts`, UI/API consumers) and loses resolved `fileName`/`mimeType`/`fileSize`/`sha256`/`delivery` provenance. |
| Opt-out (all native agents accept `__files` by default) | Exposes text-only agents to unprompted multimodal prompt injection and multi-step PDF token costs. |
| Silently truncate text or fall back to `Attachment.content` / `OcrService` | Violates explicit-error contract; risks financial/approval proposals built on truncated or visually misread documents. |

## 📝 Delta

### Capability: native-agent-input-attachments

#### MODIFIED Requirement: Runner handling of `__files` input envelope
The system SHALL strictly parse `__files` on native runs, authorize and validate every attachment before model dispatch, deliver image, PDF, and UTF-8 text contents without silent `metadata-only` degradation, persist encrypted provenance on `AgentRun.inputAttachments`, and reject non-empty or malformed `__files` fail-closed on `ExternalAgentRunDispatcher` (`runtime: 'external'`).

##### Scenario: Native agent receives an authorized image, PDF, or text attachment
- WHEN an authorized caller invokes an opt-in native agent with `{ ...businessInput, __files: { attachments: [{ attachmentId }] } }`
- THEN `NativeAgentRunner` loads the file through `attachmentService`, delivers binary `ModelMessage` `FilePart`s (images/PDFs) or guardrail-screened escaped `<untrusted_attachment>` user-message text, persists clean `AgentRun.input` and encrypted `AgentRun.inputAttachments`, and completes with the model observing the content.

##### Scenario: Malformed `__files`, `ocrText: true`, or external-runtime `__files` is rejected
- WHEN a caller passes malformed `__files`, duplicate `attachmentId`s, or `ocrText: true` to a native/external agent, OR non-empty `__files` to a `runtime: 'external'` agent
- THEN the run fails before `createRun` and before any model/external call with `422` (`agent_attachment_envelope_invalid` or `agent_attachment_not_accepted`).

Frozen by: `packages/enterprise/src/modules/agent_orchestrator/__tests__/native-attachment-envelope.characterization.test.ts`

#### MODIFIED Requirement: Workflow `INVOKE_AGENT` context forwarding
The system SHALL preserve `__files` when `executeInvokeAgent` copies `context.workflowContext` (`inputFromWorkflowContext: true` with empty `config.input`), while continuing to strip all other `__*` keys.

##### Scenario: Single-agent `ProcessDefinition` forwards `__files` into `INVOKE_AGENT`
- WHEN `executeInvokeAgent` runs with `{ dealId, __files: { attachments: [{ attachmentId }] }, __internalKey: 'secret' }` in `workflowContext`
- THEN `bridge.invokeAgentForWorkflow` receives `{ dealId, __files: { attachments: [{ attachmentId }] } }` without `__internalKey`.

Frozen by: `packages/core/src/modules/workflows/lib/__tests__/invoke-agent-context-files.characterization.test.ts`

#### MODIFIED Requirement: Rerun, eval-case promotion, and correction flywheel for runs with input attachments
The system SHALL reconstruct `__files` from decrypted `sourceRun.inputAttachments` on `POST /runs/:id/rerun` (prior to `runRouteMutationGuards`), `evalCases.createFromRun`, and `corrections.create`, and SHALL re-authorize every reconstructed attachment on rerun against the rerunning caller's live permissions.

##### Scenario: Rerun re-applies attachments and re-authorizes live
- WHEN a caller reruns a run with `inputAttachments`
- THEN rerun reconstructs `__files` before `runRouteMutationGuards`, re-checks `attachments.view`, tenant/org scope, and owner policies live, and fails `403`/`404` if revoked or deleted rather than running ungrounded.

##### Scenario: Correction and eval-case creation preserve attachment references
- WHEN an operator runs `evalCases.createFromRun` or `corrections.create` on an attachment-bearing run
- THEN `AgentEvalCase.input` carries canonical `__files` (`{ attachmentId, as? }` only) and `canonicalInputKey` matches live runs with the same business input and attachments.

Frozen by: `packages/enterprise/src/modules/agent_orchestrator/__tests__/native-attachment-rerun-eval.characterization.test.ts`

#### ADDED Requirement: Agent media-type opt-in declaration and sub-agent isolation
The system SHALL require native agents to declare `acceptedMediaTypes` (`'image' | 'pdf' | 'file'`) to accept non-empty `__files`, reject undeclared classes, and reject `__files` on nested `delegate_agent` sub-runs (`Boolean(ctx.parentRunId ?? getCurrentRunId())`).

##### Scenario: Non-opt-in agent or nested `delegate_agent` sub-run rejects `__files`
- WHEN non-empty `__files` targets an agent omitting `acceptedMediaTypes` (or the file's class) OR a nested `delegate_agent` sub-run
- THEN the runtime fails pre-`createRun` with `422 agent_attachment_not_accepted`, and `delegate_agent` returns only the error code (never raw `[internal]` text).

#### ADDED Requirement: Fail-closed attachment authorization across all principals and run-detail viewers
The system SHALL authorize every attachment via `attachmentService` with non-null `(tenantId, organizationId)` DB pinning, `effectiveAcl` `attachments.view` intersection, `requirePrivateReadFeature: true`, `BYTE_OWNER_REQUIREMENTS`, owner-policy resolvers, and parent-entity ACLs before reading bytes, SHALL never elevate regular API keys to `ownerUserId`, and SHALL filter `GET /runs/[id]` `inputAttachments` per requesting viewer.

##### Scenario: Unauthorized caller, cross-tenant ID, regular API key probing creator files, or principal missing `attachments.view` is denied
- WHEN invoker or (in `intersect` mode) bound `AgentPrincipal` lacks `attachments.view`, OR attachment is cross-tenant/org/global, OR a regular API key references its creator's private `documents`/`messages` file, OR owner/parent ACL denies
- THEN Phase A fails closed before any byte read or model call (`403 agent_attachment_access_denied` or `404 agent_attachment_not_found`).

##### Scenario: Headless scheduled or event-triggered workflow passes an attachment
- WHEN a headless workflow invokes an agent with `__files`
- THEN `executeInvokeAgent` resolves `effectiveUserId` (failing closed if absent) and evaluates `effectiveAcl` + `attachmentService` against that execution principal.

##### Scenario: Run detail filters `inputAttachments` against the viewer's current access
- WHEN a same-org `agent_orchestrator.trace.view` viewer requests `GET /runs/[id]` without `attachments.view`, denied by an owner policy, after revocation, or after deletion
- THEN `GET /runs/[id]` omits unauthorized/revoked/deleted entries (zero leaked `fileName`/`as`/`attachmentId`/`sha256`), while keeping internal encrypted `AgentRun.inputAttachments` intact for authorized reruns.

#### ADDED Requirement: Explicit typed errors for size, MIME, empty content, storage config, bounded-read capability, and model modality
The system SHALL reject any attachment that cannot be delivered intact or streamed within an enforceable byte ceiling with a typed error (`422`, `503`, or `504`) and SHALL NEVER degrade to `metadata-only`, silently truncate text, or fall back to unbounded `driver.read`.

##### Scenario: Oversized, unsupported MIME, empty content, or text-only model fails explicitly
- WHEN an attachment violates count, per-type byte, text-char, or remaining total-run byte caps (even with stale `fileSize`), has an unsupported MIME/invalid UTF-8/empty content, or targets a model lacking `image`/`pdf` capability
- THEN Phase A or bounded Phase B (`stream.destroy()`) fails explicitly with `422` (`agent_attachment_limit_exceeded`, `agent_attachment_unsupported_type`, `agent_attachment_empty_content`, or `agent_attachment_model_unsupported`) and zero model calls (or runtime backstop `422` without repair retry for unlisted models).

##### Scenario: Storage config fault, missing bounded-read capability, or access timeout surfaces explicitly
- WHEN `AttachmentStorageConfigurationError` occurs, the driver fails `supportsBoundedStreamRead(driver)`, `attachmentService` is missing/incomplete in DI, or an access resolver times out (`504`)
- THEN the runtime propagates `503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID` unmodified (including on `/agent-api`), refuses non-streaming drivers without calling `driver.read` (`503 agent_attachment_bounded_read_unsupported`), maps missing DI service to `503 agent_attachment_service_unavailable`, and maps timeouts to `504 agent_attachment_access_timeout`.

#### ADDED Requirement: Memory-safe observer/trace summarization and non-PII span telemetry
The system SHALL summarize all AI SDK v7 (`ai@7.x`) file and image part shapes to `{ type: 'file', mediaType, bytes, sha256 }` before `cloneForObserver` in both `toModelCallStartEvent` and `createSynthesizedModelCall` in `agent-call-observer.ts` and before hashing/retention in `nativeModelCallRecorder.ts`, and SHALL emit only non-PII aggregate telemetry on unencrypted `AgentSpan` / `RunManifest` within their 4,000-char caps.

##### Scenario: Tool-enabled or toolless run with a PDF records full trace without cloning bytes or logging PII filenames
- WHEN a native run with a 10 MiB PDF completes under `captureLevel: 'full'`
- THEN `agent-call-observer.ts` never `structuredClone`s raw bytes/base64, `nativeModelCallRecorder` hashes/retains summaries only, `agent-trace-content` stores encrypted sanitized content, `RunManifest` records only count/total_bytes/media_types, and `AgentSpan.attributes` records `om.input.attachments.{count,total_bytes,media_types}` (plus `digests` only within `SUMMARY_CHAR_LIMIT = 4000`) with zero `fileName`.

## 📝 Architecture

```mermaid
flowchart TD
    classDef existing fill:#e5e7eb,color:#111,stroke:#9ca3af
    classDef changed fill:#fef3c7,color:#92400e,stroke:#d97706
    classDef added fill:#dbeafe,color:#1e3a8a,stroke:#2563eb

    caller["Callers: run API / agent-api / rerun / eval"]:::changed
    wf["workflows: executeInvokeAgent<br/>(preserve __files in workflowContext)"]:::changed
    runtime["AgentRuntimeService.run<br/>(enforceAgentInvocable, resolveRunAs)"]:::existing
    runner["NativeAgentRunner.run"]:::changed
    gate["NativeAttachmentResolver (NEW)<br/>Phase A: parse, opt-in, sub-run block, limits, ACL,<br/>describeManyAuthorized, pure model-cap lookup<br/>Phase B: readAuthorized, UTF-8/empty check, sha256"]:::added
    attSvc["core/attachments: AttachmentService<br/>(read-only describeManyAuthorized / readAuthorized)"]:::changed
    persist["createRun → AgentRun<br/>(input + encrypted input_attachments)"]:::changed
    guard["GuardrailService.checkInput<br/>(screen text spans, sourceKind='document')"]:::changed
    aiObj["ai-assistant: runAiAgentObject<br/>(preResolvedAttachments + observer FilePart summary)"]:::changed
    trace["nativeModelCallRecorder + captureNativeRunTrace<br/>(summary-only hash/retain, non-PII span stats)"]:::changed

    caller --> runtime
    wf --> runtime
    runtime --> runner
    runner --> gate
    gate --> attSvc
    gate --> persist
    persist --> guard
    guard --> aiObj
    aiObj --> trace
```

**Takeaway:** All authorization, limit checks, and bounded byte loading execute fail-closed and read-only in `NativeAttachmentResolver` through `attachmentService` before `createRun` or LLM dispatch; `agent-call-observer.ts` summarizes binary/URL/reference/text parts before cloning; `runAiAgentObject` places untrusted text strictly in the user message.

### 1. Authorization Model (Interactive, API Key, Agent Token, Workflows & Headless Processes)

Every caller path reaches `NativeAgentRunner` with `{ tenantId, organizationId, userId, invoker, runAs }`:

| Entry point | `ctx.invoker` | `invokerAuth` passed to `attachmentService` | Non-human / anti-escalation behavior |
|---|---|---|---|
| Staff run / Playground (`POST /agents/:id/run`) & Rerun (`POST /runs/:id/rerun`) | `{ kind: 'user', userId }` | `{ sub: userId, userId, tenantId, orgId: organizationId }` | Authenticated human. |
| API key (`POST /agents/:id/run` or `aiAgentRunDispatcher`) | `{ kind: 'api_key', apiKeyId, ownerUserId }` | `{ sub: 'api_key:' + apiKeyId, isApiKey: true, keyId: apiKeyId, ...(verifiedSessionUserId ? { userId: verifiedSessionUserId } : {}), tenantId, orgId: organizationId }` | **Never pass `invoker.ownerUserId` (`record.createdBy`).** When `invoker.kind === 'api_key'` and `__files` is non-empty, `NativeAttachmentResolver` lazily loads `ApiKey` and calls `resolveVerifiedSessionKeyUserId(em, key)` (`packages/core/src/modules/api_keys/services/sessionKeyRoles.ts:15-30`, matching `buildAttachmentAccessAuth` in `access-rows.ts:68-98`), keeping `invokerFromAuth` (`invokeDenial.ts:11-20`) and `AiAgentRunDispatchCaller` sync. Regular keys evaluate strictly on `api_key:<keyId>` roles (`documents` via role share/`documents.manage`; `messages` denies `404`). |
| Agent token (`POST /agent-api/agents/:id/run`) | `{ kind: 'agent_token', agentUserId, onBehalfOfUserId, grantId }` | `{ sub: agentUserId, userId: agentUserId, tenantId, orgId: organizationId }` | Authorized strictly by the provisioned `kind: 'agent'` user's scoped role + shares (never widens to `obo` human). |
| Workflow / `ProcessDefinition` (`INVOKE_AGENT`) | `{ kind: 'workflow', actingUserId }` | `{ sub: actingUserId, userId: actingUserId, tenantId, orgId: organizationId }` (`resolveWorkflowPrincipalUserId`: workflow grant → `initiatedBy` → `definition.createdBy`; fails closed with `InvokeAgentPrincipalMissingError` / `INVOKE_AGENT_TRIGGER_GRANT_REQUIRED`) | Runs under the workflow's real `User` principal; requires `attachments.view` + parent-entity feature in workflow grant (plus share/`documents.manage` for `documents:document`). Never anonymous. |
| Eval replay (`evalReplayService`) | `{ kind: 'user' }` / `{ kind: 'api_key', ownerUserId: null }` / agent principal for `'ci'` | Same as above; maps `'api_key:<uuid>'` `triggeredBy` to `{ kind: 'api_key', apiKeyId, ownerUserId: null }`. Non-UUID `actingUserId` (e.g. `'ci'` with no provisioned principal) fails closed in Phase A with `403 agent_attachment_access_denied`. | CLI `'ci'` uses `principalSelf.agentUserId`. |

**Ordered enforcement gates (all fail-closed before any storage byte read):**
1. **Nested sub-run gate:** If `Boolean(ctx.parentRunId ?? getCurrentRunId())` (`agentRuntime.ts:38,120`) and `__files.attachments.length > 0`, fail immediately with `422 agent_attachment_not_accepted`; catch `isAgentAttachmentError` in `ai-tools.ts:142-151` so `delegate_agent` returns only `err.code` (never `[internal]` text).
2. **Invoker ACL fix (`loadInvokerAcl` `'__all__'` + `resolveCallerAcl`):** Update `loadInvokerAcl` (`lib/access/agentInvokeAccess.ts:87-94`) to accept `loaded.organizations.includes('__all__')` for non-superadmin users (matching `access-runner.ts:99` & `retrievalSource.ts:253`, since `projectUserAcl` in `rbacService.ts:128-148` returns `['__all__']`). Update `resolveCallerAcl` (`lib/runtime/persistence.ts:289-308`) to resolve `invoker = resolveInvoker(ctx)` — returning `{ features: [], isSuperAdmin: false }` when `null` — and otherwise delegate to `loadInvokerAcl(container, invoker, scope)` so org membership is enforced on every native run (including attachment-free runs).
3. **Effective `attachments.view` gate (pre-DB-lookup):**
   - Attachment-free runs keep `resolveEffectiveToolAcl` post-`createRun` (`nativeAgentRunner.ts:227-235`), preserving failed-run persistence for `AgentPrincipalMissingError`.
   - Attachment-bearing runs compute `effectiveAcl = await resolveEffectiveToolAcl(container, agentId, entry, ctx)` in Phase A (pre-`createRun`, matching `resolveRunAsForAgent`'s pre-`createRun` `409 agent_principal_missing`) and reuse `acl` post-`createRun`.
   - Assert `authorizeFeatures(['attachments.view'], { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin })`. In `intersect` mode, both invoker and bound `AgentPrincipal` must hold `attachments.view` (blocking UUID probing and enforcing `attachments.view` even on `isPublic: true` partitions).
4. **Non-null scope pinning & partition check:** `describeManyAuthorized` / `readAuthorized` reject empty/null `auth.tenantId`, `auth.orgId`, or non-UUID `attachmentId` (`403`/`404`), pin DB queries to exact `{ id, tenantId: auth.tenantId, organizationId: auth.orgId }` (never widened for `isSuperAdmin`), and enforce both `partitionMatchesScope(partition, auth.tenantId, auth.orgId)` (`attachment-service.ts:617,1066,1102`) and `assertAttachmentStoragePartitionExists(Boolean(partition))` (throwing `403`, or omitting under `onDenied: 'omit'`, on mismatched/partial-null partitions).
5. **Batched read-only owner-policy & parent-entity evaluation:** Inside `describeManyAuthorized` (sharing one `AttachmentAccessContext` + `primeAttachmentParentFeatures`) and `readAuthorized`, `evaluateAttachmentAccess` runs with `{ action: 'read', requireAuthForPublic: true, requireParentEntityAccess: true, requirePrivateReadFeature: true }` unconditionally (failing closed if `resolveAccessContext` is unavailable) with zero `em.flush()` calls (safe inside `withAgentActor` + `agentNoBypassSubscriber`). Enforces live `projectSubject`, `BYTE_OWNER_REQUIREMENTS`, all owner-policy resolvers (`documents`, `messages`, `inbox_ops`, `customers`, `sync_excel`, `eudr`), parent-entity ACLs (`parent-entity-access.ts`), and `assertAttachmentStoragePartitionExists`.
6. **Opaque error & timeout mapping:** Missing/cross-tenant/owner-policy `404` → `404 agent_attachment_not_found`; `401`/`403` → `403 agent_attachment_access_denied`; resolver/projection `504` → `504 agent_attachment_access_timeout`.
7. **Zero direct bypass & direct-reader clearance:** `agent_orchestrator` resolves only `attachmentService` via DI; missing service or a custom DI override lacking `describeManyAuthorized`/`readAuthorized` fails closed with `503 agent_attachment_service_unavailable` (and `GET /runs/[id]` returns `inputAttachments: []`). Once PR #14316 removes `attachmentStager.ts`, add `agent_orchestrator/data/attachment-access.ts` exporting `enforcesOwnerAccessOnDirectReads = true` (+ `yarn generate`) so `listUnguardedAttachmentReaders()` clears `agent_orchestrator` (note: this also auto-activates `inbox_ops` inbound attachment ingestion; see `Risks` and `Migration & Backward Compatibility`).

### 2. Delivery Mechanics & Fail-Closed Error Contract (Zero Silent `metadata-only`)

#### Supported MIME Allowlist & Delivery Mode

| `acceptedMediaTypes` class | Allowed MIME types (lowercased, params stripped) | Delivery to model | Screening & placement |
|---|---|---|---|
| `'image'` | `image/png`, `image/jpeg`, `image/webp`, `image/gif` | Binary `ModelMessage` `FilePart` (`{ type: 'file', mediaType, filename, data: Uint8Array }`) appended to last user message after `convertToModelMessages` | Binary modality; `defineAgent.ts` & `fileAgentNative.ts` append static untrusted-attachment instruction to `systemPrompt` when `acceptedMediaTypes` is non-empty |
| `'pdf'` | `application/pdf` | Binary `ModelMessage` `FilePart` (`Uint8Array`) appended to last user message after `convertToModelMessages` | Binary modality; requires model `pdf` capability |
| `'file'` | `text/*` (including `text/plain`, `text/markdown`, `text/csv`, `text/xml`, `text/yaml`, `text/html` as raw source text), `application/json`, `application/xml`, `application/yaml`, `application/x-yaml`, `application/csv` — MUST pass `new TextDecoder('utf-8', { fatal: true })` with no `\u0000` | UTF-8 text (`kind: 'text'`) appended to **user message** wrapped in escaped `<untrusted_attachment nonce="..." name="..." media_type="...">...</untrusted_attachment>` (never `systemPrompt`) | Screened by `GuardrailService.checkInput()` as `UntrustedSpan` (`sourceKind: 'document'`, `sourceRef: attachmentId`, `locator: 'attachment:text'`; never puts `fileName` in unencrypted `AgentGuardrailCheck.evidence`) |

- **Escaping:** Escape `"`, `<`, `>`, `&` in `name`/`media_type` attributes and escape literal `<untrusted_attachment` / `</untrusted_attachment` sequences in `textContent` (mirroring `escapeUntrustedInputValue` in `untrustedInput.ts:59-61`).
- **Rejections:** Unsupported MIME (`application/zip`, `octet-stream`, `image/svg+xml`, `image/tiff`, `audio/*`, `video/*`, `.docx`, `.xlsx`, invalid UTF-8/NUL bytes) → `422 agent_attachment_unsupported_type`; 0-byte or whitespace-only text → `422 agent_attachment_empty_content`; `ocrText: true` → `422 agent_attachment_envelope_invalid`.
- **`as` display name:** Optional (`max 255` chars), sanitized (basename + control-char strip); display metadata only, never used to infer MIME.
- **Text reads:** Always read bytes via `attachmentService.readAuthorized` (never relies on `Attachment.content` OCR).

#### Model Capability Detection (Pure Pre-Flight + Runtime Backstop)

1. **Catalog metadata (`packages/shared/src/lib/ai/llm-provider.ts`):** Add optional `inputModalities?: readonly ('text' | 'image' | 'pdf')[]` on `LlmModelInfo` and populate across built-in adapters in `packages/ai-assistant` (`anthropic`, `google`, `azure`, `openai-compatible-presets.ts` including `openai`).
2. **Pure pre-flight (`resolveAgentTargetModelMetadata`, `API Contracts §4`):** Runs in Phase A before Phase B and `createRun`, reusing `runAiAgentObject`'s override/allowlist loaders and `resolveModelSelection` without calling `resolveModel()` (zero client creation / zero `modelReplay` slot consumption). If catalog `inputModalities` lacks `'image'`/`'pdf'`, or the provider protocol lacks inline PDF support (e.g. generic `openai-compatible` without explicit PDF declaration) → `422 agent_attachment_model_unsupported`.
3. **Runtime backstop:** For custom/unlisted models passing pre-flight, an unwrapped `AI_APICallError` 400 indicating unsupported image/PDF/file input maps to `AgentAttachmentModelUnsupportedError` (`422 agent_attachment_model_unsupported`), persists `failRun`, skips the 1-turn output-repair retry, and never falls back to `metadata-only`.

#### Typed Error Hierarchy (`lib/runtime/errors.ts`)

Add `AgentAttachmentError` + structural matcher `isAgentAttachmentError` (surviving queue/module boundaries, mirroring `isAgentInvokeDeniedError`):

| Error code | HTTP | Trigger | Run row created? |
|---|---|---|---|
| `agent_attachment_envelope_invalid` | `422` | Malformed `__files`, unknown keys, duplicate `attachmentId`, `ocrText: true` | No |
| `agent_attachment_not_accepted` | `422` | Agent omits `acceptedMediaTypes`, excludes file class, `runtime: 'external'`, or nested `delegate_agent` | No |
| `agent_attachment_limit_exceeded` | `422` | Count, per-type byte, text-char, or total-run byte cap exceeded | No |
| `agent_attachment_access_denied` | `403` | `effectiveAcl` lacks `attachments.view`, non-UUID sentinel principal, or `attachmentService` `401`/`403` | No |
| `agent_attachment_not_found` | `404` | Missing, cross-tenant/org, global row, or owner-policy `404` (`documents`/`messages`) | No |
| `agent_attachment_unsupported_type` | `422` | Disallowed MIME, invalid UTF-8, or NUL bytes in text file | No |
| `agent_attachment_empty_content` | `422` | 0-byte blob or whitespace-only text | No |
| `agent_attachment_model_unsupported` | `422` | Target model/provider lacks `image`/`pdf` capability (pre-flight or runtime backstop) | No (pre-flight) / Failed run (backstop) |
| `agent_attachment_unreadable` | `422` | Non-configuration storage read failure (`File not available` / missing blob) | No |
| `agent_attachment_bounded_read_unsupported` | `503` | Driver fails `supportsBoundedStreamRead(driver)` when `maxBytes` is required | No |
| `agent_attachment_service_unavailable` | `503` | `attachmentService` absent from DI or custom override lacks `describeManyAuthorized`/`readAuthorized` | No |
| `agent_attachment_access_timeout` | `504` | `evaluateAttachmentAccess` subject-projection or owner-resolver timeout (`504`) | No |
| `ATTACHMENT_STORAGE_CONFIGURATION_INVALID` | `503` | `AttachmentStorageConfigurationError` propagated unmodified | No |
| `guardrail_blocked` | `422` | Text attachment triggers blocking `GuardrailService.checkInput()` rule | Yes (failed run + `AgentGuardrailCheck`) |

### 3. Limits & Cost Controls

| Parameter | Default | Hard Ceiling | Env Var |
|---|---|---|---|
| Max attachments per run | `5` | `20` (`agentFileInputSchema`) | `OM_AGENT_NATIVE_ATTACHMENT_MAX_COUNT` |
| Max single image size | `5 MiB` (`5_242_880` B) | `20 MiB` | `OM_AGENT_NATIVE_ATTACHMENT_MAX_IMAGE_BYTES` |
| Max single PDF size | `10 MiB` (`10_485_760` B) | `25 MiB` | `OM_AGENT_NATIVE_ATTACHMENT_MAX_PDF_BYTES` |
| Max single text file bytes | `512 KiB` (`524_288` B) | `2 MiB` | `OM_AGENT_NATIVE_ATTACHMENT_MAX_TEXT_BYTES` |
| Max single text file chars | `128_000` chars | `512_000` chars | `OM_AGENT_NATIVE_ATTACHMENT_MAX_TEXT_CHARS` |
| Max total attachment bytes/run | `20 MiB` (`20_971_520` B) | `32 MiB` | `OM_AGENT_NATIVE_ATTACHMENT_MAX_TOTAL_BYTES` |

- **Two-stage bounded enforcement & mandatory streaming:**
  - Phase A checks `Attachment.fileSize` with zero bytes allocated.
  - Phase B reads sequentially, passing `perFileMaxBytes = Math.min(perTypeLimitBytes, effectiveLimits.maxTotalBytes - totalBytesRead)` into `readAuthorized` (failing `422 agent_attachment_limit_exceeded` immediately if `<= 0`).
  - **Bounded-read predicate:** Whenever `maxBytes` is supplied, `readAuthorized` requires `supportsBoundedStreamRead(driver)`: `typeof driver.readStream === 'function' && (!('capabilities' in driver) || driver.capabilities == null || driver.capabilities.streamingDownload === true)`. Six built-in drivers (`localDriver`, `storage-provider-local`, `storage-s3`, `enterprise-storage-cloudflare-r2`, `enterprise-storage-gcs`, `enterprise-storage-azure-blob`) already comply; Phase 1 Step 3 adds `readStream` to `LegacyPublicStorageDriver` (`legacyPublicDriver.ts`, mirroring `localDriver.ts:113-119`).
  - **Typed refusal (no `driver.read` fallback):** If `!supportsBoundedStreamRead(driver)`, `readAuthorized` throws `CrudHttpError(503, { code: 'ATTACHMENT_BOUNDED_READ_UNSUPPORTED' })` → `503 agent_attachment_bounded_read_unsupported` before allocating bytes.
  - Compliant drivers stream via `driver.readStream` with a byte-counting reader (mirroring `readRequestBodyWithinLimit` at `attachment-service.ts:476-502`), calling `stream.destroy()` and throwing `413 ATTACHMENT_SIZE_LIMIT_EXCEEDED` → `422 agent_attachment_limit_exceeded` immediately when exceeding `maxBytes`, then re-checking actual `buffer.byteLength`, running `totalBytesRead`, and decoded text char length.
- **Cancellation & run timeout in Phase B:** For attachment-bearing runs, `NativeAgentRunner` initializes `runAbort = createRunAbortControl(runTimeoutMs, ctx.abortSignal, agentId)` before Phase B, reuses it for model execution, and calls `runAbort.cleanup()` on any early exit. `NativeAttachmentResolver` forwards `signal: runAbort.signal` to `readAuthorized`, which destroys the stream immediately on abort (`499 agent_run_cancelled` or `422 agent_run_timeout`, zero `AgentRun` row). Attachment-free runs keep `createRunAbortControl` post-`createRun`.
- **Per-agent narrowing & malformed env vars:** `DefineAgentInput.attachmentLimits` clamps via `Math.min(agentLimit, deploymentLimit)`. Malformed env vars log a warning and fall back to defaults.
- **Cost accounting:** Provider multimodal token counts flow through `normalizeAiSdkUsage` → `computeRunCost` → existing `AgentRun.cost` (`MoneyColumns`). Excluding `audio/*` avoids misbilling (`usageNormalizer.ts:120-146`), and zero shadow OCR keeps spend 100% transparent. Multi-step tool loops re-send user `FilePart`s each step (mitigated by prompt caching; the 1-turn structured-output repair retry at `nativeAgentRunner.ts:865-877` does **not** re-attach `preResolvedAttachments`).

### 4. Trace Capture, Encryption, Rerun & Eval Replay

1. **Encrypted persistence (`AgentRun.inputAttachments`):**
   - Stamped immutably at `createRun` with `PersistedRunInputAttachment[]` (`{ attachmentId, as?, fileName, mimeType, fileSize, sha256, delivery: 'bytes' | 'text' }`; never raw bytes or text).
   - Encrypted via `agent_orchestrator/encryption.ts` (`{ field: 'input_attachments' }` on `agent_orchestrator:agent_run`) + a forward-only `buildEncryptionMapBackfillSql` migration (empty `down()`) for pre-existing tenants; read via `findOneWithDecryption` / `findWithDecryption`.
   - **Viewer-gated `GET /runs/[id]`:** Full `inputAttachments` stays internal for rerun/eval/corrections and excluded from `GET /runs` `list.fields`. `GET /runs/[id]` never serializes raw `run.inputAttachments`: when non-empty, it checks viewer `attachments.view` + `attachmentService.describeManyAuthorized({ attachmentIds, auth: viewerAuth, requirePrivateReadFeature: true, onDenied: 'omit' })` pinned to `{ tenantId: run.tenantId, orgId: run.organizationId }` (verified `sessionBoundUserId` for API-key viewers) and returns only currently permitted entries — failing closed to `[]` on denied/revoked/deleted entries or unavailable `attachmentService`.
   - **Privacy & data-exit:** `privacy.ts` erasure/retention covers `agent_runs`; `exportSubject` (`lib/privacy.ts:413-421`) adds `inputAttachments: run.inputAttachments ?? null`; `data-exit.ts` keeps `input_attachments` omitted from `allowFields` (matching `input`).
2. **Memory-safe observer & trace capture:**
   - **Pre-clone observer summarization (`agent-call-observer.ts`):** Summarize all AI SDK v7 (`ai@7.x`) file/image shapes to `{ type: 'file', mediaType, bytes, sha256 }` **before** `cloneForObserver` in **both** `toModelCallStartEvent` (`:163`) and `createSynthesizedModelCall().start()` (`:332`):
     - `{ type: 'data', data }` & bare `Uint8Array`/`ArrayBuffer`/`Buffer`/`data:` string → raw-byte `bytes` & `sha256`.
     - `{ type: 'url', url }` & bare `URL`/URL string (`FileUIPart.url`) → UTF-8 `bytes` & `sha256` of href (never raw signed URLs).
     - `{ type: 'text', text }` → UTF-8 `bytes` & `sha256` of text.
     - `{ type: 'reference', reference }` & bare `ProviderReference` → `bytes: 0` & `sha256` of canonical JSON.
   - **Defense-in-depth (`contentCapture.ts` & `nativeModelCallRecorder.ts`):** Extend `readFileSource`/`toBytes` (`contentCapture.ts:117-160`) for all shapes above; pass already-summarized `FilePartSummary` (`{ type: 'file', mediaType: string | null, bytes: number, sha256: /^[0-9a-f]{64}$/ }` with no raw source keys) through `sanitizeValue` unchanged (sanitizing only non-null `mediaType`) so `redactPiiStrings` (`CARD_RE`) cannot corrupt `sha256`; run the same file-part sanitizer in `nativeModelCallRecorder.onModelCallStart` before `hashCanonical` and retention (fixing `canonicalJsonStringify` at `agent-definition-hash.ts:26-54` dropping `Uint8Array`/`URL`).
   - At `captureLevel: 'full'`, `agent-trace-content` stores `FilePartSummary` for binary parts and scrubbed, cap-bounded (`OM_AGENT_TRACE_CONTENT_MAX_BYTES`) text for text files, sealed fail-closed via `sealArtifactPayload`.
   - **Non-PII budget-safe span & manifest telemetry:** Declare `om.input.attachments.{count,total_bytes,media_types,digests}` in `lib/trace/genAiAttributes.ts`. Root/first LLM `AgentSpan` (`lib/runtime/nativeTraceCapture.ts`) writes `count`, `total_bytes`, `media_types`, and adds `digests` (`sha256[]`) only when combined attributes stay within `SUMMARY_CHAR_LIMIT = 4000` (never `fileName`). `RunManifest` (`runManifest.ts`, `RUN_MANIFEST_MAX_CHARS = 4000`) writes only `count`, `total_bytes`, `media_types` (omitting `digests`). OTel (`genAiContent.ts`) already converts `FilePartSummary` safely.
3. **Shared `reconstructRunInputWithFiles` (`lib/runtime/fileInput.ts`):** Pure helper returning `businessInput` unchanged when `inputAttachments` is null/empty; otherwise `{ ...businessInput, __files: { attachments: inputAttachments.map(({ attachmentId, as }) => ({ attachmentId, ...(as ? { as } : {}) })) } }` (safely handling non-object legacy inputs).
4. **Rerun (`POST /runs/:id/rerun`):** Decrypts `sourceRun` via `findOneWithDecryption`, reconstructs `__files` **before** `runRouteMutationGuards`, executes under the rerunning caller's fresh auth context, maps `isAgentAttachmentError` via shared `agentAttachmentErrorResponse` in `agentRunHttp.ts` (preserving non-attachment rerun error shapes), logs a warning on SHA-256 drift, and stamps the new verified `sha256`.
5. **Eval cases, corrections, golden-match & replay:**
   - Both `evalCases.createFromRun` and `corrections.create` (`commands/corrections.ts`) call `reconstructRunInputWithFiles` (storing `{ attachmentId, as? }` only in encrypted `AgentEvalCase.input`; never `fileName`/`mimeType`/`sha256`/bytes).
   - Privileged `GET /eval-cases/[id]` and export routes (`eval.manage` / `eval.export`) return `AgentEvalCase.input` verbatim so workbench edits and `hashManifest` digests stay intact; eval replay always re-authorizes live (residual risk documented in `Risks`).
   - `canonicalInputKey` (`lib/eval/canonicalInputKey.ts`) normalizes `__files` **only at top level** (stripping empty `attachments: []`, `ocrText: false`, empty `as`, sanitizing `as` basename) so nested `hashManifest` (`manifest.ts:186`) and attachment-free keys stay byte-identical; `evalRuntimeService.ts` hashes `reconstructRunInputWithFiles(run.input, run.inputAttachments)`.
   - `evalReplayService.ts` maps `'api_key:<uuid>'` `triggeredBy` to `{ kind: 'api_key', apiKeyId, ownerUserId: null }` at **both** `resolveRunAsForAgent` (`:637`) and `runtime.run` (`:666`, widening `AgentRuntimeLike` `invoker` to `AgentInvoker`), and uses `principalSelf.agentUserId` for `'ci'`.
   - `modelReplay.ts` `requestKey(options)` canonicalizes `<untrusted_attachment nonce="[0-9a-f]+">` (and closing tags) to a stable placeholder so per-run nonces never cause `model_fixture_request_mismatch`.

### 5. Agent Capability Declaration & PR #14313 Alignment

- **`defineAgent.ts` & `externalAgentRunner.ts`:** Add optional `acceptedMediaTypes?: AiAgentAcceptedMediaType[]` (deduplicated, validated) and `attachmentLimits?: AgentAttachmentLimits`. Reject both when `runtime === 'external'`. Update `ExternalAgentRunDispatcher.run` (`externalAgentRunner.ts:100`) to use `parseFileInputStrict` and reject non-empty `__files` (`422 agent_attachment_not_accepted`) or malformed `__files` (`422 agent_attachment_envelope_invalid`). For native agents, forward `acceptedMediaTypes` to `defineAiAgent` and append a static untrusted-attachment instruction to `systemPrompt` (`defineAgent.ts:439-445`) when non-empty (leaving `entry.instructions` clean).
- **Definition hashing (`lib/trace/definitionHash.ts:30-38`):** Hash `acceptedMediaTypes` and `attachmentLimits` in `computeCodeAgentDefinitionHash` only when non-empty/defined (zero hash churn for existing agents).
- **File-defined agents:** Add `acceptedMediaTypes` to `LIST_KEYS` in `agentMarkdown.ts` and `packages/cli/src/lib/generators/extensions/agent-files.ts`, emit on `FileAgentDescriptor`, hydrate in `loadFileAgents`, and update `buildFileAgentAiDefinition` (`fileAgentNative.ts:202-248`) to forward `acceptedMediaTypes` and append the static untrusted-attachment instruction to `systemPrompt`.
- **Agents discovery API:** Surface additive `acceptedMediaTypes: AiAgentAcceptedMediaType[]` (default `[]`) on `GET /api/agent_orchestrator/agents` and `/agents/[id]` (decoupled from `files.enabled` and PR #14313).
- **`aiAgentRunDispatcher.ts`:** Map `isAgentAttachmentError` and `AttachmentStorageConfigurationError` (`503`, `'ATTACHMENT_STORAGE_CONFIGURATION_INVALID'`) to `AiAgentDispatchDeniedError('agent_attachment_error', agentId, undefined, { httpStatus, detailCode })` (`API Contracts §4`).

### 6. Commands, Undo, Cache & Query Budget

- **Commands & Undo:** `agent_orchestrator.runs.create` accepts additive optional `inputAttachments?: PersistedRunInputAttachment[] | null` (append-only, undo N/A). `evalCases.createFromRun` and `corrections.create` preserve `__files` via `reconstructRunInputWithFiles` (append-only, `replayable: false`). No new mutating commands; attachment resolution is read-only.
- **Cache:** Attachment authorization is **never cached** across requests (immediate revocation/deletion effect). `runs.create` keeps `invalidateAgentRunCache`.
- **Query budget (pinned by Step 3 unit tests):**
  - **Phase A (`describeManyAuthorized`, `O(1)` batched):** `1` `Attachment` query + `1` `AttachmentPartition` query + `1` shared `AttachmentAccessContext` (`projectSubject` once per batch) + `primeAttachmentParentFeatures` + per-request owner-resolver cache.
  - **Phase B (`readAuthorized`, deliberate fresh per-file check):** Sequential per file (`N <= 5` default, `20` hard cap) with a fresh `AttachmentAccessContext` (`1` `Attachment` + `1` `AttachmentPartition` + `1` `projectSubject` + applicable owner/parent queries per file) so mid-flight revocations/deletions always fail closed before streaming bytes.

### 7. Cross-Module Seams & Decoupling

| Peer module | Sanctioned surface | Strictly additive change | Absent-peer / caller behavior |
|---|---|---|---|
| `@open-mercato/core/modules/attachments` | DI `attachmentService`, `LegacyPublicStorageDriver`, `data/attachment-access.ts` | Read-only `describeManyAuthorized` & `readAuthorized` (`API Contracts §4`, `Architecture §1, §3, §6`); `LegacyPublicStorageDriver.readStream`. | `NativeAttachmentResolver` resolves inside `try/catch`; absent service or missing optional methods → `503 agent_attachment_service_unavailable`; `GET /runs/[id]` → `inputAttachments: []`. Attachment-free runs never touch `attachmentService`. |
| `@open-mercato/ai-assistant` & `@open-mercato/shared` | `runAiAgentObject`, `agent-call-observer.ts`, `agent-run-dispatcher.ts`, `LlmModelInfo`, `model-factory.ts` | `preResolvedAttachments`, pre-clone AI SDK v7 observer summarization (both paths), `inputModalities`, exported `resolveModelSelection` + `resolveAgentTargetModelMetadata`, `'agent_attachment_error'` + `run-object` mapper (`API Contracts §4`). | Existing `attachmentIds` callers keep identical model requests and lightweight `runCapture`; non-lightweight `input.observe` observers receive `FilePartSummary` instead of raw binary/base64. |
| `@open-mercato/core/modules/workflows` & `agent_orchestrator` processes | `executeInvokeAgent` (`activity-executor.ts:1810-1812`) & `validateAgainstInputSchema` (`commands/processes.ts:40-59`) | Preserve `key === '__files'` in `workflowContext`; strip top-level `__files` before `ProcessDefinition.inputSchema` validation (keeping it on `resolvedInput`). | Other `__*` keys remain stripped; other unknown process fields still fail `400`. |

## 📝 Data Model

### Entity Change: `AgentRun` (`agent_runs`)

Add one nullable column in `packages/enterprise/src/modules/agent_orchestrator/data/entities.ts` via stacked MikroORM migration (`yarn db:generate` + `migrations/.snapshot-open-mercato.json`):

```typescript
export type PersistedRunInputAttachment = {
  attachmentId: string // FK id → attachments.id (no cross-module ORM relation)
  as?: string | null
  fileName: string
  mimeType: string
  fileSize: number
  sha256: string
  delivery: 'bytes' | 'text'
}

// On AgentRun (packages/enterprise/src/modules/agent_orchestrator/data/entities.ts):
@Property({ name: 'input_attachments', type: 'jsonb', nullable: true })
inputAttachments?: PersistedRunInputAttachment[] | null
```

- **Tenancy & relations:** Inherits `AgentRun`'s mandatory `tenant_id`/`organization_id` and append-only immutability; plain UUID FK only (no ORM relation to `Attachment`).
- **Encryption & backfill:** Add `{ field: 'input_attachments' }` to `agent_orchestrator:agent_run` in `encryption.ts` (`encryption-map-entity-ids.test.ts` green) + forward-only `buildEncryptionMapBackfillSql` migration with empty `down()` (mirroring `Migration20261215213000_agent_run_review_encryption.ts`); read via `findOneWithDecryption`/`findWithDecryption`.
- **Privacy & data-exit:** `exportSubject` (`lib/privacy.ts:413-421`) projects `inputAttachments: run.inputAttachments ?? null`; `data-exit.ts` omits `input_attachments` from `allowFields`.
- **Indexes & money:** No new indexes (PK-only reads, `<= 20` entries ~2–4 KiB) and no new money columns (reuses `AgentRun.cost` `MoneyColumns`).

```mermaid
flowchart LR
    classDef newEntity fill:#2f6feb,color:#fff,stroke:#1b4fb0
    classDef existingEntity fill:#e5e7eb,color:#111,stroke:#9ca3af

    entity_1["AgentRun (+input_attachments jsonb, encrypted)"]:::newEntity
    entity_2["Attachment (core/attachments)"]:::existingEntity
    entity_3["AgentSpan (non-PII om.input.attachments.*)"]:::existingEntity
    entity_4["AgentEvalCase (encrypted input.__files)"]:::existingEntity

    entity_1 -->|"0-n FK id only (no ORM relation)"| entity_2
    entity_1 -->|"1-n"| entity_3
    entity_1 -.->|"promoted / corrected to"| entity_4
```

## 📝 API Contracts

### 1. Reserved `__files` Input Envelope (`lib/runtime/fileInput.ts`)

Unchanged wire shape (`agentFileInputSchema`), strictly parsed via `parseFileInputStrict(rawInput)`:

```typescript
export const agentFileInputSchema = z.object({
  attachments: z.array(z.object({
    attachmentId: z.string().uuid(),
    as: z.string().max(255).optional(),
    ocrText: z.boolean().optional(), // true rejected on native with agent_attachment_envelope_invalid
  })).max(20),
}).strict()
```

- Absent `'__files'` → `{ input: rawInput, files: null }`; empty `{ attachments: [] }` → no attachment checks required; invalid shape, unknown keys, non-UUID, `> 20` items, duplicate `attachmentId`, or `ocrText: true` → `AgentAttachmentError('agent_attachment_envelope_invalid')`.

### 2. HTTP Doors (`agentRunHttp.ts` + Route Handlers + `openApi`)

Consistent typed attachment & storage errors across all three doors:
- `POST /api/agent_orchestrator/agents/[id]/run` (`requireAuth: true`, `agent_orchestrator.agents.run`)
- `POST /api/agent_orchestrator/agent-api/agents/[id]/run` (`requireAuth: false`, IP rate limit + Bearer agent token; add `attachmentStorageErrorSchema` to `openApi` `503` responses and pin existing localized `503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID` via `isCrudHttpError` in `agentRunHttp.ts:217`)
- `POST /api/agent_orchestrator/runs/[id]/rerun` (`requireAuth: true`, `agent_orchestrator.agents.run`; reconstructs `__files` before `runRouteMutationGuards`, maps `isAgentAttachmentError` via shared `agentAttachmentErrorResponse` + existing `attachmentStorageErrorResponse`)

Error schemas exported in `agentRunHttp.ts` and each route's `openApi` `responses`:
- `403`: `{ error: string, code: 'agent_attachment_access_denied' }`
- `404`: `{ error: string, code: 'agent_attachment_not_found' }`
- `422`: `{ error: string, code: 'agent_attachment_envelope_invalid' | 'agent_attachment_not_accepted' | 'agent_attachment_limit_exceeded' | 'agent_attachment_unsupported_type' | 'agent_attachment_empty_content' | 'agent_attachment_model_unsupported' | 'agent_attachment_unreadable', attachmentId?: string }` (`attachmentId` omitted on `403`/`404` and when `exposeReason: false` on `/agent-api`)
- `503`: `attachmentStorageErrorSchema` (`code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID'`) or `{ error: string, code: 'agent_attachment_service_unavailable' | 'agent_attachment_bounded_read_unsupported' }`
- `504`: `{ error: string, code: 'agent_attachment_access_timeout' }`

### 3. Run Detail & Agent Discovery APIs (`openApi` updates)

- `GET /api/agent_orchestrator/runs/[id]` (`agent_orchestrator.trace.view`): `run.inputAttachments` is `null` if the run had no attachments, or the viewer-authorized subset of `PersistedRunInputAttachment[]` filtered per `Architecture §4.1` (`[]` on denied/revoked/deleted/unavailable). `GET /api/agent_orchestrator/runs` continues excluding `input_attachments` from `list.fields`.
- `GET /api/agent_orchestrator/agents` & `/agents/[id]`: additive `acceptedMediaTypes: ('image' | 'pdf' | 'file')[]` (default `[]`).

### 4. Additive Peer Contracts

**`AttachmentService` (`packages/core/src/modules/attachments/lib/attachment-service.ts`):**
```typescript
export type AuthorizeAttachmentReadInput = {
  attachmentId: string
  auth: NonNullable<AuthContext>
  requirePrivateReadFeature?: boolean // defaults to true on *Authorized methods
  maxBytes?: number                   // pre-checked on fileSize + bounded driver.readStream; throws 503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED (never calls driver.read) if !supportsBoundedStreamRead(driver)
  signal?: AbortSignal                // checked before/during driver.readStream; destroys stream immediately on abort
}

export type AuthorizeManyAttachmentsInput = {
  attachmentIds: readonly string[]
  auth: NonNullable<AuthContext>
  requirePrivateReadFeature?: boolean // defaults to true
  onDenied?: 'throw' | 'omit'         // defaults to 'throw'; 'omit' for viewer filtering (GET /runs/[id])
}

export type AuthorizedAttachmentMetadata = {
  id: string
  fileName: string
  mimeType: string
  fileSize: number
  partitionCode: string
  entityId: string
  recordId: string
}

export type AuthorizedAttachmentContent = AuthorizedAttachmentMetadata & {
  buffer: Buffer
}

// Strictly read-only (zero em.flush()); enforce non-null (tenantId, organizationId) DB pinning,
// assertAttachmentStoragePartitionExists, and partitionMatchesScope(partition, auth.tenantId, auth.orgId):
describeManyAuthorized?(input: AuthorizeManyAttachmentsInput): Promise<AuthorizedAttachmentMetadata[]>
readAuthorized?(input: AuthorizeAttachmentReadInput): Promise<AuthorizedAttachmentContent>
```

**`RunAiAgentObjectInput` (`packages/ai-assistant/src/modules/ai_assistant/lib/agent-runtime.ts`):**
```typescript
export type AiPreResolvedAttachmentPart =
  | { kind: 'file'; attachmentId: string; fileName: string; mediaType: string; data: Uint8Array }
  | { kind: 'text'; attachmentId: string; fileName: string; mediaType: string; textContent: string }

// Additive optional field on RunAiAgentObjectInput:
preResolvedAttachments?: readonly AiPreResolvedAttachmentPart[]
```
When non-empty, `runAiAgentObject` skips `resolveAttachmentPartsForAgent` and `appendAttachmentSummary` (system prompt untouched), sets `runPromptContext.attachmentCount = preResolvedAttachments.length`, computes `extractLatestUserText(normalizedMessages)` before injection, runs `convertToModelMessages(...)`, and appends `kind: 'file'` as `ModelMessage` `FilePart`s (`Uint8Array`) and `kind: 'text'` wrapped in escaped `<untrusted_attachment>` tags to the last user `ModelMessage`.

**`resolveAgentTargetModelMetadata` (`packages/ai-assistant/src/modules/ai_assistant/lib/agent-runtime.ts`):**
```typescript
export type ResolveAgentTargetModelMetadataInput = {
  agentId: string
  agent?: Pick<
    AiAgentDefinition,
    'id' | 'moduleId' | 'defaultModel' | 'defaultProvider' | 'allowRuntimeOverride' | 'allowRuntimeModelOverride'
  >
  container?: AwilixContainer
  tenantId: string | null
  organizationId: string | null
  modelOverride?: string
  providerOverride?: string
  requestOverride?: { providerId?: string | null; modelId?: string | null; baseURL?: string | null } | null
  env?: EnvLookup
}

export type ResolvedAgentTargetModelMetadata = {
  providerId: string
  modelId: string
  inputModalities?: readonly ('text' | 'image' | 'pdf')[]
}

export async function resolveAgentTargetModelMetadata(
  input: ResolveAgentTargetModelMetadataInput,
): Promise<ResolvedAgentTargetModelMetadata | null>
```
- **Single source of truth:** Loads `resolveRuntimeModelOverride` (`:1650`) and `resolveTenantAllowlistSnapshot` (`:1413`), builds the identical `AiModelFactoryInput` as `resolveAgentModel` (`:1237-1251`, including `moduleId` & `resolveAllowRuntimeOverride(agent)`), calls exported `resolveModelSelection(factoryInput, llmProviderRegistry, env)` (`model-factory.ts:593`, no `resolveApiKey`/`createModel`), and looks up `inputModalities` on `allowlistResult.provider.defaultModels`.
- **Offline replay (`getModelFactoryOverride()`):** Never invokes the override callback or `registry.resolveFirstConfigured()`; resolves catalog metadata from overrides/env/defaults (or `null` if none).
- **Non-replay `no_provider_configured`:** Returns `null` so `runAiAgentObject` surfaces the existing `503 no_provider_configured` unchanged.

**`AiAgentDispatchDeniedError` (`packages/ai-assistant/src/modules/ai_assistant/lib/agent-run-dispatcher.ts`):**
```typescript
export type AiAgentDispatchDeniedCode =
  | 'agent_invoke_denied'
  | 'agent_principal_missing'
  | 'agent_call_settings_unsupported'
  | 'agent_attachment_error'

export type AiAgentDispatchAttachmentHttpStatus = 403 | 404 | 422 | 503 | 504

export type AiAgentDispatchDeniedOptions = {
  httpStatus?: AiAgentDispatchAttachmentHttpStatus
  detailCode?: string
}

// Additive optional 4th constructor param + readonly fields on AiAgentDispatchDeniedError:
// constructor(code, agentId, message?, options?: AiAgentDispatchDeniedOptions)
// readonly httpStatus?: AiAgentDispatchAttachmentHttpStatus
// readonly detailCode?: string
```
- `POST /api/ai_assistant/ai/run-object` (`api/ai/run-object/route.ts:271-275`) maps `error.code === 'agent_attachment_error'` to `jsonError(status, message, error.detailCode ?? 'agent_attachment_error')` (`status` in `403 | 404 | 422 | 503 | 504`, default `422`; static non-disclosing message per status). `agent-tool.ts:194-196` already maps it to `AgentToolError('AGENT_POLICY_DENIED', spec.agentId, error.code)`.

### 5. Internationalization (i18n)

- Internal errors use the `[internal]` prefix; HTTP errors use localized `agent_orchestrator.errors.attachments.*` keys via `resolveTranslations()` across `en/pl/de/es/ko.json` (`yarn i18n:check-sync` + `yarn i18n:check-usage`). Map all 12 `agent_attachment_*` codes in `components/playgroundRunError.ts` (`RUN_ERROR_MESSAGE_KEYS`).
- **Non-disclosure:** Localized messages MUST NEVER echo `fileName`, `storagePath`, `partitionCode`, or `requiredFeatures`.

## 📝 Edge Cases & Failure Scenarios

| Scenario | Trigger | Observable behavior |
|---|---|---|
| Cross-tenant, cross-org, or global `(null, null)` ID (even by superadmin) | Foreign or global UUID | Non-null `(tenantId, organizationId)` DB pinning → `404 agent_attachment_not_found`, zero bytes read, no `AgentRun`. |
| Regular API key references creator's private `documents`/`messages` file | Key caller passes creator's attachment UUID | Unverified `ownerUserId` never passed → evaluated strictly as `api_key:<keyId>` → `404 agent_attachment_not_found`. |
| Agent principal or human caller lacks `attachments.view` in `intersect` mode | Either side missing `attachments.view` | `effectiveAcl` intersection drops `attachments.view` → `403 agent_attachment_access_denied` pre-DB-lookup. |
| Caller RBAC `organizations` excludes run org vs. `['__all__']` wildcard | Mis-scoped caller vs. non-superadmin all-org user | `loadInvokerAcl` yields empty ACL (`403`) on exclusion, while accepting `'__all__'` so all-org users retain full tool & attachment ACLs. |
| Private `documents:document` shared with caller but not agent principal | User runs agent with bound principal on own doc | `effectiveAcl` passes `attachments.view`; `describeManyAuthorized` evaluates `documents.document-attachments` as invoker → allowed. |
| Headless scheduled/event process without `attachments.view` in grant | Scheduled `ProcessDefinition` runs with `__files` | Workflow `effectiveUserId` lacks `attachments.view` → `403 agent_attachment_access_denied`. |
| Headless workflow or unbound API key references `messages:message` attachment | Non-user principal passes message attachment | `messages.message-attachments` denies → `404 agent_attachment_not_found`. |
| Prompt-injected primary agent calls `delegate_agent` with `__files` | Nested sub-run attempts attachment read | `parentRunId ?? getCurrentRunId()` check fails immediately → `422 agent_attachment_not_accepted`; tool returns `{ error: err.code }` only. |
| Mixed batch (1 valid + 1 unauthorized/oversized file) | Multi-file `__files.attachments` | Phase A validates all items before Phase B reads any bytes → atomic rejection, zero bytes read. |
| Stale `Attachment.fileSize` or multi-file blobs exceeding remaining run budget | Out-of-sync metadata across 1..N files | Phase B passes `Math.min(perTypeLimitBytes, maxTotalBytes - totalBytesRead)` into bounded `driver.readStream` → `stream.destroy()` + `422 agent_attachment_limit_exceeded` (0-byte → `422 agent_attachment_empty_content`). |
| Driver fails `supportsBoundedStreamRead(driver)` | Custom driver without `readStream` or `streamingDownload: true` | `readAuthorized` refuses without calling `driver.read` → `503 agent_attachment_bounded_read_unsupported`. |
| `runtime: 'external'` agent receives `__files` | Caller passes `__files` to external agent | `ExternalAgentRunDispatcher` rejects non-empty (`422 agent_attachment_not_accepted`) or malformed (`422 agent_attachment_envelope_invalid`), zero external calls. |
| Strict `ProcessDefinition` `inputSchema` (`additionalProperties: false`) + `__files` | Single-agent process start with `__files` | `validateAgainstInputSchema` strips top-level `__files` before schema check (other unknown fields still `400`), preserving `__files` on `resolvedInput`. |
| Trace viewer denied by owner policy or after revocation calls `GET /runs/[id]` | `trace.view` viewer lacks attachment access | Live viewer `attachments.view` + `describeManyAuthorized(..., { onDenied: 'omit' })` → `inputAttachments: []`, zero leaked metadata. |
| Binary file renamed `.txt` (`text/plain`) | Mislabeled upload | `TextDecoder('utf-8', { fatal: true })` / NUL check fails → `422 agent_attachment_unsupported_type`. |
| Prompt injection inside `.txt`/`.csv`/`.json` attachment | Malicious text upload | `GuardrailService.checkInput()` (`sourceKind: 'document'`, `sourceRef: attachmentId`) → `AgentGuardrailCheck`; blocking rule fails run with `422 guardrail_blocked`. |
| Storage misconfigured (`OM_ATTACHMENT_STORAGE_POLICY=strict`, missing partition) | Storage fault in Phase A or B | `AttachmentStorageConfigurationError` rethrows unmodified → `503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID` across all 3 doors; no capacity retry. |
| Owner-policy resolver or subject projection times out (`504`) | Slow RBAC/resolver | Mapped to `504 agent_attachment_access_timeout`. |
| Text-only model (default, env, tenant override, allowlist substitution, or request override) | Image/PDF to text-only model (or no provider outside replay) | `resolveAgentTargetModelMetadata` rejects `422 agent_attachment_model_unsupported` pre-Phase-B; non-replay `no_provider_configured` returns `null` (preserving `503`); unlisted model refusal hits runtime backstop `422`. |
| Original attachment deleted before rerun | Rerun on old run | Reconstructed `__files` fails `describeManyAuthorized` → `404 agent_attachment_not_found` (never runs ungrounded). |
| CLI `'ci'` eval run without provisioned agent principal | Sentinel `'ci'` as `actingUserId` | Rejected cleanly with `403 agent_attachment_access_denied` (no UUID cast error). |
| `TENANT_DATA_ENCRYPTION` enabled and KMS unavailable during trace offload | Trace upload encryption fails | `sealArtifactPayload` fails closed (`encryption_unavailable`); run still returns with zero plaintext written. |

## 📝 Risks & Impact Review

| Risk | Severity | Affected area | Mitigation | Residual risk |
|---|---|---|---|---|
| **Multi-step tool-loop cost multiplication** | High | Token spend / billing | Defaults (`5` files, `10 MiB` PDF, `20 MiB` total), per-agent narrowing, zero shadow OCR, no re-attach on output-repair turn, existing `loop.maxSteps` / `OM_AGENT_RUN_TIMEOUT_MS`, provider prompt caching. | High `maxSteps` on providers without prompt caching can multiply input tokens up to `K×`; monitor via `AgentRun.cost` & `om.cost.micros`. |
| **Node RSS spike under concurrent multimodal runs** | High | Process stability | Phase A pre-checks; Phase B remaining-budget bounded streaming + mandatory `supportsBoundedStreamRead` refusal; `OM_AGENT_MAX_CONCURRENT_RUNS` semaphore; direct `Uint8Array` `FilePart`s (no base64 `FileUIPart`); pre-clone observer summarization in both paths; summary-only recorder. | Provider HTTP JSON base64 serialization temporarily buffers ~2.3× raw bytes (~46 MiB peak per 20 MiB run); small containers should tune total-bytes and concurrency env vars. |
| **Multimodal prompt injection & sub-agent exfiltration** | High | Proposals / integrity | Opt-in `acceptedMediaTypes`; nested `delegate_agent` `__files` block; text guardrail screening (`sourceKind: 'document'`) + escaped nonce-delimited user-message framing; propose-only architecture + `agentNoBypassSubscriber`. | Visual prompt injection in pixels/PDF graphics cannot be regex-screened; mitigated structurally by human disposition and fail-closed auto-approval thresholds. |
| **Cross-tenant / API-key / owner-policy bypass** | Critical | Multi-tenant security | All reads route exclusively via read-only `attachmentService.describeManyAuthorized`/`readAuthorized` with non-null scope pinning, `effectiveAcl` `attachments.view`, verified-only `sessionBoundUserId`, `requirePrivateReadFeature`, owner/parent ACLs, and `enforcesOwnerAccessOnDirectReads = true`. | Human caller may intentionally pass their own shared file to an agent whose principal holds `attachments.view` (per Q2); mitigated by `effectiveAcl` tool scoping and encrypted audit trail. |
| **PII leakage in traces, logs, or APIs** | Medium | Privacy / GDPR | `AgentRun.inputAttachments` encrypted at rest, excluded from `GET /runs` and `data-exit.ts`, and live-filtered per viewer on `GET /runs/[id]`; spans, `RunManifest`, `AgentGuardrailCheck.evidence`, and errors omit `fileName`; eval cases store only `{ attachmentId, as? }`. | (1) At `captureLevel: 'full'`, encrypted `agent-trace-content` (`om.llm_request.v1`) stores `fileName` and scrubbed/cap-bounded text of UTF-8 text attachments (never binary bytes), gated by default-OFF `trace.view_content`, tenant DEK, access logs, and retention. (2) Privileged `eval.manage`/`eval.export` callers on `GET /eval-cases/[id]` and export endpoints can read `input.__files` (`{ attachmentId, as? }`) without per-attachment ACL so workbench edits and `hashManifest` stay intact (no `fileName`/`sha256`/bytes; replay re-authorizes live). (3) Org-scoped `processes.view` callers on `GET /executions/[id]` can read caller-supplied `{ attachmentId, as? }` on encrypted `ProcessInstance.input` (excluded from list; no resolved `fileName`/`sha256`/bytes; `INVOKE_AGENT` re-authorizes live). |
| **Offline eval replay drift** | Medium | CI eval reliability | `modelReplay.ts` canonicalizes `<untrusted_attachment nonce="...">`; pure Phase A model lookup consumes zero replay slots; top-level-only `canonicalInputKey` preserves `hashManifest`. | Offline replay requires the attachment row in test DB until portable inline fixture bundles ship later. |
| **Model capability catalog staleness** | Medium | UX / reliability | Static `inputModalities` covers built-in models; unlisted models rely on the runtime provider-refusal backstop (`422`). | Unusual third-party refusal wording could fall through to `500 agent_run_failed` until added. |
| **Implicit activation of `inbox_ops` inbound attachment ingestion** | Medium | Ops / tenant quota / queues | Declaring `enforcesOwnerAccessOnDirectReads = true` empties `listUnguardedAttachmentReaders()`, lifting the hold from `upgrade-notes/unreleased/2026-11-09-inbox-ops-inbound-attachments.md`. Disclosed in `Migration & Backward Compatibility` and Step 17 upgrade notes (require `inbox-ops-attachment-ingest` worker, quota + `RESEND_API_KEY` check, or `INBOX_OPS_ATTACHMENTS_ENABLED=false`). | Upgrading without starting the `inbox-ops-attachment-ingest` worker or setting `INBOX_OPS_ATTACHMENTS_ENABLED=false` leaves inbound emails with attachments stuck `pending`. |

## Migration & Backward Compatibility

- **Additive public surfaces (`BACKWARD_COMPATIBILITY.md`):**
  - `AttachmentService` (`describeManyAuthorized`, `readAuthorized`) & `LegacyPublicStorageDriver.readStream`: strictly additive optional read-only methods; existing callers untouched.
  - `RunAiAgentObjectInput.preResolvedAttachments`, `LlmModelInfo.inputModalities`, exported `resolveModelSelection` + `resolveAgentTargetModelMetadata`, `AiAgentDispatchDeniedCode` (`'agent_attachment_error'` + `{ httpStatus, detailCode }` + `run-object` HTTP mapper): strictly additive.
  - `agent-call-observer.ts` pre-clone summarization (both paths): existing `attachmentIds` callers keep identical model requests and lightweight `runCapture`; non-lightweight `input.observe` observers now receive `FilePartSummary` instead of raw binary/base64.
  - `executeInvokeAgent` & `validateAgainstInputSchema`: preserve only `__files`; all other `__*` keys stay stripped and other unknown process fields still fail `400`.
- **Pre-GA `agent_orchestrator` changes:** Stacked nullable `agent_runs.input_attachments` migration + forward-only `buildEncryptionMapBackfillSql` migration (empty `down()`); conditional `definitionHash` hashing (zero churn for existing agents); `resolveCallerAcl` now enforces org membership via `loadInvokerAcl` (with `'__all__'` wildcard support) on all native runs including attachment-free runs; strict `__files` rejection on native and `runtime: 'external'`.
- **Operational side effect on `inbox_ops`:** Adding `enforcesOwnerAccessOnDirectReads = true` in Step 10 makes `listUnguardedAttachmentReaders()` return `[]`, automatically enabling Resend inbound email attachment ingestion per `upgrade-notes/unreleased/2026-11-09-inbox-ops-inbound-attachments.md`. Operators running both modules MUST run workers for `inbox-ops-attachment-ingest`, check tenant quota and `RESEND_API_KEY` permissions, or set `INBOX_OPS_ATTACHMENTS_ENABLED=false`.
- **Upgrade & compatibility records (Step 17):** Ship both the `upgrade-notes/unreleased/` fragment AND the permanent `upgrade-notes/compatibility-records/{YYYY-MM-DD}-native-agent-input-attachments.md` record (`BACKWARD_COMPATIBILITY.md` → Change Records & `UPGRADE_NOTES.md` item 2, covering all non-Pre-GA contract surfaces and `inbox_ops` activation).
- **Rollback:** Immediate via `OM_AGENT_NATIVE_ATTACHMENT_MAX_COUNT=0` (or omitting `acceptedMediaTypes`); nullable `input_attachments` is forward/backward safe.

## 📋 Phasing

- **Phase 1 — Additive Core & AI-Assistant Seams (MVP Foundation):** Add `describeManyAuthorized`/`readAuthorized` + `LegacyPublicStorageDriver.readStream`, `inputModalities` + `resolveAgentTargetModelMetadata`, `preResolvedAttachments` + pre-clone observer summarization + `'agent_attachment_error'` (`run-object` mapper), and `__files` pass-through in `executeInvokeAgent` + `commands/processes.ts`.
  - **Depends on:** None (may land ahead of PR #14316).
  - **Exit gate:** `invoke-agent-context-files.characterization.test.ts`, `attachment-service.authorized.test.ts`, `agent-call-observer` / `agent-runtime` / `agent-run-dispatcher.test.ts` / `run-object/__tests__/route.test.ts` / `agent-tool.test.ts`, strict process `inputSchema` tests, and package typechecks (`shared`, `core`, `ai-assistant`, `enterprise`) pass.
- **Phase 2 — Native Attachment Resolver, Agent Opt-In & Error Contract (MVP Core):** Add `acceptedMediaTypes`/`attachmentLimits` (code + `AGENT.md` + discovery API), `loadInvokerAcl` `'__all__'` + `resolveCallerAcl` + lazy API-key session verification, `NativeAttachmentResolver`, `NativeAgentRunner`/`ExternalAgentRunDispatcher`/`delegate_agent`/`aiAgentRunDispatcher`/HTTP door wiring, `data/attachment-access.ts`, `.env.example` + template sync, and localized error mapping. *(Interim Phase 2→3 limit: until Phase 3 persists `inputAttachments`, reruns and run-promoted eval cases do not carry forward prior attachments; ship Phases 2 and 3 together before enabling production attachment agents needing rerun/eval continuity.)*
  - **Depends on:** Phase 1 AND **PR #14316 merged** (hard precondition for Steps 6, 10, 11).
  - **Exit gate:** `yarn generate`, `yarn template:sync`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn workspace @open-mercato/cli test agent-files`, `native-attachment-envelope.characterization.test.ts`, Phase 2 unit suites (`NativeAttachmentResolver`, `loadInvokerAcl`, `aiAgentRunDispatcher`, `playgroundRunError`, `/agent-api` 503, real-declaration `listUnguardedAttachmentReaders()`), and `@open-mercato/enterprise` typecheck pass.
- **Phase 3 — Encrypted Provenance, Viewer-Gated Detail, Memory-Safe Traces, Rerun & Eval Replay:** Add stacked `input_attachments` migration + forward-only `buildEncryptionMapBackfillSql` migration + `encryption.ts` + `lib/privacy.ts` `exportSubject` + viewer-filtered `GET /runs/[id]`; harden `contentCapture.ts`/`nativeModelCallRecorder.ts`/`nativeTraceCapture.ts`/`RunManifest`; wire `reconstructRunInputWithFiles` into rerun, `evalCases.createFromRun`, `corrections.create`, top-level `canonicalInputKey`, `evalReplayService.ts`, and `modelReplay.ts`.
  - **Depends on:** Phase 2.
  - **Exit gate:** `encryption-map-entity-ids.test.ts`, `input_attachments` backfill unit test, `lib/__tests__/privacy.test.ts`, `GET /runs/[id]` viewer-ACL tests, `contentCapture`/`nativeModelCallRecorder`/`nativeTraceCapture` tests, `native-attachment-rerun-eval.characterization.test.ts`, `canonicalInputKey`/`hashManifest`/`evalReplayService`/`modelReplay` tests, and `@open-mercato/enterprise` typecheck pass.
- **Phase 4 — Integration Tests, Docs, Upgrade Notes & Capability Archive:** Add `OM_INTEGRATION_TEST` fixture agents (`agent_examples/ai-agents.ts` + template mirror), ship 3-tier `TC-AGENT-ATT-001-native-attachments.spec.ts` + `.ai/qa/gated-integration-tests.md` registration, update `agents.mdx` (lines 364 & 413), author both upgrade/compatibility records, run full validation gate, and archive `.ai/specs/capabilities/native-agent-input-attachments.md`.
  - **Depends on:** Phase 3.
  - **Exit gate:** `TC-AGENT-ATT-001` (shared-instance ungated + `startIsolatedAppInstance` env-gated passing in `yarn test:integration:ephemeral` / CI with `OM_INTEGRATION_TEST=true` and zero provider secrets; live-provider cases passing with a provider key and registered in `.ai/qa/gated-integration-tests.md`), `template-env-parity.test.ts`, and full Step 18 validation gate pass, with all docs/records/capability files committed.

*(Deferred: portable DB-less file-fixture bundles for CI offline evals, `POST /api/ai_assistant/ai/run-object` `attachmentIds` bridging for AO agents, external-runtime delivery, UI file picker, `resultKind: 'artifact'`.)*

## 📋 Implementation Plan

### Phase 1 — Additive Core & AI-Assistant Seams

**Depends on:** None (may land ahead of PR #14316). **Exit gate:** Phase 1 suites + package typechecks green (see `Phasing`).

1. **Characterize workflow `INVOKE_AGENT` `__files` filtering:** Add `packages/core/src/modules/workflows/lib/__tests__/invoke-agent-context-files.characterization.test.ts` pinning current stripping of `__files` and `__*`, run green on unchanged code, commit alone.
2. **Preserve `__files` in `executeInvokeAgent` & strict process `inputSchema`:** Update `packages/core/src/modules/workflows/lib/activity-executor.ts:1810-1812` to preserve `key === '__files'` (keeping other `__*` stripped) and `validateAgainstInputSchema` (`packages/enterprise/src/modules/agent_orchestrator/commands/processes.ts:40-59`) to strip top-level `__files` before `compiled.safeParse` (leaving it on `resolvedInput`, still rejecting other unknown keys with `400`). Update Step 1 test + add strict `additionalProperties: false` process test.
3. **Add `describeManyAuthorized` & `readAuthorized` to `AttachmentService` + `LegacyPublicStorageDriver.readStream`:** Implement both read-only methods in `packages/core/src/modules/attachments/lib/attachment-service.ts` per `Architecture §1, §3, §6` & `API Contracts §4`, and add `readStream` to `packages/core/src/modules/attachments/lib/drivers/legacyPublicDriver.ts` (mirroring `localDriver.ts:113-119`). Add `packages/core/src/modules/attachments/lib/__tests__/attachment-service.authorized.test.ts` covering scope/global isolation, `partitionMatchesScope`, `attachments.view`, `documents`/`messages` resolvers, `onDenied: 'omit'`, `LegacyPublicStorageDriver.readStream`, `maxBytes` stale-`fileSize` stream abort (`stream.destroy()`), `signal` abort, drivers failing `supportsBoundedStreamRead` (`503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED`, zero `driver.read` calls), `504` timeouts, zero `em.flush()`, strict storage errors, and Phase A/B query-budget counts.
4. **Add `inputModalities` & `resolveAgentTargetModelMetadata`:** Add `inputModalities` on `LlmModelInfo` (`packages/shared/src/lib/ai/llm-provider.ts`), populate built-in catalogs (`anthropic`, `google`, `azure`, `openai-compatible-presets.ts`), export `resolveModelSelection` (`model-factory.ts`, threading `env` into `pickAllowedProvider`), and export `resolveAgentTargetModelMetadata` (`agent-runtime.ts`) per `API Contracts §4`. Add unit tests including a **parity test** against `createModelFactory().resolveModel()` across defaults, `allowRuntimeOverride: false`, tenant overrides, `OM_AI_<MODULE>_*`, env/tenant allowlist substitution, non-replay `no_provider_configured → null`, and `getModelFactoryOverride()` zero-slot catalog resolution.
5. **Add `preResolvedAttachments`, pre-clone observer summarization, & `'agent_attachment_error'` in `ai-assistant`:**
   - Extend `RunAiAgentObjectInput` (`agent-runtime.ts`) per `API Contracts §4`.
   - Update both `toModelCallStartEvent` (`:163`) and `createSynthesizedModelCall().start()` (`:332`) in `agent-call-observer.ts` per `Architecture §4.2`; add unit tests for tool-enabled and toolless runs, all AI SDK v7 shapes, zero raw-byte cloning, unchanged `attachmentIds` model requests / `runCapture`, and `FilePartSummary` on `input.observe`.
   - Add `'agent_attachment_error'` + `{ httpStatus, detailCode }` on `AiAgentDispatchDeniedError` (`agent-run-dispatcher.ts`), wire the `403/404/422/503/504` mapper in `api/ai/run-object/route.ts:271-275`, and test in `agent-run-dispatcher.test.ts`, `run-object/__tests__/route.test.ts`, and `agent-tool.test.ts`.

### Phase 2 — Native Attachment Resolver, Agent Opt-In & Error Contract

**Depends on:** Phase 1 AND **PR #14316 merged** (hard precondition for Steps 6, 10, 11). **Exit gate:** Phase 2 checks, suites, and typecheck green (see `Phasing`).

6. **Characterize current `__files` drop in `NativeAgentRunner` & `ExternalAgentRunDispatcher`:** Add `packages/enterprise/src/modules/agent_orchestrator/__tests__/native-attachment-envelope.characterization.test.ts` pinning current drops, run green on unchanged code, commit alone.
7. **Add `acceptedMediaTypes` & `attachmentLimits` declarations:** Implement `Architecture §5` across `defineAgent.ts`, `definitionHash.ts`, `fileAgentNative.ts`, `agentMarkdown.ts`, `packages/cli/src/lib/generators/extensions/agent-files.ts`, and `GET /api/agent_orchestrator/agents` (+ `openApi`). Run `yarn generate`; test `agent-files`, external-runtime rejection, and unchanged hashes for existing agents.
8. **Harden invoker ACL (`'__all__'` + `resolveCallerAcl`) & lazy API-key verification:** Update `loadInvokerAcl` (`agentInvokeAccess.ts:87-94`) and `resolveCallerAcl` (`persistence.ts:289-308`) per `Architecture §1.2`, and wire lazy `resolveVerifiedSessionKeyUserId` in `NativeAttachmentResolver`. Add regression tests for `'__all__'` non-superadmin users (attachment-free & attachment-bearing), org exclusion, `null` invoker, and regular API key isolation.
9. **Implement `parseFileInputStrict`, `reconstructRunInputWithFiles`, & `AgentAttachmentError`:** Add strict parsing & reconstruction in `lib/runtime/fileInput.ts` and the 12-code `AgentAttachmentError` hierarchy + `isAgentAttachmentError` + `isProviderAttachmentUnsupportedError` in `lib/runtime/errors.ts`.
10. **Implement `NativeAttachmentResolver`, clear `KNOWN_DIRECT_ATTACHMENT_READER_MODULES`, & document env vars:**
    - Implement two-phase resolution in `lib/runtime/nativeAttachmentResolver.ts` per `Architecture §1–§3`.
    - *(Requires PR #14316)* Add `packages/enterprise/src/modules/agent_orchestrator/data/attachment-access.ts` (`enforcesOwnerAccessOnDirectReads = true`), run `yarn generate`, and add a real-declaration unit test asserting `listUnguardedAttachmentReaders()` returns `[]`.
    - Document all six `OM_AGENT_NATIVE_ATTACHMENT_*` vars in `apps/mercato/.env.example` and mirror via `yarn template:sync:fix`.
    - Add unit tests for all error codes (including incomplete custom `attachmentService` DI override → `503`), every principal type, batch atomicity, mid-batch remaining-budget abort, Phase B `ctx.abortSignal` / `runTimeoutMs` abort (zero `AgentRun`), and non-streaming driver `503`.
11. **Wire resolver into runners, tools, dispatcher & HTTP doors:**
    - Wire pre-`createRun` resolution + early `runAbort` for attachment-bearing runs in `NativeAgentRunner` (keeping post-`createRun` ordering for attachment-free runs); replace `extractFileInput` in `ExternalAgentRunDispatcher.run` (`externalAgentRunner.ts:100`) with `parseFileInputStrict`.
    - Screen decoded text via `GuardrailService.checkInput()` (`sourceKind: 'document'`, `sourceRef: attachmentId`, `locator: 'attachment:text'`).
    - Pass `preResolvedAttachments` to `runAiAgentObject`; add runtime provider-refusal backstop; catch `isAgentAttachmentError` in `ai-tools.ts:142-151` (`delegate_agent`); extract `agentAttachmentErrorResponse` in `agentRunHttp.ts`; map all 12 codes in `components/playgroundRunError.ts` (+ unit tests); map attachment/storage errors in `aiAgentRunDispatcher.ts` (+ `ai-agent-run-dispatcher.test.ts`); add `attachmentStorageErrorSchema` to `/agent-api/agents/[id]/run` `openApi` `503` + regression test; update route `openApi` docs and `en/pl/de/es/ko.json` (non-disclosure messages); update Step 6 characterization tests.

### Phase 3 — Encrypted Provenance, Memory-Safe Traces, Rerun & Eval Replay

**Depends on:** Phase 2. **Exit gate:** Phase 3 suites + `@open-mercato/enterprise` typecheck green (see `Phasing`).

12. **Characterize rerun/eval/correction attachment loss:** Add `packages/enterprise/src/modules/agent_orchestrator/__tests__/native-attachment-rerun-eval.characterization.test.ts` pinning current drops, run green on unchanged code, commit alone.
13. **Add encrypted `AgentRun.inputAttachments`, backfill migration, GDPR export & viewer-gated run detail:** Add column in `data/entities.ts`, generate stacked migration + update `migrations/.snapshot-open-mercato.json`, update `encryption.ts`, add forward-only `buildEncryptionMapBackfillSql` migration (empty `down()`, modelled on `Migration20261215213000_agent_run_review_encryption.ts`), project `inputAttachments` in `lib/privacy.ts:413-421` (`exportSubject`), thread through `createRun`/`commands/runs.ts`, filter `GET /runs/[id]` per `Architecture §4.1`, and add unit tests for viewer ACL omission/revocation, `lib/__tests__/privacy.test.ts`, `encryption-map-entity-ids.test.ts`, and backfill migration (`up()` SQL + empty `down()`).
14. **Harden trace capture:** Update `lib/trace/contentCapture.ts` (all AI SDK v7 shapes + `FilePartSummary` pass-through before `redactPiiStrings`), `lib/runtime/nativeModelCallRecorder.ts`, `lib/trace/genAiAttributes.ts`, `lib/trace/runManifest.ts`, and `lib/runtime/nativeTraceCapture.ts` per `Architecture §4.2`. Add unit tests covering zero raw bytes, all v7 shapes, Luhn-matching 16-digit `sha256` preservation under `redactPii: true`, cap-safe 20-attachment spans, and zero `fileName` on unencrypted spans.
15. **Wire rerun, eval-case promotion, correction flywheel, golden-match & offline replay:** Update `api/runs/[id]/rerun/route.ts` (reconstruct before `runRouteMutationGuards` + `agentAttachmentErrorResponse` + `openApi`), `commands/corrections.ts` (`evalCases.createFromRun` & `corrections.create`), `lib/eval/canonicalInputKey.ts` (top-level only), `lib/eval/evalRuntimeService.ts`, `lib/eval/evalReplayService.ts` (`'api_key:<uuid>'` at both `:637` and `:666`), and `lib/eval/modelReplay.ts` (nonce canonicalization) per `Architecture §4.3–§4.5`. Update Step 12 tests and add unit tests for `hashManifest` stability, eval-case metadata omission, unauthorized/CLI-`'ci'` replay rejection, and API-key trigger `onBehalfOfUserId: null`.

### Phase 4 — Integration Tests, Docs, Upgrade Notes & Capability Archive

**Depends on:** Phase 3. **Exit gate:** `TC-AGENT-ATT-001` + Step 18 validation gate + all docs/records/capability files committed (see `Phasing`).

16. **Add `OM_INTEGRATION_TEST` fixture agents, self-contained Playwright tests & `.ai/qa/gated-integration-tests.md` entries:**
    - **Fixture agents (`OM_INTEGRATION_TEST`):** Extend `if (parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false))` in `apps/mercato/src/modules/agent_examples/ai-agents.ts` (line 129) and mirror to `packages/create-app/template/src/modules/agent_examples/ai-agents.ts` (`yarn template:sync:fix` + `yarn generate`) with four agents:
      1. `support.integration_attachments_all`: native, `acceptedMediaTypes: ['image', 'pdf', 'file']`.
      2. `support.integration_attachments_text_only_model`: native, `acceptedMediaTypes: ['image', 'pdf', 'file']`, `allowRuntimeOverride: false`, `defaultProvider: 'deepinfra'`, `defaultModel: 'Qwen/Qwen3-Coder-30B-A3B-Instruct'`.
      3. `support.integration_attachments_none`: native, omitting `acceptedMediaTypes`.
      4. `support.integration_external_no_attachments`: `runtime: 'external'`, `externalRunner: 'integration_stub'`, with an idempotent `OM_INTEGRATION_TEST` stub runner (`if (!getAgentRuntimeRunner('integration_stub')) ...`, throwing if started) so `ExternalAgentRunDispatcher.run` reaches `parseFileInputStrict` (`422`).
    - **Spec & hygiene:** Create `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-ATT-001-native-attachments.spec.ts`. Create all runtime data fixtures per test (API + `withClient`/`agentIdentityFixtures` where no public API exists) with `finally` cleanup (zero seeded data). Register `TC-AGENT-ATT-001` in both **Real agent runs** and **Agent-token door** rows of `.ai/qa/gated-integration-tests.md`.
    - **Tier 1 — Shared-instance ungated (default CI, zero provider key, default env):**
      - Auth matrix (`support.integration_attachments_all`): missing `attachments.view` (`403`), cross-tenant/org ID (`404`), regular API key probing creator's private doc (`404`), owner-policy denial (`404`), `intersect` principal lacking `attachments.view` (`403`), strict `ProcessDefinition` `inputSchema` accepting `__files` while rejecting unknown fields (`400`).
      - Error matrix: `support.integration_attachments_none` (`422`), `support.integration_external_no_attachments` (`422` non-empty & malformed), malformed/`ocrText: true`/duplicates (`422`), count/size/char/total-budget overflow (`422`), unsupported MIME/binary-as-text/0-byte (`422`), text prompt-injection guardrail block (`422 guardrail_blocked`).
      - **Run-detail viewer-ACL regression (zero LLM calls):** Invoke `support.integration_attachments_all` as User A with a prompt-injection text attachment on a protected `documents:document` (`createRun` persists `inputAttachments` before `GuardrailService.checkInput()` fails with `422 guardrail_blocked`, `nativeAgentRunner.ts:187,294,661`); assert on `GET /runs/:id` that a same-org `trace.view` viewer missing `attachments.view`, denied by `documents.document-attachments`, or post-revocation gets `inputAttachments: []`, while User A sees the permitted provenance.
      - *(Non-HTTP cases: nested `delegate_agent` rejection per `TC-AGENT-ACC-007` and non-streaming storage drivers are covered in Phase 1–2 unit suites.)*
    - **Tier 2 — Isolated-instance env-gated (`startIsolatedAppInstance` + `isolatedAppInstanceUnavailableReason()`, `stop()` in `afterAll`, zero live provider key):** One isolated instance with `OM_AGENT_API_ENABLED: 'true'`, `OM_ATTACHMENT_STORAGE_POLICY: 'strict'`, and placeholder `DEEPINFRA_API_KEY: 'it-placeholder-never-called'` verifying: (a) `/agent-api/agents/:id/run` pre-LLM rejections (`403`/`404`/`422`) + `503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID`, (b) strict storage `503` on `/agents/:id/run` & `/agent-api` (isolated partition mutated and cleaned up in `finally`, mirroring `TC-ATT-015`), and (c) `support.integration_attachments_text_only_model` pre-flight `422 agent_attachment_model_unsupported` with zero outbound network calls.
    - **Tier 3 — Live-LLM-provider-gated (`hasConfiguredLlmProvider` / `isModelUnavailableResponse`):** Image, PDF, and text delivery via `/agents/:id/run` and headless `ProcessDefinition` (`inputFromWorkflowContext: true`), authorized `GET /runs/[id]` provenance, non-PII `om.input.attachments.*` spans, rerun re-delivery + revoked/deleted `403`/`404`, and `evalCases.createFromRun`/`corrections.create` + golden-match.
17. **Update docs, upgrade note & permanent compatibility record:**
    - Update `apps/docs/docs/framework/ai-assistant/agents.mdx`: line 364 (`observe` receives `FilePartSummary` in `onModelCallStart`) and line 413 (replace dropped-`__files` note with `acceptedMediaTypes`, `attachmentLimits`, `OM_AGENT_NATIVE_ATTACHMENT_*`, error codes, and `attachments.view` under `OM_AGENT_TOOL_ACL_MODE=intersect`).
    - Author `upgrade-notes/unreleased/` fragment AND permanent `upgrade-notes/compatibility-records/{YYYY-MM-DD}-native-agent-input-attachments.md` (`kind: compatibility-record`, modelled on `2026-11-09-inbox-ops-inbound-attachments.md`) covering every item in `Migration & Backward Compatibility`, including `inbox_ops` auto-activation.
18. **Run full validation gate:** `yarn generate`, `yarn template:sync`, scoped unit tests (`@open-mercato/core`, `@open-mercato/ai-assistant`, `@open-mercato/enterprise`, `@open-mercato/cli`, `template-env-parity.test.ts`), `yarn i18n:check-sync`, `yarn i18n:check-usage`, typecheck, and `TC-AGENT-ATT-001` (+ gated suite).
19. **Archive the Delta:** Write `.ai/specs/capabilities/native-agent-input-attachments.md` on the implementation PR reflecting `## 📝 Delta`.

## Final Compliance Report — 2026-12-25

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `.ai/specs/AGENTS.md`
- `packages/enterprise/AGENTS.md`
- `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`
- `packages/core/src/modules/attachments/AGENTS.md`
- `packages/core/src/modules/workflows/AGENTS.md`
- `packages/ai-assistant/AGENTS.md`
- `packages/shared/AGENTS.md`
- `packages/cli/AGENTS.md`
- `packages/create-app/AGENTS.md`
- `packages/core/AGENTS.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No cross-module ORM relations | Compliant | `inputAttachments[].attachmentId` is a plain UUID FK inside encrypted JSONB. |
| root `AGENTS.md` | Tenant/org scoping | Compliant | `describeManyAuthorized`/`readAuthorized` pin non-null `(tenantId, organizationId)` at DB boundary, even for superadmin. |
| root `AGENTS.md` | `Money`/`MoneyColumns` for money fields | Compliant | No new money columns; reuses `AgentRun.cost` (`MoneyColumns`). |
| root `AGENTS.md` | `yarn generate` after auto-discovered edits | Compliant | Scheduled in Steps 7, 10, 16, 18. |
| root + `create-app` `AGENTS.md` | Mirror `.env.example` & `apps/mercato` module edits (`yarn template:sync:fix`) | Compliant | Six `OM_AGENT_NATIVE_ATTACHMENT_*` vars (Step 10) and `OM_INTEGRATION_TEST` fixture agents (Step 16) mirrored and verified in Step 18. |
| root + `.ai/qa/AGENTS.md` | Self-contained integration tests & `startIsolatedAppInstance` | Compliant | Step 16 uses `OM_INTEGRATION_TEST` fixture agents, per-test data fixtures with `finally` cleanup, `startIsolatedAppInstance` for env-gated cases, and `.ai/qa/gated-integration-tests.md` registration. |
| root `AGENTS.md` | `BACKWARD_COMPATIBILITY.md` compliance | Compliant | All peer changes additive; ships `Migration & Backward Compatibility`, `upgrade-notes/unreleased/` fragment, and permanent `upgrade-notes/compatibility-records/` file. |
| `agent_orchestrator/AGENTS.md` | Propose-only agents & `agentNoBypassSubscriber` | Compliant | Read-only attachment reads (zero `em.flush()`); no direct domain writes. |
| `agent_orchestrator/AGENTS.md` | Stacked migrations + `.snapshot-open-mercato.json` | Compliant | Step 13 adds nullable `input_attachments` via stacked migration. |
| `agent_orchestrator` + `core` `AGENTS.md` | `encryption.ts` + `buildEncryptionMapBackfillSql` (empty `down()`) | Compliant | Step 13 updates `encryption.ts`, adds forward-only backfill migration, and tests both. |
| `agent_orchestrator/AGENTS.md` | Fail-closed ACL intersection | Compliant | `effectiveAcl` gates `attachments.view` via org-scoped `loadInvokerAcl` (`'__all__'` supported); verified-only API-key `sessionBoundUserId`; nested `delegate_agent` blocked. |
| `agent_orchestrator/AGENTS.md` | Update `privacy.ts` & `data-exit.ts` | Compliant | `exportSubject` projects decrypted `inputAttachments`; `data-exit.ts` omits `input_attachments` (matching `input`). |
| `agent_orchestrator/AGENTS.md` | Immutable audit rows & no cross-tenant leaks | Compliant | `input_attachments` stamped once at `createRun`; opaque `404` on foreign/global IDs. |
| `attachments/AGENTS.md` | Resolve `attachmentService` via DI; clear `KNOWN_DIRECT_ATTACHMENT_READER_MODULES` | Compliant | All reads use `attachmentService`; Step 10 adds `data/attachment-access.ts` (`enforcesOwnerAccessOnDirectReads = true`). |
| `attachments/AGENTS.md` | Never fabricate `AuthContext` / pass API-key creator; propagate storage config errors | Compliant | Verified `sessionBoundUserId` only; workflow `effectiveUserId`; `AttachmentStorageConfigurationError` rethrows unmodified. |
| `core/AGENTS.md` | `metadata`/`openApi`, mutation guards, `resolveTranslations` | Compliant | Preserves `runRouteMutationGuards` (with reconstructed `__files` on rerun); updates `openApi` and non-disclosing i18n keys. |
| Design System / Frontend | DS tokens & primitives | N/A | Backend/API/runtime spec only (`Mockups: not applicable — no UI`). |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | `PersistedRunInputAttachment` aligns across `AgentRun`, viewer-filtered `GET /runs/[id]`, rerun, `commands/corrections.ts`, and `evalRuntimeService.ts`. |
| API contracts match architecture & error matrix | Pass | All 14 outcomes align across `NativeAttachmentResolver`, `ExternalAgentRunDispatcher`, `errors.ts`, `agentRunHttp.ts`, rerun, `/agent-api`, and Edge Cases. |
| Risks cover security, memory, replay, cost & ops | Pass | Covers token amplification, RSS/streaming, prompt injection, cross-tenant/API-key isolation, PII/eval/process residual risks, replay nonces, catalog staleness, and `inbox_ops` activation. |
| Commands, undo, cache & query budgets documented | Pass | `Architecture §6` covers append-only commands, uncached live ACL, `invalidateAgentRunCache`, Phase A `O(1)` batching, and Phase B bounded fresh per-file checks. |
| Characterization tests freeze all `MODIFIED` Delta requirements | Pass | Three `Frozen by:` tests placed at the start of Phases 1, 2, and 3. |

### Non-Compliant Items
None.

### Verdict
- **Fully compliant**: Approved — ready for implementation (subject to PR #14316 merge order and any reviewer overrides on autonomous defaults).

## Changelog

- **2026-12-25 (initial & PR review):** Drafted native `agent_orchestrator` input attachment spec (`__files`), addressed adversarial grounding review and PR #14335 maintainer review (`haxiorz`: viewer-gated `GET /runs/[id]`, mandatory `supportsBoundedStreamRead` streaming refusal without `driver.read` fallback, remaining-run byte budget clamping).
- **2026-12-25 (pre-implementation audit rounds 1–6):** Verified all claims against code; added `LegacyPublicStorageDriver.readStream`, AI SDK v7 `FileData` summarization, fail-closed `runtime: 'external'` guards, forward-only `buildEncryptionMapBackfillSql` migration, `loadInvokerAcl` `'__all__'` org wildcard support, `AiAgentDispatchDeniedError('agent_attachment_error')` + `run-object` HTTP mapper, `inbox_ops` auto-activation disclosure, `lib/privacy.ts` `exportSubject` projection, permanent `upgrade-notes/compatibility-records/` deliverable, `resolveAgentTargetModelMetadata` parity contract, Phase B `AbortSignal`/`runTimeoutMs` propagation, and 3-tier CI-runnable `TC-AGENT-ATT-001` integration plan with `OM_INTEGRATION_TEST` fixture agents and `startIsolatedAppInstance`.
- **2026-12-25 (condensation pass):** Deduplicated repeated cross-section prose and tightened the changelog without removing any technical decision, contract, security invariant, readiness gate, or test requirement.

### Review — 2026-12-25
- **Reviewer**: Agent (fresh-context adversarial review + post-revision verification)
- **Scope Cohesion**: PASS — single deployable capability with minimal additive peer seams
- **Security**: Passed (verified `sessionBoundUserId`, `loadInvokerAcl` org checks, non-null scope pinning, `enforcesOwnerAccessOnDirectReads = true`, nested `delegate_agent` block, escaped `<untrusted_attachment>` user-message framing, `sourceKind: 'document'` guardrails)
- **Performance**: Passed (pre-clone observer summarization, batched `describeManyAuthorized`, `RunManifest` digest omission)
- **Cache**: Passed (live uncached attachment ACL + `invalidateAgentRunCache`)
- **Commands**: Passed (`runs.create`, `evalCases.createFromRun`, `corrections.create`, pre-mutation-guard rerun reconstruction)
- **Risks**: Passed (replay nonces/slots, `'ci'` sentinel, `504` timeouts, conditional `definitionHash`, viewer-gated `GET /runs/[id]`, `inbox_ops` activation, upgrade/compatibility records)
- **Verdict**: Approved
