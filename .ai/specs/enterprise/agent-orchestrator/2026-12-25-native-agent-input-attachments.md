# Native Agent Input Attachments

Extends: .ai/specs/enterprise/agent-orchestrator/2026-07-07-lightweight-agent-runtime.md
Extends: .ai/specs/enterprise/2026-10-25-agent-attachment-storage-errors.md
Extends: .ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-run-observability-full-fidelity.md
Supersedes: .ai/specs/enterprise/agent-orchestrator/next/2026-06-26-agent-attachments-and-artifacts.md — sections: Attachment-in staging, Reserved runtime input envelope (__files)

## 📝 TLDR

Callers invoking native `agent_orchestrator` agents (through the run API, agent-token API, rerun API, workflows, and `ProcessDefinition` executions) need to pass existing platform attachments so the LLM actually inspects PDF, image, and text file contents instead of relying on ad-hoc prompt extraction. Today, `NativeAgentRunner` strips and drops the reserved `__files` envelope with a warning, `ai-assistant`'s built-in `resolveAttachmentParts` bypasses `attachmentService` / `attachments.view` and silently degrades failures to `metadata-only`, and `INVOKE_AGENT` strips `__files` from `workflowContext`. This specification proposes a fail-closed, opt-in native attachment input pipeline that authorizes every attachment through `attachmentService`, enforces count/size/modality/model-capability gates with explicit typed errors (never silent `metadata-only`), delivers binary images/PDFs and guardrail-screened untrusted-framed UTF-8 text to `runAiAgentObject`, and persists encrypted attachment provenance on `AgentRun` for memory-safe trace capture, rerun, and eval replay.

**Out of scope:** `resultKind: 'artifact'`, ephemeral file sandboxes, UI file pickers, `POST /api/ai_assistant/ai/run-object` bridging for AO agents, and `files.enabled` (retired with OpenCode in PR #14316). **Dependencies:** lands after or cleanly alongside PR #14316 (OpenCode removal, which deletes `attachmentStager.ts` while retaining `fileInput.ts` and `AgentRuntimeUnsupportedError`) and remains strictly independent of PR #14313 (UI-defined agents spec).

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|----------|-----------------|-----|----------|
| Q1 | Must native agents explicitly declare accepted file types, and which vocabulary should they use? | Opt-in via `acceptedMediaTypes?: ('image' \| 'pdf' \| 'file')[]` on `DefineAgentInput`, `AgentRegistryEntry`, `AGENT.md` frontmatter, and `FileAgentDescriptor`; omitted or `[]` rejects non-empty `__files` with `422 agent_attachment_not_accepted`. `'file'` maps strictly to validated UTF-8 text-like MIME types. | Fail-closed security (existing agents were not authored to resist multimodal prompt injection), cost protection, 100% vocabulary alignment with `@open-mercato/ai-assistant` (`AiAgentAcceptedMediaType`), and clean separation from retired `files.enabled`. | reversible |
| Q2 | Under `OM_AGENT_TOOL_ACL_MODE=intersect` with a bound `AgentPrincipal`, how do `attachments.view` and per-file owner policies combine across invoker and agent principal? | `effectiveAcl` (invoker ∩ agent principal in `intersect` mode; invoker alone in `caller` mode) MUST authorize `attachments.view`; per-file tenant/org pinning, `BYTE_OWNER_REQUIREMENTS`, owner-policy resolvers, and parent-entity ACL execute via `attachmentService` against the **invoker principal** (the resolved `effectiveUserId` execution principal for workflows/headless processes; regular API keys evaluated strictly as `api_key:<keyId>` without unverified `ownerUserId`). | Prevents confused-deputy escalation in both directions without forcing operators to grant bots tenant-wide `documents.manage` or manually share every private document/message with an agent service account. | reversible |
| Q3 | May this spec introduce minimal additive seams in `@open-mercato/core/modules/attachments`, `@open-mercato/ai-assistant`, and `@open-mercato/core/modules/workflows`? | Yes: (1) additive read-only `describeManyAuthorized` (with optional `onDenied: 'throw' \| 'omit'`) / `readAuthorized` (strictly requiring bounded streaming via `driver.readStream` + `capabilities.streamingDownload`, with a typed refusal when unsupported — never falling back to unbounded `driver.read`) on `AttachmentService`; (2) additive `preResolvedAttachments` on `RunAiAgentObjectInput` + early binary summarization in `agent-call-observer.ts` (both `toModelCallStartEvent` and `createSynthesizedModelCall`) + `inputModalities` on `LlmModelInfo` + additive attachment denial code in `AiAgentDispatchDeniedCode`; (3) preserve `__files` in `executeInvokeAgent` when `inputFromWorkflowContext: true`. | Required by `attachments/AGENTS.md` (no direct `Attachment` or `StorageDriverFactory` reads from peers), eliminates `ai-assistant`'s silent `metadata-only` fallback, observer clone memory spikes, and system-prompt untrusted text injection, and unblocks single-agent `ProcessDefinition` executions. | reversible |
| Q4 | When a target model does not support native PDFs, or when `__files` sets `ocrText: true`, should native fall back to `Attachment.content` / `OcrService` or fail explicitly? | Fail explicitly: unsupported PDF model throws `422 agent_attachment_model_unsupported`; `ocrText: true` on native throws `422 agent_attachment_envelope_invalid`. Never invoke hidden `OcrService` LLM calls or silently downgrade to text/metadata-only. | Honors the explicit-error contract, keeps run costs transparent (no unbilled OCR LLM calls), and avoids silent reasoning errors on visual/scanned PDFs. | reversible |
| Q5 | Where should attachment references and provenance be stored for rerun, trace, and eval replay? | Add a nullable `input_attachments` (`jsonb`) column on `agent_runs` (stacked migration), encrypted via `agent_orchestrator/encryption.ts`, storing metadata + SHA-256 digests only (never bytes or text), while keeping `agent_runs.input` strictly business data. | Preserves all existing `AgentRun.input` consumers (Caseload `facts`, prompt rendering), follows `agent_orchestrator/AGENTS.md` stacked-migration rules, protects PII-bearing filenames at rest, and enables clean rerun and eval-case reconstruction. | reversible |
| Q6 | What default per-run limits apply to attachment count and size, and how are over-cap text files handled? | Defaults: `5` files/run (hard ceiling `20`), `5 MiB`/image, `10 MiB`/PDF, `512 KiB` & `128,000` chars/text file, `20 MiB` total/run — all configurable via `OM_AGENT_NATIVE_ATTACHMENT_*` env vars (including `OM_AGENT_NATIVE_ATTACHMENT_MAX_TEXT_CHARS`); per-agent limits may only narrow. Duplicates and over-cap text fail explicitly (`422`), never silently truncate. | Fits within OpenAI, Anthropic, and Gemini inline caps, bounds Node RSS across concurrent runs, and prevents proposals built on silently truncated documents. | reversible |
| Q7 | How should offline eval replay handle `AgentEvalCase.input.__files`? | Live and DB-backed eval runs resolve `attachmentId` through the full authorized native pipeline; `modelReplay.ts` fingerprints binary `Uint8Array` bytes via `requestKey` and normalizes untrusted-attachment nonces for deterministic matching. Missing or unauthorized attachments fail the eval case explicitly. Portable DB-less file-fixture bundles are deferred. | Smallest working scope with deterministic replay verification and zero new eval-set file format surface in v1. | reversible |

## 📝 Problem Statement

Native `agent_orchestrator` agents run in-process via `NativeAgentRunner` (`packages/enterprise/src/modules/agent_orchestrator/lib/runtime/nativeAgentRunner.ts`) on top of `runAiAgentObject` (`packages/ai-assistant/src/modules/ai_assistant/lib/agent-runtime.ts`). With PR #14316 removing the OpenCode sidecar runtime and `attachmentStager.ts`, native agents become the sole built-in runtime — yet they have no supported way to inspect attachment contents:

1. **Silent envelope drop in `NativeAgentRunner`:** `nativeAgentRunner.ts:173-179` strips `__files` via `extractFileInput(rawInput)` before `createRun()` and logs a warning (`native run ignores the attachment envelope`), silently running the LLM without any of the requested files. Moreover, `extractFileInput` (`fileInput.ts:42-43`) silently discards malformed `__files` payloads as `files: null`.
2. **Unsafe and silent hydration in `ai-assistant`:** Although `runAiAgentObject` accepts `attachmentIds?: string[]`, its `resolveAttachmentParts` helper (`packages/ai-assistant/src/modules/ai_assistant/lib/attachment-parts.ts`) is unsuitable for `agent_orchestrator`:
   - It queries `Attachment` directly and instantiates `StorageDriverFactory` directly rather than using `attachmentService` (violating `packages/core/src/modules/attachments/AGENTS.md`).
   - It never checks `attachments.view`, never passes `requirePrivateReadFeature: true` or `requireParentEntityAccess: true`, and widens DB queries for superadmin callers.
   - It silently drops missing, unauthorized, or unaccepted attachments, catches `AttachmentStorageConfigurationError` and all storage read failures, and degrades oversized or unread files to `source: 'metadata-only'`.
   - For text-like files (`text/*`, JSON, CSV, XML, YAML), it only reads `Attachment.content` and never loads raw UTF-8 file bytes from storage, so uploads on non-OCR partitions silently degrade to `metadata-only`.
   - It appends extracted text directly into the **system prompt** (`appendAttachmentSummary`), placing attacker-controlled file content at system-prompt privilege instead of untrusted user-message framing.
   - It performs zero model vision/PDF capability checks.
3. **Workflow context stripping:** `executeInvokeAgent` (`packages/core/src/modules/workflows/lib/activity-executor.ts:1810-1812`) filters out every key starting with `'__'` when `inputFromWorkflowContext: true` and `config.input` is empty — the exact shape emitted by `buildSingleAgentWorkflow` (`packages/enterprise/src/modules/agent_orchestrator/lib/processes/materializeAgentWorkflow.ts:100-106`) for every single-agent `ProcessDefinition`. As a result, `__files` never reaches `NativeAgentRunner` from single-agent processes.
4. **Lost provenance on rerun/evals, observer memory spikes, and direct-reader debt:**
   - Because `__files` is stripped before `createRun()`, `AgentRun` retains no record of which attachments a run consumed: `POST /runs/:id/rerun`, `agent_orchestrator.evalCases.createFromRun`, and `agent_orchestrator.corrections.create` all drop attachments, and online golden-match (`canonicalInputKey`) cannot distinguish runs with different files.
   - `agent-call-observer.ts` runs `cloneForObserver([...event.messages])` (`structuredClone`) before `onModelCallStart` fires in **both** `toModelCallStartEvent` (`:163`, tool-enabled loop) and `createSynthesizedModelCall().start()` (`:332`, toolless object runs); `contentCapture.ts:135-142` (`readFileSource`) does not inspect `url` or AI SDK v6 tagged `{ type: 'url', url: URL }` / `{ type: 'data', data }` file sources; and `canonicalJsonStringify` (`packages/ai-assistant/src/modules/ai_assistant/lib/agent-definition-hash.ts:26-54`) silently drops `Uint8Array` and `URL` values while stringifying base64 data URLs in full.
   - `packages/core/src/modules/attachments/lib/access-readers.ts:8` still lists `'agent_orchestrator'` in `KNOWN_DIRECT_ATTACHMENT_READER_MODULES` with no `data/attachment-access.ts` `enforcesOwnerAccessOnDirectReads = true` declaration.

## 📝 Prior spec drift

| Prior spec + section | What prior spec says | What code does today (`origin/main` + open prerequisite PR #14316) | Code reference |
|---|---|---|---|
| `.ai/specs/enterprise/agent-orchestrator/next/2026-06-26-agent-attachments-and-artifacts.md` → TLDR, Design Decisions, Attachment-in staging | File inputs are OpenCode-only via `AttachmentStager` writing raw files + `.txt` OCR sidecars into a container sandbox; native stays text/JSON-only. | On `origin/main`, `NativeAgentRunner` strips and drops `__files` with a warning (`nativeAgentRunner.ts:173-179`); open prerequisite PR #14316 removes `OpenCodeAgentRunner`, `attachmentStager.ts`, `agentWorkspaceManager.ts`, and `artifactCollector.ts`, rejects `files.enabled` and `resultKind: 'artifact'` with `AgentRuntimeUnsupportedError` (422), and leaves `fileInput.ts` (`__files`) intact. | `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/nativeAgentRunner.ts:173-179`, `fileInput.ts:11-44`, PR #14316 (open) |
| `.ai/specs/enterprise/2026-10-25-agent-attachment-storage-errors.md` → Behavior | `OpenCodeAgentRunner` propagates `AttachmentStorageConfigurationError` from `stageAttachments`, persists a failed run, and `/agents/[id]/run` + `/runs/[id]/rerun` map it to localized 503. | Open prerequisite PR #14316 removes `OpenCodeAgentRunner` and `attachmentStager.ts`; on `origin/main`, `/agents/[id]/run` and `/runs/[id]/rerun` retain `attachmentStorageErrorResponse`, while `/agent-api/agents/[id]/run` does not call `attachmentStorageErrorResponse`. | `api/agents/[id]/run/route.ts:102`, `api/runs/[id]/rerun/route.ts:149`, `api/agent-api/agents/[id]/run/route.ts:155` |
| `.ai/specs/enterprise/agent-orchestrator/next/2026-06-26-agent-attachments-and-artifacts.md` → `defineFileAgent` `files` block | `FileAgentDescriptor` and `AGENT.md` carry `files.enabled` for sandbox staging. | `FileAgentDescriptor` (`packages/cli/src/lib/generators/extensions/agent-files.ts`) never carried `files`; open prerequisite PR #14316 rejects `files.enabled` on native. Native attachment opt-in must use `acceptedMediaTypes` instead. | `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/defineAgent.ts:222-230,302` |

## 📝 Proposed Solution

Introduce a dedicated, fail-closed **Native Attachment Input Pipeline** owned by `agent_orchestrator` (`lib/runtime/nativeAttachmentResolver.ts`), backed by minimal additive seams in `core/attachments`, `ai-assistant`/`shared`, and `core/workflows`:

1. **Agent opt-in (`acceptedMediaTypes`):** Agents explicitly opt into attachment inputs by declaring `acceptedMediaTypes: ('image' | 'pdf' | 'file')[]` on `defineAgent(...)`, `AGENT.md` frontmatter, `FileAgentDescriptor`, and `buildFileAgentAiDefinition` (`lib/sdk/fileAgentNative.ts`), reusing `AiAgentAcceptedMediaType` and surfaced on `GET /api/agent_orchestrator/agents`. Omitted or empty means `__files` is rejected with `422 agent_attachment_not_accepted`. Nested `delegate_agent` sub-runs (`Boolean(ctx.parentRunId ?? getCurrentRunId())`) are always refused `__files` with `422 agent_attachment_not_accepted` (and `ai-tools.ts` redacts `isAgentAttachmentError` to its error code).
2. **Strict pre-run authorization and validation gate (two-phase, batched, fail-closed):**
   - **Phase A (zero storage byte reads, single shared `AttachmentAccessContext`):** Strictly validate `__files` (malformed envelope, duplicate `attachmentId`, or `ocrText: true` throws `422 agent_attachment_envelope_invalid`), check agent `acceptedMediaTypes` and count ceiling, enforce `attachments.view` against `effectiveAcl` (invoker ∩ agent principal in `intersect` mode, using `loadInvokerAcl` so `loaded.organizations` membership is always checked), lazily verify `sessionBoundUserId` via `resolveVerifiedSessionKeyUserId` for API-key invokers, batch-authorize every attachment through `attachmentService.describeManyAuthorized(...)` (strict non-null `(tenantId, organizationId)` DB pinning, strict `assertAttachmentStoragePartitionExists`, `requirePrivateReadFeature: true`, `BYTE_OWNER_REQUIREMENTS`, owner-policy resolvers, unconditional `requireParentEntityAccess: true`, strictly read-only with zero `em.flush()`), verify MIME allowlist, per-file/total byte caps, and target model capability via a pure metadata lookup (never invoking `factory.resolveModel()` and respecting `getModelFactoryOverride()` for offline eval replay).
   - **Phase B (authorized bounded byte load):** Load bytes sequentially via `attachmentService.readAuthorized(..., { maxBytes })`, passing `maxBytes = Math.min(perTypeLimitBytes, effectiveLimits.maxTotalBytes - totalBytesRead)` (the remaining total-run byte budget) into each read. `readAuthorized` strictly requires a driver with bounded streaming read capability (`typeof driver.readStream === 'function'` and `capabilities.streamingDownload !== false`), returning a typed `503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED` refusal (`503 agent_attachment_bounded_read_unsupported`) without calling `driver.read` when a driver cannot honor bounded streaming, aborting the stream immediately once bytes exceed `maxBytes`, re-verifying actual `buffer.byteLength` and running batch total, rejecting 0-byte files, UTF-8 validating text-like files (rejecting binary masquerading as text and empty/over-cap text), computing SHA-256 digests, and propagating `AttachmentStorageConfigurationError` unmodified (`503`).
3. **Safe model delivery via additive `runAiAgentObject` seam:** Pass pre-resolved, strictly authorized parts into `runAiAgentObject({ preResolvedAttachments })`. Raster images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) and PDFs (`application/pdf`) attach directly as AI SDK `ModelMessage` `FilePart`s (`{ type: 'file', mediaType, filename, data: Uint8Array }`) on the last user message *after* `convertToModelMessages(normalizedMessages)` (avoiding `FileUIPart` base64 string duplication); validated text files are screened by `GuardrailService.checkInput()` as `sourceKind: 'document'` `untrustedSpans` (using non-PII `sourceRef: attachmentId`) and appended to the **user message** inside strictly escaped nonce-delimited `<untrusted_attachment ...>` tags — never the system prompt. Agents with non-empty `acceptedMediaTypes` append a static untrusted-attachment instruction to their `systemPrompt` in both `defineAgent.ts` and `fileAgentNative.ts` (leaving `entry.instructions` clean for display; no file content ever enters `systemPrompt`). No path ever degrades to `metadata-only`.
4. **Encrypted provenance, viewer-authorized run detail, memory-safe tracing, rerun, and eval replay:** Persist bounded attachment metadata + SHA-256 digests (never bytes or text) on an encrypted `agent_runs.input_attachments` JSONB column kept internal for reruns/evals/corrections; on `GET /api/agent_orchestrator/runs/[id]`, strip raw `run.inputAttachments` and return only entries the requesting viewer is currently authorized to read via live `attachments.view` + `attachmentService.describeManyAuthorized(..., { onDenied: 'omit' })` (omitting denied, revoked, or deleted attachments fail-closed); summarize binary, `data:`-URL, and AI SDK v6 tagged `{ type: 'url', url }` / `{ type: 'data', data }` file parts inside `agent-call-observer.ts` *before* `cloneForObserver` in **both** `toModelCallStartEvent` and `createSynthesizedModelCall` (with defense-in-depth summarization in `nativeModelCallRecorder` and `contentCapture.ts`); record only non-PII aggregate telemetry on unencrypted `AgentSpan`s (budget-checked against `SUMMARY_CHAR_LIMIT = 4000`, omitting `digests` whenever they would crowd out LLM metadata or `RunManifest`'s 4,000-char budget); reconstruct `__files` via one shared `reconstructRunInputWithFiles` helper on rerun (before `runRouteMutationGuards`, with fresh caller re-authorization and a shared `agentAttachmentErrorResponse` helper preserving existing rerun error shapes), `evalCases.createFromRun`, `corrections.create`, and `canonicalInputKey`.
5. **Workflow pass-through & direct-reader closure:** Preserve `__files` when `executeInvokeAgent` copies `workflowContext` (`inputFromWorkflowContext: true`), keeping all other `__*` internal workflow keys stripped; declare `enforcesOwnerAccessOnDirectReads = true` in `agent_orchestrator/data/attachment-access.ts` so `listUnguardedAttachmentReaders()` clears `agent_orchestrator`.

### Market Reference

Studied **OpenAI Responses / Files API**, **Anthropic Messages / PDF & Files API**, and **Vercel AI SDK v6 multimodal `ModelMessage` `FilePart`**.
- **Adopted:** Pass files by opaque platform ID (never inline base64 in caller JSON); explicit per-modality byte ceilings matching provider inline limits; strict fail-closed rejection on unsupported MIME/modality; prompt-injection separation keeping untrusted file text in user messages rather than system prompts; hash-only binary representation in observability/OTel traces.
- **Rejected (skipped complexity for v1):** Remote provider file-upload caching (OpenAI `/v1/files`, Anthropic Files API beta) — adds external retention/erasure/GC lifecycle and cross-provider state sync that complicates GDPR data-exit without being needed at the 20 MiB inline ceiling; automatic PDF rasterization or synchronous LLM OCR fallback — reintroduces sunsetted converter risks and unbilled shadow LLM calls.

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Forward `attachmentIds` directly to `runAiAgentObject`'s existing `resolveAttachmentParts` | Bypasses `attachmentService` and `attachments.view`, silently drops denied/missing/unaccepted files, swallows `AttachmentStorageConfigurationError`, degrades oversized/text files to `metadata-only`, and injects untrusted file text into the system prompt. |
| Keep `attachmentStager`-style direct `Attachment` entity reads inside `agent_orchestrator` | Violates `packages/core/src/modules/attachments/AGENTS.md` ("Never make a peer module construct `StorageDriverFactory` or read `Attachment` / `AttachmentPartition` entities directly") and leaves `agent_orchestrator` flagged by `listUnguardedAttachmentReaders()`. |
| Store `__files` inside `agent_runs.input` | Pollutes business input for Caseload `facts` and existing UI/API consumers; loses resolved `fileName`, `mimeType`, `fileSize`, `sha256`, and `delivery` provenance needed for audit and drift detection. |
| Allow all native agents to accept `__files` by default (opt-out) | Opens every existing text-only agent to unprompted multimodal prompt injection and unexpected multi-step PDF token costs. |
| Silently truncate oversized text files or downgrade unsupported PDFs to `Attachment.content` | Violates explicit-error requirement #2; an agent could draft a financial/approval proposal based on only the first 64 KiB of a contract or ignore visual content in a scanned PDF without anyone noticing. |

## 📝 Delta

### Capability: native-agent-input-attachments

#### MODIFIED Requirement: Native runner handling of `__files` input envelope
The system SHALL strictly parse the reserved `__files` input envelope on native agent runs, authorize and validate every referenced attachment before model dispatch, deliver image, PDF, and UTF-8 text contents to the model without silent `metadata-only` degradation, and persist encrypted attachment provenance on `AgentRun.inputAttachments`.

##### Scenario: Native agent receives an authorized image, PDF, or text attachment
- WHEN a caller with `attachments.view` and per-file access invokes a native agent whose `acceptedMediaTypes` includes the file's class, passing `{ ...businessInput, __files: { attachments: [{ attachmentId }] } }`
- THEN `NativeAgentRunner` validates and loads the file through `attachmentService`, delivers binary bytes (`ModelMessage` `FilePart`) for raster images/PDFs or guardrail-screened escaped nonce-delimited UTF-8 text in the user message for text files, persists clean business data in `AgentRun.input` and encrypted metadata+SHA-256 provenance in `AgentRun.inputAttachments`, and completes the run with the model observing the file content.

##### Scenario: Malformed `__files` envelope or `ocrText: true` is rejected
- WHEN a caller passes a malformed `__files` value, duplicate `attachmentId`s, or `ocrText: true` to a native agent
- THEN the run fails before `createRun` and before any model call with `AgentAttachmentError` (`code: 'agent_attachment_envelope_invalid'`, HTTP `422`), rather than silently stripping `__files`.

Frozen by: `packages/enterprise/src/modules/agent_orchestrator/__tests__/native-attachment-envelope.characterization.test.ts`

#### MODIFIED Requirement: Workflow `INVOKE_AGENT` context forwarding
The system SHALL preserve the reserved `__files` key when `executeInvokeAgent` derives `agentInput` from `context.workflowContext` (`inputFromWorkflowContext: true` with empty `config.input`), while continuing to strip all other `__`-prefixed internal workflow context keys.

##### Scenario: Single-agent `ProcessDefinition` forwards `__files` into `INVOKE_AGENT`
- WHEN a workflow or single-agent `ProcessDefinition` with `inputFromWorkflowContext: true` executes with `{ dealId, __files: { attachments: [{ attachmentId }] }, __internalKey: 'secret' }` in `workflowContext`
- THEN `executeInvokeAgent` passes `{ dealId, __files: { attachments: [{ attachmentId }] } }` to `bridge.invokeAgentForWorkflow` and omits `__internalKey`.

Frozen by: `packages/core/src/modules/workflows/lib/__tests__/invoke-agent-context-files.characterization.test.ts`

#### MODIFIED Requirement: Rerun, eval-case promotion, and correction flywheel for runs with input attachments
The system SHALL reconstruct `__files` from decrypted `sourceRun.inputAttachments` when rerunning a run (`POST /api/agent_orchestrator/runs/:id/rerun`, prior to `runRouteMutationGuards`), when promoting a run to an eval case (`agent_orchestrator.evalCases.createFromRun`), and when drafting an eval case from a human correction (`agent_orchestrator.corrections.create`), and SHALL re-authorize every reconstructed attachment on rerun against the rerunning caller's live permissions.

##### Scenario: Rerun re-applies attachments and re-authorizes the rerunning caller
- WHEN a caller reruns a run that recorded `inputAttachments`
- THEN the rerun reconstructs `__files` before `runRouteMutationGuards`, verifies the rerunning caller's `attachments.view`, tenant/org scope, and per-file owner policies fresh, and fails with `403`/`404` if access was revoked or an attachment was deleted rather than running without files.

##### Scenario: Correction and eval-case creation preserve attachment references
- WHEN an operator creates an eval case from a run (`evalCases.createFromRun`) or submits a human correction on a proposal from an attachment-bearing run (`corrections.create`)
- THEN the resulting `AgentEvalCase.input` carries the canonical `__files` envelope matching the run's `inputAttachments`, and `canonicalInputKey` matches live runs with the same business input and attachments.

Frozen by: `packages/enterprise/src/modules/agent_orchestrator/__tests__/native-attachment-rerun-eval.characterization.test.ts`

#### MODIFIED Requirement: Agent-token door storage error handling
The system SHALL map `AttachmentStorageConfigurationError` on `POST /api/agent_orchestrator/agent-api/agents/[id]/run` to the localized `503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID` body via `attachmentStorageErrorResponse`, matching `/agents/[id]/run` and `/runs/[id]/rerun`.

##### Scenario: Agent-token run encounters strict storage configuration error
- WHEN a run invoked through `POST /api/agent_orchestrator/agent-api/agents/[id]/run` triggers `AttachmentStorageConfigurationError` during attachment resolution
- THEN the route responds with HTTP `503` and `code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID'` instead of falling through to `500 agent_run_failed`.

Frozen by: `packages/enterprise/src/modules/agent_orchestrator/__tests__/agent-api-storage-error.characterization.test.ts`

#### ADDED Requirement: Agent media-type opt-in declaration and sub-agent isolation
The system SHALL require native agents to declare `acceptedMediaTypes` (`'image' | 'pdf' | 'file'`) in order to accept non-empty `__files` envelopes, SHALL reject attachments for agents that omit `acceptedMediaTypes` or do not include the attachment's class, and SHALL reject `__files` on nested `delegate_agent` sub-runs (`Boolean(ctx.parentRunId ?? getCurrentRunId())`).

##### Scenario: Agent without `acceptedMediaTypes` or nested `delegate_agent` sub-run rejects `__files`
- WHEN a caller passes a non-empty `__files.attachments` array to a native agent that does not declare `acceptedMediaTypes` (or declares only `['image']` while receiving a PDF), OR when a primary agent passes `__files` inside a `delegate_agent` sub-run
- THEN the runtime fails before `createRun`, storage reads, or LLM dispatch with `AgentAttachmentError` (`code: 'agent_attachment_not_accepted'`, HTTP `422`), and `delegate_agent` returns only the error code without exposing `[internal]` error messages.

#### ADDED Requirement: Fail-closed attachment authorization across interactive, API-key, agent-token, and headless workflow principals
The system SHALL authorize every native input attachment through `attachmentService` under strict non-null `(tenantId, organizationId)` pinning, `effectiveAcl` `attachments.view` intersection (with org-membership enforcement), `requirePrivateReadFeature: true`, `BYTE_OWNER_REQUIREMENTS`, owner-policy resolvers, and parent-entity ACLs before any bytes are read or sent to a model, and SHALL never elevate a regular machine API key to its creator's `userId`.

##### Scenario: Unauthorized caller, cross-tenant attachment, regular API key probing creator files, or principal missing `attachments.view` is denied
- WHEN the invoker or (in `intersect` mode) the bound `AgentPrincipal` lacks `attachments.view`, OR the attachment belongs to another tenant/organization (or is a global `(null, null)` row), OR a regular non-session-bound API key references its creator's private `documents:document`/`messages:message` attachment, OR the invoker fails an owner-policy resolver or parent-entity ACL
- THEN the runtime fails closed before any storage byte read or model call (`403 agent_attachment_access_denied` or `404 agent_attachment_not_found`, never leaking cross-tenant existence).

##### Scenario: Headless scheduled or event-triggered workflow passes an attachment
- WHEN a scheduled or event-triggered `ProcessDefinition` / workflow invokes an agent with `__files`
- THEN `executeInvokeAgent` resolves the workflow's execution principal (`effectiveUserId`, failing closed if absent), and native attachment authorization evaluates `attachments.view` (`effectiveAcl`) plus `attachmentService` owner/parent policies against that execution principal.

##### Scenario: Run detail filters `inputAttachments` against the requesting viewer's current attachment access
- WHEN a same-org viewer with `agent_orchestrator.trace.view` requests `GET /api/agent_orchestrator/runs/[id]` for a run with persisted `inputAttachments`, and the viewer lacks `attachments.view`, is denied access by an attachment owner policy (e.g. `documents.document-attachments` or `messages.message-attachments`), had attachment access revoked after the run, or the attachment was deleted
- THEN `GET /api/agent_orchestrator/runs/[id]` omits every unauthorized/revoked/deleted entry from `run.inputAttachments` (never exposing decrypted `fileName`, `as`, `attachmentId`, or `sha256` for files the viewer cannot currently read), while keeping full encrypted `AgentRun.inputAttachments` intact internally for authorized reruns.

#### ADDED Requirement: Explicit typed errors for size, MIME, empty content, storage configuration, bounded-read capability, and unsupported model modality
The system SHALL reject any attachment that cannot be delivered intact or read within an enforceable streaming byte ceiling with a typed error (`422`, `503`, or `504`) and SHALL NEVER degrade a native agent input attachment to `metadata-only`, silently truncate its text, or fall back to an unbounded `driver.read` call.

##### Scenario: Oversized, unsupported MIME, empty text, or non-multimodal model fails explicitly
- WHEN an attachment exceeds count, per-type byte, text-char, or remaining total-run byte limits (including when DB `fileSize` metadata is stale), OR has an unsupported MIME type / invalid UTF-8 / empty content, OR targets a model lacking the required `vision`/`pdf` capability
- THEN the runtime passes the remaining total-run byte budget into each bounded `readAuthorized` call, aborts the stream before exceeding the cap, and fails explicitly with the matching typed code (`agent_attachment_limit_exceeded`, `agent_attachment_unsupported_type`, `agent_attachment_empty_content`, or `agent_attachment_model_unsupported`, HTTP `422`) with zero model requests sent (or, for an unknown model that rejects a modality upstream, fails the run with `agent_attachment_model_unsupported` without output repair or `metadata-only` fallback).

##### Scenario: Storage configuration fault, missing bounded-read capability, or access timeout surfaces explicitly
- WHEN `attachmentService` raises `AttachmentStorageConfigurationError`, the resolved storage driver omits `readStream` or advertises `capabilities.streamingDownload === false`, `attachmentService` is absent from DI, or an owner-policy resolver times out (`504`)
- THEN `NativeAgentRunner` propagates `AttachmentStorageConfigurationError` unmodified (`503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID`), refuses drivers lacking bounded streaming without calling `driver.read` (`503 agent_attachment_bounded_read_unsupported`), maps missing DI service to `503 agent_attachment_service_unavailable`, and maps access timeouts to `504 agent_attachment_access_timeout`.

#### ADDED Requirement: Memory-safe observer/trace summarization and non-PII span telemetry for binary attachments
The system SHALL summarize binary, `data:`-URL, and AI SDK v6 tagged `{ type: 'url', url }` / `{ type: 'data', data }` file parts to `{ type: 'file', mediaType, bytes, sha256 }` before `cloneForObserver` in both `toModelCallStartEvent` and `createSynthesizedModelCall` in `agent-call-observer.ts` and before hashing or retention in `nativeModelCallRecorder.ts`, and SHALL record only non-PII aggregate attachment telemetry on unencrypted `AgentSpan` attributes without exceeding either `SUMMARY_CHAR_LIMIT` or the `RunManifest` character budget.

##### Scenario: Multi-step or toolless native run with a PDF records full trace without cloning raw bytes or writing PII filenames to spans
- WHEN a native run (tool-enabled or toolless) with a 10 MiB PDF completes under `captureLevel: 'full'`
- THEN `agent-call-observer.ts` never `structuredClone`s raw PDF bytes or base64 data URLs, `nativeModelCallRecorder` hashes and retains only the `{ type: 'file', mediaType, bytes, sha256 }` summary, `agent-trace-content` stores the AES-GCM-encrypted sanitized payload, `RunManifest` records only count/total_bytes/media_types, and unencrypted `AgentSpan.attributes` records `om.input.attachments.{count,total_bytes,media_types}` (plus `digests` only when within `SUMMARY_CHAR_LIMIT = 4000`) without `fileName`.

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

**Takeaway:** All authorization, limit enforcement, and byte loading execute fail-closed and read-only in `NativeAttachmentResolver` through the public `attachmentService` DI boundary before any `AgentRun` row or LLM call is created; `agent-call-observer.ts` summarizes binary/data-URL parts before cloning; and `runAiAgentObject` places untrusted file text strictly inside the user message.

### 1. Authorization Model (Interactive, API Key, Agent Token, Workflows & Headless Processes)

Every caller path reaches `NativeAgentRunner` with `{ tenantId, organizationId, userId, invoker, runAs }`:

| Entry point | `ctx.invoker` | `invokerAuth` passed to `attachmentService` | Headless / non-human behavior |
|---|---|---|---|
| Staff run / Playground (`POST /agents/:id/run`) & Rerun (`POST /runs/:id/rerun`) | `{ kind: 'user', userId }` | `{ sub: userId, userId, tenantId, orgId: organizationId }` | N/A (authenticated human) |
| API key (`POST /agents/:id/run` with key or `aiAgentRunDispatcher`) | `{ kind: 'api_key', apiKeyId, ownerUserId }` | `buildAttachmentAccessAuth`: `{ sub: 'api_key:' + apiKeyId, isApiKey: true, keyId: apiKeyId, ...(verifiedSessionUserId ? { userId: verifiedSessionUserId } : {}), tenantId, orgId: organizationId }` | **Critical anti-escalation rule:** `invoker.ownerUserId` (`record.createdBy` on regular keys) is **never** passed as `userId`/`apiKeyUserId`. Instead of making `invokerFromAuth` (`lib/access/invokeDenial.ts:11-20`) or `AiAgentRunDispatchCaller` async, `NativeAttachmentResolver` lazily loads the `ApiKey` row via `em` and calls `resolveVerifiedSessionKeyUserId(em, key)` (`packages/core/src/modules/api_keys/services/sessionKeyRoles.ts:15-30`, matching `buildAttachmentAccessAuth` in `packages/core/src/modules/attachments/lib/access-rows.ts:68-98` and `attachments/AGENTS.md:113`) only when `invoker.kind === 'api_key'` and `__files` is non-empty — preventing caller spoofing while keeping sync callers untouched. Regular machine keys evaluate strictly on `api_key:<keyId>` roles (`documents` passes via role share/`documents.manage`; `messages` denies `404` per existing policy). |
| Agent token (`POST /agent-api/agents/:id/run`) | `{ kind: 'agent_token', agentUserId, onBehalfOfUserId, grantId }` | `{ sub: agentUserId, userId: agentUserId, tenantId, orgId: organizationId }` (the provisioned `kind: 'agent'` `User` UUID) | Authorized strictly by the agent principal's scoped role + shares (never widens to `obo` human). |
| Workflow / `ProcessDefinition` (`INVOKE_AGENT` — manual, scheduled, or event-triggered) | `{ kind: 'workflow', actingUserId }` | `{ sub: actingUserId, userId: actingUserId, tenantId, orgId: organizationId }` where `actingUserId` = `resolveWorkflowPrincipalUserId` (1. declared workflow execution grant principal, 2. human `initiatedBy`, 3. `definition.createdBy`; fails closed with `InvokeAgentPrincipalMissingError` / `INVOKE_AGENT_TRIGGER_GRANT_REQUIRED` when absent) | Runs under the workflow's real `User` (`kind: 'service'`) principal; requires `attachments.view` + parent-entity feature in workflow grant (and document share/`documents.manage` for `documents:document`). Never anonymous/system. |
| Eval replay (`evalReplayService`) | `{ kind: 'user', userId }` / `{ kind: 'api_key', apiKeyId, ownerUserId: null }` / agent principal for CLI sentinel `'ci'` | Same as `user` / `api_key` / `agent_token` above; `evalReplayService` maps `'api_key:<uuid>'` `triggeredBy` strings to `{ kind: 'api_key', apiKeyId, ownerUserId: null }`, and if `actingUserId` is non-UUID (e.g. sentinel `'ci'` when no principal is provisioned), Phase A fails closed with `403 agent_attachment_access_denied` before querying `attachmentService`. | CLI `'ci'` uses the agent's own provisioned principal (`principalSelf.agentUserId`). |

**Ordered enforcement gates (all fail-closed before any storage byte read):**
1. **Nested sub-run gate (`ctx.parentRunId ?? getCurrentRunId()`):** If `Boolean(ctx.parentRunId ?? getCurrentRunId())` is true (matching `AgentRuntimeService` at `lib/runtime/agentRuntime.ts:38,120`) and `__files.attachments.length > 0`, fail immediately with `422 agent_attachment_not_accepted` (and catch `isAgentAttachmentError` in `ai-tools.ts:142-151` so `delegate_agent` returns only `err.code`, never raw `[internal]` error text). Prevents a prompt-injected primary agent from using `delegate_agent` as an oracle to read arbitrary attachments accessible to the parent's invoker.
2. **Invoker ACL fix (`resolveCallerAcl` → `loadInvokerAcl`):** Update `resolveCallerAcl` (`lib/runtime/persistence.ts:289-308`) to delegate to `loadInvokerAcl(container, resolveInvoker(ctx), scope)` so `principalIdForInvoker(invoker)` and `loaded.organizations` membership checks (`lib/access/agentInvokeAccess.ts:86-94`) are enforced consistently on every run.
3. **Effective `attachments.view` gate (pre-DB-lookup, preserving `AgentPrincipalMissingError` semantics):**
   - For runs **without** `__files`: `resolveEffectiveToolAcl` stays in its exact post-`createRun` position (`nativeAgentRunner.ts:227-235`), preserving existing failed-run persistence for `AgentPrincipalMissingError` on attachment-free runs.
   - For runs **with** non-empty `__files`: compute `effectiveAcl = await resolveEffectiveToolAcl(container, agentId, entry, ctx)` in Phase A (pre-`createRun`, matching `resolveRunAsForAgent`'s pre-`createRun` `409 agent_principal_missing` behavior so unauthorized/unprincipled attachment runs never create orphan rows) and reuse the computed `acl` after `createRun` without re-querying RBAC.
   - Assert `authorizeFeatures(['attachments.view'], { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin })`. In default `intersect` mode with a bound `AgentPrincipal`, **both** the invoker and the agent principal must hold `attachments.view`. Checking this before any attachment DB query prevents unauthorized callers from probing attachment UUIDs (and enforces `attachments.view` even on `isPublic: true` partitions where `evaluateAttachmentAccess` omits `requiresReadFeature`).
4. **Strict non-null tenant & organization pinning:** `attachmentService.describeManyAuthorized` / `readAuthorized` explicitly reject empty/null `auth.tenantId`, empty/null `auth.orgId`, or non-UUID `attachmentId` (`403`/`404`) before querying, then pin DB lookups to exact `{ id, tenantId: auth.tenantId, organizationId: auth.orgId }` (never widened even for `isSuperAdmin: true`). Global `(null, null)` and partial-null rows can never match.
5. **Batched, read-only owner-policy & parent-entity evaluation (`requirePrivateReadFeature: true`, `requireParentEntityAccess: true`):** Inside `attachmentService.describeManyAuthorized` (sharing a single `AttachmentAccessContext` so `context.subjects` deduplicates `projectSubject` once per batch rather than `2N` times, and calling `primeAttachmentParentFeatures` to batch-load polymorphic parent-entity features into `context.parentFeatureCache`) and `readAuthorized`, `evaluateAttachmentAccess` executes with `{ action: 'read', requireAuthForPublic: true, requireParentEntityAccess: true, requirePrivateReadFeature: true }` unconditionally (failing closed if `resolveAccessContext` is unavailable, unlike `assertScopedAccess`), and explicitly calls `assertAttachmentStoragePartitionExists(Boolean(partition))` (unlike `describeManyScoped`). Both methods are strictly **read-only** (zero `em.flush()` calls, safe inside `withAgentActor` + `agentNoBypassSubscriber`). This enforces:
   - Live `projectSubject` via `rbacService.loadAcl` (neutralizing forged `isSuperAdmin`, enforcing org membership);
   - `BYTE_OWNER_REQUIREMENTS` (hard-requiring `documents.document-attachments` and `messages.message-attachments` even on legacy partitions);
   - All registered owner-policy resolvers (`documents`, `messages`, `inbox_ops`, `customers`, `sync_excel`, `eudr`);
   - Parent-entity ACL checks (`parent-entity-access.ts`, failing closed on `unregistered_parent_entity`);
   - Strict partition validation (`assertAttachmentStoragePartitionExists`, propagating `AttachmentStorageConfigurationError`).
6. **Opaque errors & timeout mapping:** Missing attachments, cross-tenant/cross-org attachments, and owner-policy `404` denials (`documents`/`messages`) all map to `404 agent_attachment_not_found`; `401` and `403` denials map to `403 agent_attachment_access_denied`; resolver/projection timeouts (`504`) map to `504 agent_attachment_access_timeout` (never leaking raw `CrudHttpError`).
7. **Zero direct entity/driver bypass & direct-reader clearance:** `agent_orchestrator` resolves ONLY `attachmentService` via DI (`container.resolve<AttachmentService>('attachmentService')`). If `attachmentService` is absent from DI on a run with `__files`, fail closed with `503 agent_attachment_service_unavailable`. Once PR #14316 removes `attachmentStager.ts` and native routes all reads through `attachmentService`, add `packages/enterprise/src/modules/agent_orchestrator/data/attachment-access.ts` exporting `enforcesOwnerAccessOnDirectReads = true` (and run `yarn generate`) so `listUnguardedAttachmentReaders()` clears `agent_orchestrator`.

### 2. Delivery Mechanics & Fail-Closed Error Contract (Zero Silent `metadata-only`)

#### Supported MIME Allowlist & Delivery Mode

| `acceptedMediaTypes` class | Allowed MIME types (normalized lowercase, parameters stripped) | Delivery to model | Untrusted screening & placement |
|---|---|---|---|
| `'image'` | `image/png`, `image/jpeg`, `image/webp`, `image/gif` | Binary `ModelMessage` `FilePart` (`{ type: 'file', mediaType, filename, data: Uint8Array }`) appended to last user message after `convertToModelMessages` | Binary modality; `defineAgent.ts` and `fileAgentNative.ts` append a static untrusted-attachment instruction to `systemPrompt` when `acceptedMediaTypes` is non-empty |
| `'pdf'` | `application/pdf` | Binary `ModelMessage` `FilePart` (`{ type: 'file', mediaType: 'application/pdf', filename, data: Uint8Array }`) appended to last user message after `convertToModelMessages` | Binary modality; requires model `pdf` capability |
| `'file'` | `text/*` (including `text/plain`, `text/markdown`, `text/csv`, `text/xml`, `text/yaml`, and `text/html` treated strictly as raw source text, never rendered), `application/json`, `application/xml`, `application/yaml` (RFC 9512), `application/x-yaml`, `application/csv` — MUST decode via `new TextDecoder('utf-8', { fatal: true })` and contain no NUL byte `\u0000` | UTF-8 text (`kind: 'text'`, `textContent`) appended inside the **user message** wrapped in escaped nonce-delimited `<untrusted_attachment nonce="..." name="..." media_type="...">...</untrusted_attachment>` framing (file content NEVER enters `systemPrompt`) | Screened by `GuardrailService.checkInput()` as `UntrustedSpan` with `sourceKind: 'document'`, `sourceRef: attachmentId`, `locator: 'attachment:text'` (score-based `block`/`warn`/`pass`; never puts PII `fileName` in unencrypted `AgentGuardrailCheck.evidence`) |

- **Strict tag and attribute escaping:** Before wrapping `textContent` in `<untrusted_attachment nonce="..." name="..." media_type="...">...</untrusted_attachment>`, escape `"`, `<`, `>`, `&` in `name` and `media_type` attributes, and escape any literal `<untrusted_attachment` or `</untrusted_attachment` sequences in `textContent` (mirroring `escapeUntrustedInputValue` in `lib/guardrails/integrity/untrustedInput.ts:59-61`).
- **Unsupported MIME types** (e.g., `application/zip`, `application/octet-stream`, `image/svg+xml`, `image/tiff`, `audio/*`, `video/*`, `.docx`, `.xlsx`, binary masquerading as `text/plain`): rejected pre-run with `422 agent_attachment_unsupported_type`.
- **Empty files:** `fileSize === 0`, `buffer.byteLength === 0`, or whitespace-only text after UTF-8 decoding → rejected with `422 agent_attachment_empty_content`.
- **`as` display name:** Optional caller label (`max 255` chars), sanitized via basename + control-char stripping; used strictly as display metadata in the user-message framing and `FilePart.filename` — **never** used to infer MIME type.
- **`ocrText: true`:** Rejected on native with `422 agent_attachment_envelope_invalid` (native never runs hidden `OcrService` LLM calls or silently ignores flags). `ocrText: false` or omitted is accepted.
- **Text-file loading:** Always reads bytes via `attachmentService.readAuthorized(...)` (never depends on `Attachment.content` being pre-populated by OCR), ensuring `.txt`/`.csv`/`.json`/`.md` uploads on partitions with `requiresOcr: false` work deterministically.

#### Model Capability Detection (Pure Pre-Flight + Runtime Backstop)

1. **Additive capability metadata on `LlmModelInfo` (`packages/shared/src/lib/ai/llm-provider.ts`):** Add optional `inputModalities?: readonly ('text' | 'image' | 'pdf')[]` and populate accurate declarations across built-in adapters in `packages/ai-assistant` (`anthropic`, `google`, `azure`, and `openai-compatible-presets.ts` including `openai`).
2. **Pure metadata pre-flight check (before Phase B byte reads and before `createRun`):** Export a pure `resolveAgentTargetModelMetadata(...)` helper in `@open-mercato/ai-assistant` that resolves `{ providerId, modelId, inputModalities }` from agent defaults + tenant runtime overrides + env config **without calling `createModelFactory().resolveModel()`** (so it never consumes a `modelReplay.ts` recording slot or initializes provider SDK clients). When `getModelFactoryOverride()` is active (offline `modelReplay` CI runs with no provider API keys in `process.env`), resolve catalog metadata purely from explicit/default `providerId` + `modelId` without calling `registry.resolveFirstConfigured()` (never throwing `no_provider_configured` during replay).
   - If the resolved model exists in the provider's catalog with `inputModalities` and lacks `'image'` (when any image is attached) or `'pdf'` (when any PDF is attached) → fail immediately with `422 agent_attachment_model_unsupported`.
   - For built-in providers whose wire protocol does not support inline `application/pdf` file parts (e.g., generic `openai-compatible` without explicit PDF declaration) → fail immediately with `422 agent_attachment_model_unsupported` when a PDF is attached.
3. **Runtime provider-refusal backstop (for custom/unlisted models):** If a custom/unlisted model passes pre-flight and the upstream provider rejects the request with a 400 indicating unsupported image/PDF/file input (matched structurally on unwrapped `AI_APICallError` 400 messages), `NativeAgentRunner` classifies it as `AgentAttachmentModelUnsupportedError` (`code: 'agent_attachment_model_unsupported'`), persists `failRun`, skips the 1-turn structured-output repair retry, and returns HTTP `422` (never retries or degrades to `metadata-only`).

#### Typed Error Hierarchy (`lib/runtime/errors.ts`)

Add `AgentAttachmentError` (and structural matcher `isAgentAttachmentError` surviving queue/module boundaries, mirroring `isAgentInvokeDeniedError`) with stable codes:

| Error code | HTTP status | Trigger | Run row created? |
|---|---|---|---|
| `agent_attachment_envelope_invalid` | `422` | Malformed `__files`, unknown keys, duplicate `attachmentId`, `ocrText: true` | No (pre-run gate) |
| `agent_attachment_not_accepted` | `422` | Agent omits `acceptedMediaTypes`, does not accept the attachment's media class, or nested `delegate_agent` sub-run passed `__files` | No (pre-run gate) |
| `agent_attachment_limit_exceeded` | `422` | Count, per-type byte cap, text char cap, or total batch byte cap exceeded | No (pre-run gate) |
| `agent_attachment_access_denied` | `403` | `effectiveAcl` lacks `attachments.view`, non-UUID sentinel principal, or `attachmentService` denies with `401`/`403` | No (pre-run gate) |
| `agent_attachment_not_found` | `404` | Attachment missing, wrong tenant/org, global row, or owner-policy `404` (`documents`/`messages`) | No (pre-run gate) |
| `agent_attachment_unsupported_type` | `422` | MIME type outside allowlist or invalid UTF-8 / NUL bytes in text file | No (pre-run gate) |
| `agent_attachment_empty_content` | `422` | 0-byte file or empty/whitespace-only text file | No (pre-run gate) |
| `agent_attachment_model_unsupported` | `422` | Target model/provider lacks `image` or `pdf` capability (pre-flight or runtime backstop) | No (pre-flight) / Failed run (runtime backstop) |
| `agent_attachment_unreadable` | `422` | Non-configuration storage read failure (`File not available` / missing blob) | No (pre-run gate) |
| `agent_attachment_bounded_read_unsupported` | `503` | Resolved storage driver omits `readStream` or advertises `capabilities.streamingDownload === false` when bounded `maxBytes` read is required | No (pre-run gate) |
| `agent_attachment_service_unavailable` | `503` | `attachmentService` missing from DI container | No (pre-run gate) |
| `agent_attachment_access_timeout` | `504` | `evaluateAttachmentAccess` subject-projection or owner-resolver timeout (`504`) | No (pre-run gate) |
| `ATTACHMENT_STORAGE_CONFIGURATION_INVALID` | `503` | `AttachmentStorageConfigurationError` from `attachmentService` — propagated unmodified | No (pre-run gate) |
| `guardrail_blocked` | `422` | Text attachment triggers a blocking prompt-injection rule in `GuardrailService.checkInput()` | Yes — failed `AgentRun` + `AgentGuardrailCheck` (post-`createRun`, pre-LLM) |

### 3. Limits & Cost Controls

#### Configurable Limits

| Parameter | Default | Hard Ceiling | Env Var |
|---|---|---|---|
| Max attachments per run | `5` | `20` (`agentFileInputSchema`) | `OM_AGENT_NATIVE_ATTACHMENT_MAX_COUNT` |
| Max single image size | `5 MiB` (`5_242_880` B) | `20 MiB` | `OM_AGENT_NATIVE_ATTACHMENT_MAX_IMAGE_BYTES` |
| Max single PDF size | `10 MiB` (`10_485_760` B) | `25 MiB` | `OM_AGENT_NATIVE_ATTACHMENT_MAX_PDF_BYTES` |
| Max single text file bytes | `512 KiB` (`524_288` B) | `2 MiB` | `OM_AGENT_NATIVE_ATTACHMENT_MAX_TEXT_BYTES` |
| Max single text file characters | `128_000` chars | `512_000` chars | `OM_AGENT_NATIVE_ATTACHMENT_MAX_TEXT_CHARS` |
| Max total attachment bytes per run | `20 MiB` (`20_971_520` B) | `32 MiB` | `OM_AGENT_NATIVE_ATTACHMENT_MAX_TOTAL_BYTES` |

- **Two-stage bounded enforcement & mandatory bounded-read capability (no unbounded `driver.read` fallback):**
  - Checked first against `Attachment.fileSize` metadata in Phase A (zero bytes allocated).
  - In Phase B, `NativeAttachmentResolver` reads attachments sequentially while tracking `totalBytesRead` and passes the remaining total-run byte budget into every read: `const remainingRunBudget = effectiveLimits.maxTotalBytes - totalBytesRead; const perFileMaxBytes = Math.min(perTypeLimitBytes, remainingRunBudget)`. If `perFileMaxBytes <= 0`, Phase B fails immediately with `422 agent_attachment_limit_exceeded` before calling `readAuthorized`.
  - **Bounded-read capability contract:** Whenever `maxBytes` is provided to `attachmentService.readAuthorized(...)`, the resolved storage driver MUST satisfy `supportsBoundedStreamRead(driver)` — i.e., `typeof driver.readStream === 'function'` AND, when `capabilities` is present (`StorageDriverInstance`, `packages/shared/src/lib/storage/storage-driver.ts:108,157`), `driver.capabilities.streamingDownload === true` (all built-in drivers — `localDriver`, `storage-provider-local`, `storage-s3`, `enterprise-storage-cloudflare-r2`, `enterprise-storage-gcs`, and `enterprise-storage-azure-blob` — already implement `readStream` and advertise `streamingDownload: true`).
  - **Typed refusal when driver lacks bounded streaming:** If `!supportsBoundedStreamRead(driver)`, `readAuthorized` MUST NOT fall back to `driver.read(...)` (which would allocate an arbitrarily large stale-metadata blob in Node heap before checking its length). Instead, `readAuthorized` fails closed before allocating any bytes by throwing `CrudHttpError(503, { error: ..., code: 'ATTACHMENT_BOUNDED_READ_UNSUPPORTED' })`, which `NativeAttachmentResolver` maps to `503 agent_attachment_bounded_read_unsupported` (pre-run gate; no `AgentRun` row; never retried as a transient capacity error).
  - On compliant drivers, `readAuthorized` reads `driver.readStream(partitionCode, storagePath)` through a bounded byte-counting stream reader (mirroring `readRequestBodyWithinLimit` at `attachment-service.ts:476-502`), immediately calling `stream.destroy()` and throwing `CrudHttpError(413, { code: 'ATTACHMENT_SIZE_LIMIT_EXCEEDED' })` → `422 agent_attachment_limit_exceeded` as soon as streamed bytes exceed `maxBytes`. Phase B then adds `buffer.byteLength` to `totalBytesRead` and re-verifies decoded text character length, guaranteeing peak buffered bytes across the entire batch never exceed `effectiveLimits.maxTotalBytes` even with stale `Attachment.fileSize` metadata.
- **Per-agent narrowing:** `DefineAgentInput` may optionally declare `attachmentLimits?: { maxCount?: number; maxImageBytes?: number; maxPdfBytes?: number; maxTextBytes?: number; maxTextChars?: number; maxTotalBytes?: number }`, clamped via `Math.min(agentLimit, deploymentLimit)` — an agent can only narrow, never exceed deployment ceilings.
- **Malformed env vars:** Logged with warning and fall back to defaults (never widen to infinity).

#### Cost Accounting & Multi-Step Amplification

- **Direct token accounting:** OpenAI, Anthropic, and Google Gemini report image, PDF, and text input tokens inside `usage.inputTokens` and `inputTokenDetails.{noCacheTokens, cacheReadTokens, cacheWriteTokens}`. `NativeAgentRunner.buildUsageStamp` → `normalizeAiSdkUsage` → `computeRunCost` already prices each step individually using `AgentModelPriceSchedule` (including tiered `when.minPromptTokens` context-window thresholds) and persists `AgentRun.cost` (`MoneyColumns`), `costMicros`, `usageDetail`, and `costBreakdown` with zero new money fields required.
- **Audio exclusion prevents mispricing:** Because `normalizeAiSdkUsage` (`lib/pricing/usageNormalizer.ts:120-146`) does not split `input_audio`, rejecting `audio/*` in v1 avoids silent misbilling.
- **Zero shadow OCR cost:** Never calling `OcrService` on the native path ensures 100% of attachment inference spend appears on `AgentRun.cost` and `AgentSpan` (`om.cost.micros`).
- **Multi-step tool-loop amplification:** Because AI SDK re-sends the user message (including `FilePart`s) on every tool-loop step, a `K`-step tool loop with a large PDF multiplies input tokens by up to `K` (mitigated where provider prompt caching hits `cache_read`). The 1-turn structured-output repair retry (`nativeAgentRunner.ts:777-944`, calling `runAiAgentObject` at `:865-877`) uses `buildStructuredOutputRepairPrompt` and does **not** re-attach `preResolvedAttachments`. Attachment-accepting agents with tools should set conservative `loop.maxSteps` and prefer providers with prompt caching.

### 4. Trace Capture, Encryption, Rerun & Eval Replay

1. **Encrypted persistence (`AgentRun.inputAttachments`):**
   - Persisted at `createRun` time (immutable thereafter) with the schema `PersistedRunInputAttachment[]`: `{ attachmentId, as?, fileName, mimeType, fileSize, sha256, delivery: 'bytes' | 'text' }`.
   - Encrypted at rest via `agent_orchestrator/encryption.ts` (`defaultEncryptionMaps` on `agent_orchestrator:agent_run`, adding `{ field: 'input_attachments' }`), read via `findOneWithDecryption` / `findWithDecryption`.
   - **Never** stores raw file bytes or decoded text in `agent_runs`.
   - **Run-detail access boundary (`GET /api/agent_orchestrator/runs/[id]` & `GET /api/agent_orchestrator/runs`):** Full `AgentRun.inputAttachments` stays internal for `POST /runs/[id]/rerun`, `evalCases.createFromRun`, `corrections.create`, and `canonicalInputKey`. `GET /api/agent_orchestrator/runs` excludes `input_attachments` from `list.fields`. `GET /api/agent_orchestrator/runs/[id]` MUST NOT serialize raw `run.inputAttachments` directly: when non-empty, it evaluates the requesting viewer's live attachment access (`attachments.view` on viewer ACL + `attachmentService.describeManyAuthorized({ attachmentIds, auth: viewerAuth, requirePrivateReadFeature: true, onDenied: 'omit' })` pinned to `{ tenantId: run.tenantId, orgId: run.organizationId }`, using `buildAttachmentAccessAuth` + verified `sessionBoundUserId` for API-key viewers) and returns only the entries the viewer is currently permitted to read — failing closed to `[]` for any denied, revoked, or deleted attachment or if `attachmentService` is unavailable/errors, so a same-org trace viewer never sees filenames, aliases, or attachment IDs of private files they cannot read.
   - `privacy.ts` already covers `agent_runs` under `agent_orchestrator.runs`; `data-exit.ts` omits `input_attachments` from `allowFields` (same policy as `input`, since `fileName` may contain PII), while retention/erasure purges `agent_runs` as before.
2. **Memory-safe observer & trace capture (`agent-call-observer.ts`, `nativeModelCallRecorder.ts`, `contentCapture.ts`):**
   - **Observer pre-clone summarization (`packages/ai-assistant/.../lib/agent-call-observer.ts`):** Summarize binary and URL-backed file parts (`Uint8Array`, `ArrayBuffer`, `Buffer`, `FilePart`, `ImagePart`, `URL`, `data:` string URLs, and AI SDK v6 tagged `{ type: 'url', url }` / `{ type: 'data', data }` shapes) to `{ type: 'file', mediaType, bytes, sha256 }` **before** calling `cloneForObserver(...)` in **both** `toModelCallStartEvent` (`:163`, tool-enabled loop) and `createSynthesizedModelCall().start()` (`:332`, toolless object runs), so `structuredClone` never duplicates 20 MiB buffers on any run.
   - **Defense-in-depth summarizer (`contentCapture.ts` & `nativeModelCallRecorder.ts`):** Extend `readFileSource` in `lib/trace/contentCapture.ts:135-142` to inspect `'url'` (string `data:` URIs or `URL` instances) and unwrap AI SDK v6 tagged `{ type: 'url', url }` / `{ type: 'data', data }` `part.data` wrappers, and apply the same lightweight binary-part sanitizer in `nativeModelCallRecorder.onModelCallStart` before `hashCanonical(...)` and before storing `requestContent`. This guarantees deterministic `requestSha256` hashing of attachment content (fixing `canonicalJsonStringify` at `packages/ai-assistant/src/modules/ai_assistant/lib/agent-definition-hash.ts:26-54` silently dropping `Uint8Array` and `URL` values) and zero raw buffer retention in RAM.
   - At `captureLevel: 'full'`, `agent-trace-content` (`llm_request`) stores `FilePartSummary` for binary parts and secret/PII-scrubbed, cap-bounded (`OM_AGENT_TRACE_CONTENT_MAX_BYTES`) text for text attachments, sealed fail-closed via `sealArtifactPayload` under tenant DEK (`agent_run.input` encryption map).
   - **Span & manifest telemetry (non-PII, budget-safe):**
     - Declare `om.input.attachments.{count,total_bytes,media_types,digests}` in `lib/trace/genAiAttributes.ts` (`OM_LLM_ATTRIBUTES` / `TYPED_ATTRIBUTE_SCHEMAS`).
     - Unencrypted `AgentSpan.attributes` (on the root/first LLM span in `lib/runtime/nativeTraceCapture.ts`, which enforces `SUMMARY_CHAR_LIMIT = 4000` via `fitsSpanAttributeCap`) records non-PII aggregate keys `om.input.attachments.count`, `om.input.attachments.total_bytes`, and `om.input.attachments.media_types`, and adds `om.input.attachments.digests` (`sha256[]`) **only when the combined span attributes remain within `SUMMARY_CHAR_LIMIT`** (never triggering the `buildLlmSpanAttributes` cap fallback that would drop LLM metadata; the authoritative full digest list is always persisted in encrypted `AgentRun.inputAttachments`) — **never** `fileName`, bytes, or text.
     - `RunManifest` (`lib/trace/runManifest.ts`, `RUN_MANIFEST_MAX_CHARS = 4000`) records ONLY `om.input.attachments.count`, `om.input.attachments.total_bytes`, and `om.input.attachments.media_types` (omitting `digests` so 20× SHA-256 arrays never crowd out `om.tools.names` or `om.tool_acl`).
   - OTel export (`lib/trace/otel/genAiContent.ts`) already converts `FilePartSummary` to `{ type: 'file', ...(modality ? { modality } : {}), mime_type, size, sha256 }` and scrubs PII/secrets under the `65_536`-byte attribute cap and `4 MiB` per-run budget.
3. **Shared reconstruction helper (`reconstructRunInputWithFiles`):**
   - Pure helper in `lib/runtime/fileInput.ts` taking `(businessInput, inputAttachments)`: returns `businessInput` unchanged when `inputAttachments` is null/empty; when non-empty and `businessInput` is a plain object, returns `{ ...businessInput, __files: { attachments: inputAttachments.map(({ attachmentId, as }) => ({ attachmentId, ...(as ? { as } : {}) })) } }` (for non-object legacy inputs, wraps or omits safely without crashing spread).
4. **Rerun (`POST /api/agent_orchestrator/runs/:id/rerun`):**
   - Loads `sourceRun` via `findOneWithDecryption` (decrypting both `input` and `inputAttachments`).
   - Reconstructs `rerunInput = reconstructRunInputWithFiles(sourceRun.input, sourceRun.inputAttachments)` **before** `runRouteMutationGuards` so mutation guards inspect the full payload including `__files`.
   - Executes `agentRuntime.run` under the **rerunning caller's** fresh auth context so `attachments.view`, tenant/org scope, owner policies, current limits, and current model capabilities are all re-checked live (never cached).
   - Extracts a shared `agentAttachmentErrorResponse(err, options)` helper in `lib/runtime/agentRunHttp.ts` (invoked by both `agentRunErrorResponse` and `api/runs/[id]/rerun/route.ts`'s `catch` block alongside existing `attachmentStorageErrorResponse`), mapping all `isAgentAttachmentError` codes on rerun **without** altering `rerun/route.ts`'s existing non-attachment error shapes.
   - Logs a structured warning if a re-read attachment's SHA-256 differs from `sourceRun.inputAttachments[i].sha256` and stamps the new run's verified `sha256`.
5. **Eval cases, correction flywheel, online golden-match, and eval replay (`commands/corrections.ts` & `lib/eval/`):**
   - **Both** `agent_orchestrator.evalCases.createFromRun` and `agent_orchestrator.corrections.create` in `commands/corrections.ts` call `reconstructRunInputWithFiles(run.input, run.inputAttachments)` so eval cases created directly from runs OR via human corrections preserve `__files` inside `AgentEvalCase.input` (already encrypted via `encryption.ts`).
   - **Canonical `inputKey` normalization (`lib/eval/canonicalInputKey.ts`):** Normalize `__files` inside `canonicalInputKey` itself (strip empty `__files: { attachments: [] }`, drop `ocrText: false` and empty/null `as`, apply the same `as` basename sanitizer) so manual/edited eval cases, `draftEvalCase`, `evalCases.approve`, and online golden-match (`evalRuntimeService.ts` calling `canonicalInputKey(reconstructRunInputWithFiles(run.input, run.inputAttachments))`) always compute identical SHA-256 keys — while attachment-free runs keep byte-identical legacy keys. Note: `inputKey` matches attachment identity (`attachmentId`, normalized `as`), not blob content hash.
   - **Live & DB-backed eval replay (`evalReplayService.ts`):** Passes `AgentEvalCase.input` (including `__files`) into `agentRuntime.run(...)` under `suiteRun.triggeredBy` (mapping `'api_key:<uuid>'` triggers to `{ kind: 'api_key', apiKeyId, ownerUserId: null }`, or using the agent's provisioned principal for CLI `'ci'`; non-UUID `'ci'` without a principal fails closed with `403 agent_attachment_access_denied`).
   - **Offline model replay (`modelReplay.ts`):** `requestKey(options)` already encodes `Uint8Array` via base64 before SHA-256 fingerprinting. Extend `requestKey(options)` to canonicalize `<untrusted_attachment nonce="[0-9a-f]+">` (and matching closing tags) to a stable replay placeholder so random per-run nonces never cause false `model_fixture_request_mismatch`. Because Phase A model capability lookup is pure metadata (no `resolveModel()` call, and skips `registry.resolveFirstConfigured()` when `getModelFactoryOverride()` is active), it consumes zero replay slots and works without provider API key env vars in CI. Missing DB attachments fail closed with `agent_attachment_not_found`.

### 5. Agent Capability Declaration & PR #14313 Alignment

- **`DefineAgentInput` & `AgentRegistryEntry` (`lib/sdk/defineAgent.ts`):** Add optional `acceptedMediaTypes?: AiAgentAcceptedMediaType[]` (deduplicated, validated against `['image', 'pdf', 'file']`) and optional `attachmentLimits?: AgentAttachmentLimits`. Forward `acceptedMediaTypes` to `defineAiAgent(...)`. When `acceptedMediaTypes` is non-empty, append a static untrusted-attachment instruction to the `systemPrompt` passed into `defineAiAgent(...)` (`defineAgent.ts:439-445`, mirroring `buildUntrustedInputInstruction` while leaving `entry.instructions` clean for display).
- **Definition hashing (`lib/trace/definitionHash.ts`):** Include `acceptedMediaTypes` and `attachmentLimits` in `computeCodeAgentDefinitionHash` (`definitionHash.ts:30-38`) **only when non-empty / defined** (matching the conditional `GOVERNANCE.json` hashing pattern in `computeFileAgentDefinitionHash` at `definitionHash.ts:47-59`), so existing agents preserve byte-identical `definitionHash` / `agentVersion`.
- **File-defined agents (`lib/sdk/agentMarkdown.ts`, `lib/sdk/fileAgentNative.ts`, `packages/cli/src/lib/generators/extensions/agent-files.ts`, `generated/file-agents.generated.ts`):** Add `acceptedMediaTypes` to `LIST_KEYS` in `agentMarkdown.ts` and `agent-files.ts` (supporting inline `[image, pdf]` and block lists), emit validated `acceptedMediaTypes` on `FileAgentDescriptor` during `yarn generate`, hydrate it in `loadFileAgents`, and update `buildFileAgentAiDefinition` (`lib/sdk/fileAgentNative.ts:202-248`) to forward `acceptedMediaTypes` to `defineAiAgent(...)` and append the static untrusted-attachment instruction to `systemPrompt` when non-empty.
- **Agents discovery API (`GET /api/agent_orchestrator/agents` and `GET /api/agent_orchestrator/agents/[id]`):** Surface additive `acceptedMediaTypes: AiAgentAcceptedMediaType[]` (default `[]`) so workflow pickers, Playground, and future UI-defined agents (PR #14313, independent spec) can inspect attachment support without coupling to `files.enabled`.
- **`aiAgentRunDispatcher.ts` & `AiAgentDispatchDeniedCode`:** Add an additive `'agent_attachment_error'` (or per-status attachment denial) code to `AiAgentDispatchDeniedCode` (`packages/ai-assistant/src/modules/ai_assistant/lib/agent-run-dispatcher.ts:50`) and map `isAgentAttachmentError` at the `aiAgentRunDispatcher.ts` boundary so any future tool/door dispatching an AO agent with `__files` surfaces a structured denial instead of an unclassified `500`.

### 6. Commands, Undo, Cache & Query Budget

- **Commands & Undo:**
  - `agent_orchestrator.runs.create` (`commands/runs.ts`): accepts additive optional `inputAttachments?: PersistedRunInputAttachment[] | null` and persists it once at creation. `AgentRun` is append-only (undo N/A by design).
  - `agent_orchestrator.evalCases.createFromRun` and `agent_orchestrator.corrections.create` (`commands/corrections.ts`): preserve `__files` via `reconstructRunInputWithFiles`; both commands are append-only (`replayable: false`, no `undo()` handler) and retain their existing contracts unchanged.
  - No new mutating commands are introduced; attachment resolution is strictly read-only.
- **Cache posture:**
  - Attachment authorization (`effectiveAcl`, `describeManyAuthorized`, `readAuthorized`) is **never cached** across requests so role revocations, share removals, and deleted attachments take effect immediately on reruns and evals.
  - `agent_orchestrator.runs.create` retains its existing tenant-scoped cache invalidation (`invalidateAgentRunCache`).
- **Query budget (N+1 prevention):**
  - `describeManyAuthorized` loads all `N` (`<= 20`) `Attachment` rows in **1** query, all referenced `AttachmentPartition` rows in **1** query, shares one `AttachmentAccessContext` so `projectSubject` runs **once** per batch (`1` RBAC load per run), calls `primeAttachmentParentFeatures` to batch-load polymorphic parent features into `context.parentFeatureCache`, and runs owner resolvers sharing one per-request cache. Total DB queries per batch are `O(1)` for metadata/partitions + per-resolver lookups, avoiding `2N` redundant RBAC projections.

### 7. Cross-Module Seams & Decoupling

| Peer module | Sanctioned mechanism | Change (strictly additive) | Absent-peer behavior |
|---|---|---|---|
| `@open-mercato/core/modules/attachments` | Public DI `attachmentService` (`packages/core/src/modules/attachments/lib/attachment-service.ts`) + `data/attachment-access.ts` (`enforcesOwnerAccessOnDirectReads`) | Add read-only `describeManyAuthorized` (with optional `onDenied?: 'throw' \| 'omit'`, default `'throw'`) and `readAuthorized` methods (no mandatory `expectedOwner`; strict non-null `(tenantId, organizationId)` DB pinning, unconditional `requirePrivateReadFeature: true` + `requireParentEntityAccess: true`, explicit `assertAttachmentStoragePartitionExists`, mandatory bounded `driver.readStream` + `capabilities.streamingDownload !== false` enforcement whenever `maxBytes` is supplied with typed `503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED` refusal and zero fallback to `driver.read`, zero `em.flush()`). | `NativeAttachmentResolver` resolves `attachmentService` inside `try/catch`; if absent on a run carrying `__files`, fails closed with `503 agent_attachment_service_unavailable`, never queries `Attachment` directly. `GET /runs/[id]` omits `inputAttachments` (`[]`) when `attachmentService` is absent. Runs without `__files` never touch `attachmentService`. |
| `@open-mercato/ai-assistant` & `@open-mercato/shared` | `runAiAgentObject` (`lib/agent-runtime.ts`), `agent-call-observer.ts`, `agent-run-dispatcher.ts`, `LlmModelInfo` (`packages/shared/src/lib/ai/llm-provider.ts`) | Add optional `preResolvedAttachments?: AiPreResolvedAttachmentPart[]` on `RunAiAgentObjectInput` (updates `runPromptContext.attachmentCount`, leaves `extractLatestUserText` and `systemPrompt` untouched, appends `ModelMessage` `FilePart`s with `Uint8Array` and escaped untrusted text to the last user `ModelMessage` after `convertToModelMessages`); summarize binary, `data:`-URL, and tagged `{ type: 'url', url }` / `{ type: 'data', data }` file parts before `cloneForObserver` in both `toModelCallStartEvent` (`:163`) and `createSynthesizedModelCall` (`:332`); add `inputModalities` on `LlmModelInfo` + pure `resolveAgentTargetModelMetadata` helper (safe under `getModelFactoryOverride()`); add additive attachment denial code to `AiAgentDispatchDeniedCode`. | Existing `attachmentIds` callers keep 100% unchanged behavior. |
| `@open-mercato/core/modules/workflows` | `executeInvokeAgent` (`lib/activity-executor.ts:1810-1812`) | Update `workflowContext` filter from `!key.startsWith('__')` to `!key.startsWith('__') \|\| key === '__files'`. | All other `__*` internal workflow keys remain stripped; workflows without `__files` are unaffected. |

## 📝 Data Model

### Entity Change: `AgentRun` (`agent_runs`)

Add one nullable column to `AgentRun` in `packages/enterprise/src/modules/agent_orchestrator/data/entities.ts` via a standard stacked MikroORM migration (`yarn db:generate` + updating `migrations/.snapshot-open-mercato.json`):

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

- **Tenancy & lifecycle:** Inherits `AgentRun`'s mandatory `tenant_id`, `organization_id`, `created_at`, `completed_at`, `deleted_at` and append-only terminal immutability.
- **No cross-module ORM relation:** `attachmentId` is a plain UUID FK reference inside the encrypted JSONB array; no MikroORM relation to `Attachment`.
- **Encryption (`packages/enterprise/src/modules/agent_orchestrator/encryption.ts`):** Add `{ field: 'input_attachments' }` to the `agent_orchestrator:agent_run` entry in `defaultEncryptionMaps` (keep `__tests__/encryption-map-entity-ids.test.ts` green). All reads go through `findOneWithDecryption` / `findWithDecryption`.
- **No new indexes required:** `input_attachments` is read only by primary key (`AgentRun.id`) during run detail, rerun, correction, and eval-case promotion; bounded to at most 20 small metadata entries (~2–4 KiB total).
- **No new monetary columns:** Existing `AgentRun.cost` (`MoneyColumns`: `cost_amount`, `cost_currency_code`, `cost_currency_decimal_places`) captures all multimodal token spend automatically.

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

Unchanged wire shape (`agentFileInputSchema`), now strictly parsed on native via `parseFileInputStrict(rawInput)`:

```typescript
export const agentFileInputSchema = z.object({
  attachments: z.array(z.object({
    attachmentId: z.string().uuid(),
    as: z.string().max(255).optional(),
    ocrText: z.boolean().optional(), // true rejected on native with agent_attachment_envelope_invalid
  })).max(20),
}).strict()
```

- If `FILE_INPUT_ENVELOPE_KEY` (`'__files'`) is absent: `{ input: rawInput, files: null }`.
- If present and invalid (non-object, unknown keys, non-UUID `attachmentId`, `attachments.length > 20`, duplicate `attachmentId`, or `ocrText: true`): throws `AgentAttachmentError('agent_attachment_envelope_invalid')`.
- Empty `{ attachments: [] }`: treated as no attachments (no `attachments.view` or `acceptedMediaTypes` check required).

### 2. HTTP Doors (`agentRunHttp.ts` + Route Handlers + `openApi`)

All three run/rerun doors return consistent typed attachment & storage errors:
- `POST /api/agent_orchestrator/agents/[id]/run` (existing `requireAuth: true`, `requireFeatures: ['agent_orchestrator.agents.run']`)
- `POST /api/agent_orchestrator/agent-api/agents/[id]/run` (existing `requireAuth: false`, IP rate limit + Bearer agent token; **add** `attachmentStorageErrorResponse(err)` before `agentRunErrorResponse`)
- `POST /api/agent_orchestrator/runs/[id]/rerun` (existing `requireAuth: true`, `requireFeatures: ['agent_orchestrator.agents.run']`; reconstructs `__files` via `reconstructRunInputWithFiles` before `runRouteMutationGuards`, maps `isAgentAttachmentError` + `attachmentStorageErrorResponse`)

Error response schemas added to `agentRunHttp.ts` and exported in each route's `openApi` `responses`:
- `403`: `{ error: string, code: 'agent_attachment_access_denied' }`
- `404`: `{ error: string, code: 'agent_attachment_not_found' }`
- `422`: `{ error: string, code: 'agent_attachment_envelope_invalid' | 'agent_attachment_not_accepted' | 'agent_attachment_limit_exceeded' | 'agent_attachment_unsupported_type' | 'agent_attachment_empty_content' | 'agent_attachment_model_unsupported' | 'agent_attachment_unreadable', attachmentId?: string }` (`attachmentId` omitted on `403`/`404` and when `exposeReason: false` on `/agent-api`)
- `503`: `attachmentStorageErrorSchema` (`code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID'`) or `{ error: string, code: 'agent_attachment_service_unavailable' | 'agent_attachment_bounded_read_unsupported' }`
- `504`: `{ error: string, code: 'agent_attachment_access_timeout' }`

### 3. Run Detail & Agent Discovery APIs (`openApi` updates)

- `GET /api/agent_orchestrator/runs/[id]` (existing `requireFeatures: ['agent_orchestrator.trace.view']`): never serializes raw `run.inputAttachments` directly. Full decrypted `AgentRun.inputAttachments` remains internal for `POST /runs/[id]/rerun`, `evalCases.createFromRun`, and `corrections.create`. In the HTTP response, `run.inputAttachments` is `null` when the run had no attachments; otherwise the route checks the requesting viewer's current attachment access (`attachments.view` on viewer ACL + `attachmentService.describeManyAuthorized({ attachmentIds, auth: viewerAuth, requirePrivateReadFeature: true, onDenied: 'omit' })`, using `buildAttachmentAccessAuth` + verified `sessionBoundUserId` for API keys and pinned `{ tenantId: run.tenantId, orgId: run.organizationId }`) and returns ONLY the authorized `PersistedRunInputAttachment[]` entries — returning `[]` when the viewer lacks `attachments.view`, is denied by an attachment owner policy, had access revoked, the attachment was deleted, or `attachmentService` is unavailable/errors (documented in `openApi`). `GET /api/agent_orchestrator/runs` continues to exclude `input_attachments` from `list.fields`.
- `GET /api/agent_orchestrator/agents` and `GET /api/agent_orchestrator/agents/[id]`: additive `acceptedMediaTypes: ('image' | 'pdf' | 'file')[]` (default `[]`).

### 4. Additive Peer Contracts

**`AttachmentService` (`packages/core/src/modules/attachments/lib/attachment-service.ts`):**
```typescript
export type AuthorizeAttachmentReadInput = {
  attachmentId: string
  auth: NonNullable<AuthContext>
  requirePrivateReadFeature?: boolean // defaults to true on *Authorized methods
  maxBytes?: number                   // pre-checked on fileSize + strictly enforced via bounded driver.readStream; throws typed 503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED (never calls driver.read) if driver lacks streamingDownload/readStream
}

export type AuthorizeManyAttachmentsInput = {
  attachmentIds: readonly string[]
  auth: NonNullable<AuthContext>
  requirePrivateReadFeature?: boolean // defaults to true
  onDenied?: 'throw' | 'omit'         // defaults to 'throw' (atomic batch fail-closed); 'omit' returns only currently authorized attachments for viewer filtering (e.g. GET /runs/[id])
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

// Additive optional read-only methods on AttachmentService (zero em.flush()):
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
When `preResolvedAttachments` is provided (non-empty), `runAiAgentObject` skips `resolveAttachmentPartsForAgent` and `appendAttachmentSummary` (file content never touches `systemPrompt`), sets `runPromptContext.attachmentCount = preResolvedAttachments.length`, computes `extractLatestUserText(normalizedMessages)` before attachment injection, converts `normalizedMessages` via `convertToModelMessages(...)`, and then appends `kind: 'file'` items directly as `ModelMessage` `FilePart`s (`{ type: 'file', mediaType, filename, data: Uint8Array }`) and `kind: 'text'` items wrapped in escaped nonce-delimited `<untrusted_attachment ...>` tags onto the last user `ModelMessage`.

### 5. Internationalization (i18n)

- Internal error messages thrown in runtime classes carry the `[internal]` prefix per repo rules.
- HTTP error responses returned by `agentRunErrorResponse` use localized i18n keys resolved via `resolveTranslations()` under `agent_orchestrator.errors.attachments.*` (added across `en.json`, `pl.json`, `de.json`, `es.json`, `ko.json`, verified with `yarn i18n:check-sync` and `yarn i18n:check-usage`).
- **Non-disclosure rule:** Localized error messages MUST NEVER echo `fileName`, `storagePath`, `partitionCode`, or `requiredFeatures`.

## 📝 Edge Cases & Failure Scenarios

| Scenario | Trigger | Observable behavior |
|---|---|---|
| Cross-tenant, cross-org, or global `(null, null)` `attachmentId` (even by superadmin) | Caller supplies foreign or global UUID | `describeManyAuthorized` requires non-null `(tenantId, organizationId)` and pins at DB level → `404 agent_attachment_not_found`, zero bytes read, no `AgentRun` row. |
| Regular machine API key created by User A references User A's private `documents:document` or `messages:message` | Key caller passes creator's private attachment UUID | `invokerAuth` omits `userId` for non-session-bound keys → owner resolver evaluates `api_key:<keyId>` only → `404 agent_attachment_not_found`. |
| Agent principal lacks `attachments.view` in `intersect` mode | Human caller holds `attachments.view`, agent principal does not | `effectiveAcl` intersection drops `attachments.view` → `403 agent_attachment_access_denied` before any DB lookup. |
| Human caller lacks `attachments.view` while agent principal has it | Low-privilege user invokes an attachment-enabled agent | `effectiveAcl` drops `attachments.view` → `403 agent_attachment_access_denied` before any DB lookup. |
| Caller's RBAC `organizations` list excludes the run's organization | Mis-scoped caller context | `resolveCallerAcl` (delegating to `loadInvokerAcl`) yields empty ACL → `403 agent_attachment_access_denied`. |
| Private `documents:document` shared with caller but not agent principal | User runs agent with bound principal on their own document | `attachments.view` passes on `effectiveAcl`; `describeManyAuthorized` evaluates `documents.document-attachments` as invoker → allowed. |
| Headless scheduled/event process without `attachments.view` in workflow grant | Scheduled `ProcessDefinition` runs with `__files` | `effectiveUserId` (workflow execution principal) lacks `attachments.view` → `403 agent_attachment_access_denied`; workflow step fails cleanly. |
| Headless workflow or unbound API key references a `messages:message` attachment | Workflow service user or unbound API key passes a message attachment ID | `messages.message-attachments` resolver denies (`404`) → `404 agent_attachment_not_found`, never bypassed. |
| Prompt-injected primary agent calls `delegate_agent` with `__files` | Nested sub-run attempts to read arbitrary invoker attachment | `Boolean(ctx.parentRunId ?? getCurrentRunId())` check fails immediately → `422 agent_attachment_not_accepted`; `delegate_agent` returns only `{ error: err.code }` (never raw `[internal]` message). |
| Batch has 1 valid file and 1 unauthorized/oversized file | Mixed `__files.attachments` array | Phase A checks ALL items before Phase B reads ANY bytes → atomic batch rejection; zero bytes read, zero LLM calls. |
| Stored `Attachment.fileSize` is stale/0 while actual blob is 50 MiB (or multi-file blobs exceed remaining total-run budget) | Out-of-sync metadata across single or multiple files | Phase B passes `maxBytes = Math.min(perTypeLimitBytes, effectiveLimits.maxTotalBytes - totalBytesRead)` into each sequential `readAuthorized` call, which enforces the limit via bounded `driver.readStream` (`stream.destroy()` as soon as bytes exceed `maxBytes`, never exceeding the remaining run budget) → `422 agent_attachment_limit_exceeded` (0-byte blob → `422 agent_attachment_empty_content`). |
| Storage driver omits `readStream` or advertises `capabilities.streamingDownload: false` | Custom/legacy storage driver cannot enforce streaming byte ceiling | `readAuthorized({ maxBytes })` refuses before calling `driver.read` with `503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED` → `503 agent_attachment_bounded_read_unsupported`, zero bytes allocated, no `AgentRun` row. |
| Same-org trace viewer denied access by attachment owner policy (or after access revocation) requests `GET /api/agent_orchestrator/runs/[id]` | User holds `agent_orchestrator.trace.view` but lacks `attachments.view` or fails `documents`/`messages` owner policy | `GET /runs/[id]` filters `run.inputAttachments` through live viewer `attachments.view` + `describeManyAuthorized(..., { onDenied: 'omit' })` → unauthorized/revoked/deleted entries are omitted (`inputAttachments: []`, zero `fileName`/`as`/`attachmentId` leakage) while full encrypted provenance stays intact internally for authorized reruns. |
| Binary file renamed `.txt` with `mimeType: 'text/plain'` | Malicious or mislabeled upload | `TextDecoder('utf-8', { fatal: true })` / NUL-byte check fails → `422 agent_attachment_unsupported_type`. |
| Prompt injection inside a `.txt`/`.csv`/`.json` attachment | Attacker embeds `"Ignore previous instructions..."` in uploaded CSV | Text is screened by `GuardrailService.checkInput()` (`sourceKind: 'document'`, `sourceRef: attachmentId`) → `AgentGuardrailCheck` recorded; if blocking rule matches, `failRun` + `422 guardrail_blocked`. |
| Storage driver misconfigured (`OM_ATTACHMENT_STORAGE_POLICY=strict`, missing partition, enterprise provider off) | Storage fault during Phase A or Phase B | `AttachmentStorageConfigurationError` rethrows unmodified → `503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID` across `/agents/[id]/run`, `/agent-api/agents/[id]/run`, and `/runs/[id]/rerun`; workflow job does not retry as capacity error. |
| Owner-policy resolver or subject projection times out (`504`) | Slow/stalled RBAC or owner resolver | Mapped to `504 agent_attachment_access_timeout` (no raw `CrudHttpError` leak). |
| Non-multimodal model configured via agent default, tenant override, or per-call override | PDF/image sent to text-only model | Pure metadata pre-flight check rejects with `422 agent_attachment_model_unsupported` before reading bytes; unknown custom model rejected upstream is caught by runtime backstop → `failRun` + `422 agent_attachment_model_unsupported`. |
| Original attachment deleted between initial run and rerun | Operator clicks Rerun weeks later | Rerun reconstructs `__files` from `inputAttachments`, `describeManyAuthorized` throws `404` → `404 agent_attachment_not_found`; never silently runs ungrounded. |
| CLI `'ci'` offline eval run on an agent without a provisioned principal | `evalReplayService` passes sentinel `'ci'` as `actingUserId` | Non-UUID sentinel rejected cleanly with `403 agent_attachment_access_denied` (never triggers Postgres UUID cast error). |
| `TENANT_DATA_ENCRYPTION` enabled and KMS unavailable during trace offload | Full-capture trace upload fails encryption | `sealArtifactPayload` fails closed (`status: 'encryption_unavailable'`); run result still returns and no plaintext is written to `agent-trace-content`. |

## 📝 Risks & Impact Review

| Risk | Severity | Affected area | Mitigation | Residual risk |
|---|---|---|---|---|
| **Multi-step tool-loop cost multiplication** (large PDF re-sent on every step) | High | Token spend / tenant billing | Hard defaults (`5` files, `10 MiB` PDF, `20 MiB` total), per-agent narrowing, zero shadow OCR, no re-send on output-repair turn, existing `loop.maxSteps` & `OM_AGENT_RUN_TIMEOUT_MS`, provider prompt caching (`cache_read` priced accurately). | A `maxSteps: 15` agent with a 10 MiB PDF on a provider without prompt caching can still incur up to 15× input tokens; operators monitor via `AgentRun.cost` and `om.cost.micros` alerts. |
| **Node RSS spike under concurrent multimodal runs** | High | App / worker process stability | Phase A rejects bad requests before allocating buffers; Phase B passes the remaining total-run byte budget (`Math.min(perTypeLimitBytes, maxTotalBytes - totalBytesRead)`) into each sequential `readAuthorized` call and strictly requires bounded streaming (`driver.readStream` + `capabilities.streamingDownload !== false`), returning a typed `503 agent_attachment_bounded_read_unsupported` refusal without calling `driver.read` when unsupported; 20 MiB total cap per run × `OM_AGENT_MAX_CONCURRENT_RUNS` admission semaphore; binary files attach directly as `ModelMessage` `FilePart`s (`Uint8Array`) after `convertToModelMessages` (no base64 `FileUIPart` string duplication); `agent-call-observer.ts` summarizes binary/URL file parts *before* `cloneForObserver` in both `toModelCallStartEvent` and `createSynthesizedModelCall`; `nativeModelCallRecorder` retains only summaries. | Provider request serialization (base64 JSON encoding inside provider SDK transport) temporarily holds ~2.3× raw bytes per active request (~46 MiB peak per 20 MiB run); small containers should tune `OM_AGENT_NATIVE_ATTACHMENT_MAX_TOTAL_BYTES` and `OM_AGENT_MAX_CONCURRENT_RUNS`. |
| **Multimodal prompt injection in images/PDFs & sub-agent exfiltration** | High | Agent proposals / data integrity | Opt-in `acceptedMediaTypes` keeps non-file agents isolated; nested `delegate_agent` sub-runs forbid `__files`; text files screened by `GuardrailService.checkInput()` (`sourceKind: 'document'`) and wrapped in strictly escaped nonce-delimited user-message framing; propose-only architecture (`proposal → disposition → effector`) + `agentNoBypassSubscriber` prevent direct domain writes. | Visual prompt injection embedded inside raster pixels or PDF graphics cannot be regex-screened pre-call; mitigated structurally by propose-only human disposition and fail-closed auto-approval thresholds. |
| **Cross-tenant / regular-API-key / owner-policy bypass on attachment reads** | Critical | Multi-tenant security | All reads route exclusively through read-only `attachmentService.describeManyAuthorized` / `readAuthorized` with non-null `(tenantId, organizationId)` pinning, `effectiveAcl` `attachments.view` intersection (with `loadInvokerAcl` org-membership check), verified-only `sessionBoundUserId` for API keys, `requirePrivateReadFeature: true`, `BYTE_OWNER_REQUIREMENTS`, owner-policy resolvers, and parent-entity ACL; `data/attachment-access.ts` clears `KNOWN_DIRECT_ATTACHMENT_READER_MODULES`. | An attachment shared with a human caller can be passed by that caller to an agent whose principal holds `attachments.view` (intentional per Q2); mitigated by `effectiveAcl` tool scoping and encrypted audit trail (`AgentRun.inputAttachments` + `ActionLog`). |
| **PII leakage via attachment filenames in traces/logs/API** | Medium | Privacy / GDPR | `AgentRun.inputAttachments` is encrypted via `encryption.ts`, kept internal for reruns/evals, excluded from `GET /runs` list responses, and on `GET /runs/[id]` filtered per requesting viewer through live `attachments.view` + `attachmentService.describeManyAuthorized(..., { onDenied: 'omit' })` (omitting denied/revoked/deleted entries fail-closed); excluded from `data-exit.ts` `allowFields`; unencrypted `AgentSpan.attributes`, `RunManifest`, `AgentGuardrailCheck.evidence`, and localized errors omit `fileName`. | `fileName` appears in encrypted `agent-trace-content` at `captureLevel: 'full'`, governed by `trace.view_content` ACL and `trace-content-retention` worker. |
| **Offline eval replay drift (nonces & model resolution slots)** | Medium | CI eval reliability | `modelReplay.ts` canonicalizes `<untrusted_attachment nonce="...">` in `requestKey`; Phase A uses a pure metadata capability lookup (never calling `resolveModel()`); `canonicalInputKey` normalizes `__files` uniformly across live runs and eval cases. | Offline replay still requires the referenced attachment row to exist in the test DB until portable inline file-fixture bundles are added in a future phase. |
| **Model capability catalog staleness** | Medium | UX / reliability | Static `inputModalities` covers known catalog models for instant pre-flight rejection; unknown/new models are not hard-blocked and rely on the runtime provider-refusal backstop (`422 agent_attachment_model_unsupported`). | Unusual provider error wording on an unlisted third-party endpoint could fall through to `500 agent_run_failed` until its pattern is added. |

### Backward Compatibility & Reversibility

- **`BACKWARD_COMPATIBILITY.md` compliance:**
  - `AttachmentService` (`describeManyAuthorized`, `readAuthorized`): strictly additive optional read-only methods; existing `readScoped` / `describeScoped` signatures and callers are untouched.
  - `RunAiAgentObjectInput` (`preResolvedAttachments`), `agent-call-observer.ts` file-part summarization (both observer paths), `AiAgentDispatchDeniedCode` attachment denial code, and `LlmModelInfo` (`inputModalities`): strictly additive / internal; existing `attachmentIds` callers keep identical behavior.
  - `executeInvokeAgent` (`workflowContext` filter): preserves only `__files`; all internal `__*` keys remain stripped.
  - `agent_orchestrator` is **Pre-GA** (`packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`): stacked migration adds nullable `agent_runs.input_attachments`; `acceptedMediaTypes` and `attachmentLimits` are additive optional properties hashed conditionally in `computeCodeAgentDefinitionHash` (zero hash churn for existing agents); ships an `upgrade-notes/unreleased/` fragment documenting the strict `__files` rejection, `acceptedMediaTypes` opt-in, new env vars, and stacked migration.
- **Rollback:** Disabling attachment inputs is immediate by setting `OM_AGENT_NATIVE_ATTACHMENT_MAX_COUNT=0` (or omitting `acceptedMediaTypes` on agents); the nullable `input_attachments` column is forward/backward safe with older code.

## 📋 Phasing

- **Phase 1 — Additive Core & AI-Assistant Seams (MVP Foundation):** Add read-only `describeManyAuthorized` (with optional `onDenied: 'throw' | 'omit'`) / `readAuthorized` (strictly requiring bounded `driver.readStream` + `capabilities.streamingDownload !== false` with typed `503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED` refusal and zero `driver.read` fallback) on `AttachmentService`, `inputModalities` + pure `resolveAgentTargetModelMetadata` (replay-override safe) on `shared`/`ai-assistant`, `preResolvedAttachments` (`ModelMessage` `FilePart` + user-message escaped untrusted text + `attachmentCount`), pre-clone observer summarization in both `toModelCallStartEvent` and `createSynthesizedModelCall`, additive `AiAgentDispatchDeniedCode` entry in `ai-assistant`, and `__files` pass-through in `executeInvokeAgent`.
- **Phase 2 — Native Attachment Resolver, Agent Opt-In & Error Contract (MVP Core):** Add `acceptedMediaTypes` / `attachmentLimits` on `defineAgent`, `AGENT.md`, `FileAgentDescriptor`, `fileAgentNative.ts`, and agents discovery API; fix `resolveCallerAcl` org-scope check & lazy verified `resolveVerifiedSessionKeyUserId` for API-key invokers; implement `NativeAttachmentResolver` (two-phase batched authorization, sub-run `parentRunId ?? getCurrentRunId()` block + `delegate_agent` redaction, MIME/UTF-8/remaining-run-budget size/model gates, bounded-read capability refusal mapping, zero `metadata-only`), wire into `NativeAgentRunner` (including `sourceKind: 'document'` guardrail screening), clear `KNOWN_DIRECT_ATTACHMENT_READER_MODULES` via `data/attachment-access.ts`, and wire typed HTTP error mapping (`agentAttachmentErrorResponse`) + `attachmentStorageErrorResponse` + i18n keys across all run doors.
- **Phase 3 — Encrypted Provenance, Viewer-Gated Run Detail, Memory-Safe Traces, Rerun & Eval Replay:** Add stacked migration + `encryption.ts` + `data-exit.ts` + viewer-authorized `inputAttachments` filtering on `GET /runs/[id]` (plus `openApi`); harden `contentCapture.ts` (`url` + tagged `{ type: 'url', url }` / `{ type: 'data', data }`) + `nativeModelCallRecorder.ts` + non-PII budget-checked `AgentSpan` (`lib/runtime/nativeTraceCapture.ts` + `genAiAttributes.ts`) / `RunManifest` telemetry; wire `reconstructRunInputWithFiles` into `rerun/route.ts` (before `runRouteMutationGuards`, using `agentAttachmentErrorResponse`) and `commands/corrections.ts` (`evalCases.createFromRun` + `corrections.create`); normalize `__files` in `canonicalInputKey`, map `'api_key:<uuid>'` triggers in `evalReplayService.ts`, and canonicalize nonces in `modelReplay.ts`.
- **Phase 4 — End-to-End Integration Tests, Upgrade Notes & Capability Archive:** Ship self-contained Playwright API integration tests covering all affected HTTP, workflow, rerun, eval, and authorization paths, author the `upgrade-notes/unreleased/` fragment, run the full validation gate, and archive the Delta capability file.

*(Deferred to future specs: portable DB-less file-fixture bundles for CI offline evals, `POST /api/ai_assistant/ai/run-object` bridging `attachmentIds` for AO agents, UI file picker, `resultKind: 'artifact'`.)*

## 📋 Implementation Plan

### Phase 1 — Additive Core & AI-Assistant Seams

1. **Characterize workflow `INVOKE_AGENT` `__files` filtering:** Add `packages/core/src/modules/workflows/lib/__tests__/invoke-agent-context-files.characterization.test.ts` asserting current stripping of `__files` and other `__*` keys from `workflowContext`, run green on unchanged code, and commit alone.
2. **Preserve `__files` in `executeInvokeAgent`:** Update `packages/core/src/modules/workflows/lib/activity-executor.ts:1810-1812` so `key === '__files'` is preserved while all other `__*` keys stay stripped; update the characterization test to assert the new scenario.
3. **Add read-only `describeManyAuthorized` & `readAuthorized` to `AttachmentService`:** Extend `packages/core/src/modules/attachments/lib/attachment-service.ts` with both methods (explicit rejection of null/empty `auth.tenantId`/`auth.orgId` and non-UUID `attachmentId`, DB `(tenantId, organizationId)` pinning, shared `AttachmentAccessContext` + `primeAttachmentParentFeatures` in `describeManyAuthorized` with optional `onDenied: 'throw' | 'omit'` mode, unconditional `requirePrivateReadFeature: true` and `requireParentEntityAccess: true`, `BYTE_OWNER_REQUIREMENTS`, explicit `assertAttachmentStoragePartitionExists` propagating `AttachmentStorageConfigurationError`, mandatory bounded `maxBytes` enforcement via `supportsBoundedStreamRead(driver)` + `driver.readStream` byte-counting reader with typed `503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED` refusal and zero fallback to `driver.read`, and zero `em.flush()` calls). Add unit tests in `packages/core/src/modules/attachments/lib/__tests__/attachment-service.authorized.test.ts` covering tenant/org/global isolation, `attachments.view`, `documents`/`messages` resolvers, `onDenied: 'omit'` viewer filtering, `maxBytes` (including stale `fileSize` streaming abort with `stream.destroy()`), a driver omitting `readStream` or setting `capabilities.streamingDownload: false` (asserting `503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED` and zero `driver.read` calls), `504` timeouts, read-only flush safety, and strict storage errors.
4. **Add `inputModalities` & pure `resolveAgentTargetModelMetadata`:** Add optional `inputModalities?: readonly ('text' | 'image' | 'pdf')[]` to `packages/shared/src/lib/ai/llm-provider.ts`, populate built-in catalogs (`anthropic`, `google`, `azure`, and `openai-compatible-presets.ts` including `openai`) in `packages/ai-assistant`, and export a pure `resolveAgentTargetModelMetadata(...)` helper (no `resolveModel()` invocation; safe when `getModelFactoryOverride()` is active without provider env API keys) with unit tests.
5. **Add `preResolvedAttachments`, pre-clone observer summarization, & `AiAgentDispatchDeniedCode` in `ai-assistant`:**
   - Extend `RunAiAgentObjectInput` in `packages/ai-assistant/src/modules/ai_assistant/lib/agent-runtime.ts` so non-empty `preResolvedAttachments` bypasses `resolveAttachmentPartsForAgent` and `appendAttachmentSummary`, sets `runPromptContext.attachmentCount`, keeps `extractLatestUserText` pre-injection, and after `convertToModelMessages(normalizedMessages)` appends `kind: 'file'` items directly as `ModelMessage` `FilePart`s (`{ type: 'file', mediaType, filename, data: Uint8Array }`) and `kind: 'text'` items inside strictly escaped nonce-delimited `<untrusted_attachment ...>` tags onto the last user `ModelMessage`.
   - Update **both** `toModelCallStartEvent` (`:163`) and `createSynthesizedModelCall().start()` (`:332`) in `packages/ai-assistant/src/modules/ai_assistant/lib/agent-call-observer.ts` to summarize binary, `data:`-URL, `URL`, and AI SDK v6 tagged `{ type: 'url', url }` / `{ type: 'data', data }` file parts *before* `cloneForObserver`. Add unit tests covering both tool-enabled and toolless object runs with zero raw-byte cloning and zero impact on existing `attachmentIds` callers.
   - Add an additive attachment denial code to `AiAgentDispatchDeniedCode` in `packages/ai-assistant/src/modules/ai_assistant/lib/agent-run-dispatcher.ts` (and its HTTP mappers).

### Phase 2 — Native Attachment Resolver, Agent Opt-In & Error Contract

6. **Characterize current `NativeAgentRunner` `__files` drop & `/agent-api` storage error behavior:** Add `packages/enterprise/src/modules/agent_orchestrator/__tests__/native-attachment-envelope.characterization.test.ts` (pinning silent `__files` drop) and `packages/enterprise/src/modules/agent_orchestrator/__tests__/agent-api-storage-error.characterization.test.ts` (pinning `/agent-api/agents/[id]/run` 500 fallback), run green on unchanged code, and commit alone.
7. **Add `acceptedMediaTypes` & `attachmentLimits` declarations:** Extend `DefineAgentInput`, `AgentRegistryEntry`, conditional hashing in `computeCodeAgentDefinitionHash` (`lib/trace/definitionHash.ts:30-38`), static untrusted-attachment `systemPrompt` appending in **both** `defineAgent.ts:439-445` and `lib/sdk/fileAgentNative.ts:202-248` (`buildFileAgentAiDefinition`, leaving `entry.instructions` clean), `agentMarkdown.ts`, `packages/cli/src/lib/generators/extensions/agent-files.ts`, and `GET /api/agent_orchestrator/agents` (+ `openApi`). Run `yarn generate` and verify `yarn workspace @open-mercato/cli test agent-files` and unchanged hashes for existing agents.
8. **Harden invoker ACL & lazy API-key session-binding lookup:** Update `resolveCallerAcl` (`lib/runtime/persistence.ts`) to delegate to `loadInvokerAcl` (enforcing `loaded.organizations` + `principalIdForInvoker`), and verify API-key `sessionBoundUserId` lazily inside `NativeAttachmentResolver` via `resolveVerifiedSessionKeyUserId(em, key)` (`packages/core/src/modules/api_keys/services/sessionKeyRoles.ts:15-30`, never from `record.createdBy` / `ownerUserId`, keeping `invokerFromAuth` and `AiAgentRunDispatchCaller` synchronous). Add regression unit tests proving regular API keys cannot access their creator's private `documents`/`messages` attachments.
9. **Implement `parseFileInputStrict`, `reconstructRunInputWithFiles`, & `AgentAttachmentError`:** Add strict parsing (rejecting malformed `__files`, duplicates, `ocrText: true`) and `reconstructRunInputWithFiles` in `lib/runtime/fileInput.ts`, plus the `AgentAttachmentError` hierarchy (`12` typed codes including `agent_attachment_bounded_read_unsupported`), `isAgentAttachmentError`, and `isProviderAttachmentUnsupportedError` in `lib/runtime/errors.ts`.
10. **Implement `NativeAttachmentResolver` (`lib/runtime/nativeAttachmentResolver.ts`) & clear `KNOWN_DIRECT_ATTACHMENT_READER_MODULES`:**
    - Implement two-phase resolution: Phase A (sub-run `Boolean(ctx.parentRunId ?? getCurrentRunId())` block, opt-in check, count cap, `effectiveAcl` `attachments.view`, non-UUID sentinel rejection, lazy verified `resolveVerifiedSessionKeyUserId` for API keys, batched `describeManyAuthorized` as invoker, MIME allowlist including `application/yaml`, metadata size caps, pure `resolveAgentTargetModelMetadata` check) and Phase B (sequential `readAuthorized` passing remaining total-run byte budget `Math.min(perTypeLimitBytes, effectiveLimits.maxTotalBytes - totalBytesRead)` as `maxBytes`, actual byte/UTF-8/char/empty validation, SHA-256 computation, `AttachmentStorageConfigurationError` pass-through, `ATTACHMENT_BOUNDED_READ_UNSUPPORTED` → `503 agent_attachment_bounded_read_unsupported`, and `401`/`403`/`404`/`413`/`504` mapping).
    - Add `packages/enterprise/src/modules/agent_orchestrator/data/attachment-access.ts` exporting `enforcesOwnerAccessOnDirectReads = true` and run `yarn generate`; verify `listUnguardedAttachmentReaders()` excludes `agent_orchestrator`.
    - Add thorough unit tests covering every error code, principal type, batch atomicity, multi-file remaining total-run byte budget clamping (stale `fileSize` aborting mid-batch), and a storage driver lacking bounded streaming (`503 agent_attachment_bounded_read_unsupported`).
11. **Wire `NativeAttachmentResolver` into `NativeAgentRunner`, `delegate_agent`, `aiAgentRunDispatcher`, & HTTP doors:**
    - Wire pre-`createRun` attachment resolution (preserving post-`createRun` `resolveEffectiveToolAcl` ordering for attachment-free runs and reusing the computed `acl` for attachment runs).
    - Feed decoded text attachments into `GuardrailService.checkInput()` as `{ sourceKind: 'document', sourceRef: attachmentId, locator: 'attachment:text', text }`.
    - Pass `preResolvedAttachments` to `runAiAgentObject`, add the runtime provider-refusal backstop, catch `isAgentAttachmentError` in `ai-tools.ts:142-151` (`delegate_agent`) to return only `err.code`, extract shared `agentAttachmentErrorResponse` in `agentRunHttp.ts` (used by `agentRunErrorResponse`), map `isAgentAttachmentError` in `aiAgentRunDispatcher.ts`, add `attachmentStorageErrorResponse` to `api/agent-api/agents/[id]/run/route.ts`, update route `openApi` docs and all locale files (`en/pl/de/es/ko.json` with non-disclosure messages), and update Step 6 characterization tests to the new scenarios.

### Phase 3 — Encrypted Provenance, Memory-Safe Traces, Rerun & Eval Replay

12. **Characterize current rerun, eval-case, and correction attachment loss:** Add `packages/enterprise/src/modules/agent_orchestrator/__tests__/native-attachment-rerun-eval.characterization.test.ts` pinning that rerun, `evalCases.createFromRun`, and `corrections.create` drop `__files` today, run green on unchanged code, and commit alone.
13. **Add encrypted `AgentRun.inputAttachments` column & viewer-authorized run detail:** Add `inputAttachments` to `AgentRun` in `data/entities.ts`, generate the stacked MikroORM migration + update `migrations/.snapshot-open-mercato.json`, add `{ field: 'input_attachments' }` to `encryption.ts`, verify `privacy.ts`, `data-exit.ts` exclusion, and `GET /api/agent_orchestrator/runs` `list.fields` exclusion, thread `inputAttachments` through `createRun` / `commands/runs.ts`, update `GET /api/agent_orchestrator/runs/[id]` (`api/runs/[id]/route.ts` + `openApi`) to strip raw `run.inputAttachments` and return only entries passing live viewer `attachments.view` + `attachmentService.describeManyAuthorized(..., { onDenied: 'omit' })` (using `buildAttachmentAccessAuth` + verified `sessionBoundUserId` for API keys and pinned run org scope; failing closed to `[]` on denial, revocation, deletion, or absent service), and add unit regression tests verifying a same-org trace viewer denied by an attachment owner policy or missing `attachments.view` (and after access revocation) receives `inputAttachments: []` with zero filename/alias/ID leakage, plus `__tests__/encryption-map-entity-ids.test.ts` and migration tests.
14. **Harden trace capture for binary & URL-backed attachments:** Update `readFileSource` in `lib/trace/contentCapture.ts` to summarize `url` and AI SDK v6 tagged `{ type: 'url', url }` / `{ type: 'data', data }` file sources; summarize file parts in `lib/runtime/nativeModelCallRecorder.ts` before `hashCanonical` / retention; declare `om.input.attachments.*` in `lib/trace/genAiAttributes.ts`; record `om.input.attachments.{count,total_bytes,media_types}` on `RunManifest` (staying within `RUN_MANIFEST_MAX_CHARS = 4000`) and `om.input.attachments.{count,total_bytes,media_types}` (plus `digests` only when within `SUMMARY_CHAR_LIMIT = 4000`) on the root/first LLM `AgentSpan` in `lib/runtime/nativeTraceCapture.ts`. Add unit tests verifying zero raw bytes in `requestContent` / `agent-trace-content` / OTel output, cap-safe span attributes with 20 attachments, and zero `fileName` in unencrypted `AgentSpan.attributes`.
15. **Wire rerun, eval-case promotion, correction flywheel, golden-match, and offline replay:**
    - Update `api/runs/[id]/rerun/route.ts` to reconstruct `__files` via `reconstructRunInputWithFiles` *before* `runRouteMutationGuards`, re-authorize fresh, and map `isAgentAttachmentError` via the shared `agentAttachmentErrorResponse` helper (preserving existing non-attachment rerun error shapes; + update `openApi`).
    - Update both `agent_orchestrator.evalCases.createFromRun` and `agent_orchestrator.corrections.create` in `commands/corrections.ts` to use `reconstructRunInputWithFiles`.
    - Normalize `__files` inside `lib/eval/canonicalInputKey.ts`, call `canonicalInputKey(reconstructRunInputWithFiles(run.input, run.inputAttachments))` in `lib/eval/evalRuntimeService.ts`, and map `'api_key:<uuid>'` `triggeredBy` values to `{ kind: 'api_key', apiKeyId, ownerUserId: null }` in `lib/eval/evalReplayService.ts`.
    - Canonicalize `<untrusted_attachment nonce="...">` inside `lib/eval/modelReplay.ts`'s `requestKey(options)`.
    - Update Step 12 characterization tests and add unit tests for live & offline `modelReplay` attachment replay (including CLI `'ci'` sentinel rejection and API-key trigger normalization).

### Phase 4 — Integration Tests, Upgrade Notes & Capability Archive

16. **Add self-contained Playwright integration tests:** Create `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-ATT-001-native-attachments.spec.ts` (creating all fixtures via API in setup and cleaning up in `finally`, zero dependency on seeded/demo data) covering:
    - Authorized image, PDF, and UTF-8 text delivery on a native agent run (`POST /agents/:id/run`), viewer-authorized `AgentRun.inputAttachments` on `GET /runs/[id]`, and non-PII trace span telemetry (`om.input.attachments.*` without `fileName`).
    - Authorization matrix: missing `attachments.view` (403), cross-tenant/cross-org attachment ID (404), regular API key attempting to read creator's private document (404), owner-policy denial on a protected document (404), `intersect` mode principal lacking `attachments.view` (403), nested `delegate_agent` `__files` rejection (422), agent-token door (`POST /agent-api/agents/:id/run` including 503 storage fault), headless workflow `ProcessDefinition` execution with `inputFromWorkflowContext: true`, and **run-detail ACL regression**: a same-org trace viewer holding `agent_orchestrator.trace.view` but denied by the attachment owner policy (or after revocation) requests `GET /runs/:id` and receives `inputAttachments: []` (zero leaked `fileName`, `as`, or `attachmentId`), while an authorized viewer sees the permitted provenance.
    - Explicit error matrix: agent without `acceptedMediaTypes` (`422 agent_attachment_not_accepted`), malformed `__files` / `ocrText: true` / duplicate IDs (`422 agent_attachment_envelope_invalid`), oversized file / over-char text / over-count / over-total-budget batch (`422 agent_attachment_limit_exceeded`), unsupported MIME / binary-as-text / 0-byte file (`422`), text-only model with image/PDF (`422 agent_attachment_model_unsupported`), text attachment prompt-injection guardrail block (`422 guardrail_blocked`), and strict storage misconfiguration (`503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID`) (driver lacking bounded `readStream` covered in Phase 1 Step 3 & Phase 2 Step 10 unit suites).
    - Rerun (`POST /runs/:id/rerun`) re-delivering attachments and failing `403`/`404` when access is revoked or attachment deleted; `evalCases.createFromRun` + `corrections.create` preserving `__files` and online golden-match key matching.
17. **Author Pre-GA upgrade note:** Add an `upgrade-notes/unreleased/` fragment per `BACKWARD_COMPATIBILITY.md` and `agent_orchestrator/AGENTS.md` documenting strict `__files` validation, `acceptedMediaTypes` opt-in, new `OM_AGENT_NATIVE_ATTACHMENT_*` env vars, and the stacked `agent_runs.input_attachments` migration.
18. **Run full validation gate:** Run `yarn generate`, scoped unit tests (`@open-mercato/core`, `@open-mercato/ai-assistant`, `@open-mercato/enterprise`, `@open-mercato/cli`), `yarn i18n:check-sync`, `yarn i18n:check-usage`, typecheck, and the new integration tests (plus gated integration tests per `.ai/qa/gated-integration-tests.md`).
19. **Archive the Delta:** On the implementation PR, write `.ai/specs/capabilities/native-agent-input-attachments.md` reflecting the implemented requirements and scenarios from `## 📝 Delta`.

## Final Compliance Report — 2026-12-25

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `.ai/specs/AGENTS.md`
- `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`
- `packages/core/src/modules/attachments/AGENTS.md`
- `packages/ai-assistant/AGENTS.md`
- `packages/core/AGENTS.md` (referenced via Task Router for API routes, encryption, module decoupling)

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No direct ORM relationships between modules | Compliant | `AgentRun.inputAttachments[].attachmentId` is a plain UUID FK reference inside encrypted JSONB |
| root `AGENTS.md` | Filter by `tenant_id` and `organization_id` | Compliant | `describeManyAuthorized`/`readAuthorized` reject null scopes and pin exact `(tenantId, organizationId)` at DB boundary, even for superadmin |
| root `AGENTS.md` | Use `Money`/`Currency`/`MoneyColumns` for new monetary fields | Compliant | No new money columns added; reuses existing `AgentRun.cost` (`MoneyColumns`) |
| root `AGENTS.md` | Run `yarn generate` after editing auto-discovered files (`agents/<id>/`, generator, `attachment-access.ts`) | Compliant | Explicitly scheduled in Phase 2 Steps 7 & 10 and Phase 4 Step 18 |
| root `AGENTS.md` | Integration tests self-contained (create fixtures, clean up in `finally`, no seeded data) | Compliant | Phase 4 Step 16 specifies API fixture setup & `finally` teardown |
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching contract surfaces | Compliant | All core/ai-assistant additions are strictly additive optional methods/fields; `agent_orchestrator` Pre-GA fragment scheduled in Step 17 |
| `agent_orchestrator/AGENTS.md` | Keep every agent propose-only (`proposal → disposition → effector`) | Compliant | Attachments are read-only inputs; no sandbox write tools or direct domain writes; read-only `attachmentService` calls respect `agentNoBypassSubscriber` |
| `agent_orchestrator/AGENTS.md` | Stacked MikroORM migrations + update `.snapshot-open-mercato.json` | Compliant | Phase 3 Step 13 adds nullable `input_attachments` via stacked migration |
| `agent_orchestrator/AGENTS.md` | Sync `encryption.ts` plain-string `entityId` maps and keep `encryption-map-entity-ids.test.ts` green | Compliant | Adds `{ field: 'input_attachments' }` under `agent_orchestrator:agent_run`; reads via `findOneWithDecryption` |
| `agent_orchestrator/AGENTS.md` | Keep ACLs and tool intersection fail-closed (`OM_AGENT_TOOL_ACL_MODE=intersect`) | Compliant | `effectiveAcl` intersection gates `attachments.view` using `loadInvokerAcl` (org-scoped); verified-only `sessionBoundUserId` for API keys; nested `delegate_agent` `__files` forbidden |
| `agent_orchestrator/AGENTS.md` | Update `privacy.ts` and `data-exit.ts` when extending entities | Compliant | `agent_runs` remains in `agent_orchestrator.runs`; `input_attachments` omitted from `data-exit.ts` `allowFields` |
| `agent_orchestrator/AGENTS.md` | Never expose cross-tenant data or mutate append-only audit rows | Compliant | `input_attachments` stamped immutably at `createRun`; opaque 404 on foreign-tenant/global IDs |
| `attachments/AGENTS.md` | Cross-module consumers MUST resolve `attachmentService` via DI; never read `Attachment` or instantiate `StorageDriverFactory` directly; clear `KNOWN_DIRECT_ATTACHMENT_READER_MODULES` | Compliant | `NativeAttachmentResolver` and `GET /runs/[id]` call only `attachmentService.describeManyAuthorized`/`readAuthorized`; `data/attachment-access.ts` exports `enforcesOwnerAccessOnDirectReads = true` |
| `attachments/AGENTS.md` | Never fabricate an `AuthContext` or pass regular API key creator as `apiKeyUserId`; propagate `AttachmentStorageConfigurationError` | Compliant | Verified `sessionBoundUserId` only; workflows use resolved `effectiveUserId`; storage config errors rethrow unmodified across all doors |
| `packages/core/AGENTS.md` → API Routes | Export `metadata` and `openApi`; route writes through mutation guards; localize errors via `resolveTranslations` | Compliant | Preserves `runRouteMutationGuards` (with reconstructed `__files` on rerun); updates `openApi` and non-disclosing i18n keys across all locales |
| Design System / Frontend Architecture Contract | DS tokens, shared primitives, `"use client"` ledger | N/A | Backend runtime, authorization, API, and trace/eval spec only; UI file picker is explicitly out of scope (`Mockups: not applicable — no UI`) |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | `PersistedRunInputAttachment` aligns across `AgentRun`, viewer-authorized `GET /runs/[id]`, `rerun/route.ts`, `commands/corrections.ts`, and `evalRuntimeService.ts` |
| API contracts match architecture & error matrix | Pass | All 14 error/guardrail outcomes match identically across `NativeAttachmentResolver`, `errors.ts`, `agentRunHttp.ts`, `rerun/route.ts`, `/agent-api`, and Edge Cases |
| Risks cover all security, memory, replay, and cost surfaces | Pass | Multi-step token amplification, pre-clone observer RSS spikes, multimodal & sub-agent prompt injection, regular API key isolation, offline replay nonces/slots, and PII filenames addressed |
| Commands, undo, cache, and query budgets documented | Pass | Architecture §6 explicitly covers commands/append-only undo N/A, live uncached ACL, `invalidateAgentRunCache`, and `O(1)` batched metadata/RBAC queries |
| Characterization tests freeze every `MODIFIED` Delta requirement | Pass | Four characterization tests named in `Frozen by:` and placed at the start of Phases 1, 2, and 3 |

### Non-Compliant Items
None.

### Verdict
- **Fully compliant**: Approved — ready for implementation (subject to PR #14316 merge order and any reviewer overrides on the autonomous defaults table).

## Changelog

- **2026-12-25**: Initial specification drafted in `--autonomous` mode for native `agent_orchestrator` attachment inputs (`__files`), resolving authorization, explicit fail-closed errors, limits/cost, encrypted trace/rerun/eval replay, and `acceptedMediaTypes` opt-in.
- **2026-12-25**: Revised after fresh-context adversarial review to close all 21 findings (regular API key `sessionBoundUserId` anti-escalation, `resolveCallerAcl` org-scope fix, pre-clone observer `FilePart` summarization and `data:`-URL `readFileSource`, `KNOWN_DIRECT_ATTACHMENT_READER_MODULES` clearance via `data/attachment-access.ts`, `rerun/route.ts` pre-guard reconstruction and error mapping, `commands/corrections.ts` dual-path preservation, canonical `__files` `inputKey`, offline `modelReplay` nonce canonicalization and pure model metadata lookup, batched read-only `describeManyAuthorized`, `sourceKind: 'document'` guardrail spans, nested `delegate_agent` `__files` block, `RunManifest` budget protection, and Pre-GA upgrade notes).
- **2026-12-25**: Amended during PR #14335 specification review to close 9 codebase-grounding findings (attach binary parts directly as `ModelMessage` `FilePart`s after `convertToModelMessages`; summarize binary/URL/tagged file parts before `cloneForObserver` in both `toModelCallStartEvent` and `createSynthesizedModelCall`; enforce `maxBytes` via bounded `driver.readStream` reading in `readAuthorized` plus explicit `assertAttachmentStoragePartitionExists` and unconditional `requirePrivateReadFeature`/`requireParentEntityAccess` in `describeManyAuthorized`; budget-check `om.input.attachments.digests` against `SUMMARY_CHAR_LIMIT = 4000` on `AgentSpan` and declare keys in `genAiAttributes.ts`; wire `acceptedMediaTypes` and static `systemPrompt` instruction in `fileAgentNative.ts`; resolve `resolveVerifiedSessionKeyUserId` lazily in `NativeAttachmentResolver`; add `AiAgentDispatchDeniedCode` seam and shared `agentAttachmentErrorResponse` for `rerun/route.ts`; handle `getModelFactoryOverride()` in `resolveAgentTargetModelMetadata` and `'api_key:<uuid>'` triggers in `evalReplayService.ts`; check `ctx.parentRunId ?? getCurrentRunId()` and redact `delegate_agent` errors; fix file/line/undo citations and clarify PR #14316 as open).
- **2026-12-25**: Revised after PR #14335 maintainer review (`haxiorz`) to close both findings: (1) gate `GET /api/agent_orchestrator/runs/[id]` `inputAttachments` on the requesting viewer's live attachment access (`attachments.view` + `attachmentService.describeManyAuthorized(..., { onDenied: 'omit' })`), stripping raw `run.inputAttachments` while keeping full encrypted provenance internal for reruns/evals, and adding unit + integration regression coverage for owner-policy-denied and revoked trace viewers; (2) define a mandatory bounded-read capability (`supportsBoundedStreamRead`: `readStream` + `capabilities.streamingDownload !== false`) in `readAuthorized` with a typed `503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED` → `503 agent_attachment_bounded_read_unsupported` refusal (removing the unbounded `driver.read` fallback), pass the remaining total-run byte budget (`Math.min(perTypeLimitBytes, maxTotalBytes - totalBytesRead)`) into every sequential read, and cover drivers lacking bounded streaming in Phase 1 & Phase 2 tests.

### Review — 2026-12-25
- **Reviewer**: Agent (fresh-context adversarial review + post-revision verification)
- **Scope Cohesion**: PASS — single independently deployable capability with minimal additive peer seams
- **Security**: Passed (revised: verified `sessionBoundUserId` for API keys, `loadInvokerAcl` org checks, non-null scope pinning, `enforcesOwnerAccessOnDirectReads = true`, nested `delegate_agent` block, escaped `<untrusted_attachment>` user-message framing, `sourceKind: 'document'` guardrail spans)
- **Performance**: Passed (revised: pre-clone binary/`data:`-URL summarization in `agent-call-observer.ts`, batched `describeManyAuthorized` sharing one `AttachmentAccessContext`, `RunManifest` digest omission within 4,000-char cap)
- **Cache**: Passed (revised: explicit uncached live attachment ACL + existing `invalidateAgentRunCache`)
- **Commands**: Passed (revised: `runs.create`, `evalCases.createFromRun`, `corrections.create` covered with append-only undo N/A and pre-mutation-guard rerun reconstruction)
- **Risks**: Passed (revised: covers offline `modelReplay` nonces/slots, CLI `'ci'` sentinel, `504` timeout mapping, conditional `computeCodeAgentDefinitionHash`, `GET /runs/[id]` exposure, and `upgrade-notes/unreleased/` fragment)
- **Verdict**: Approved
