# Capability: native-agent-input-attachments

Native `agent_orchestrator` agents (code-defined and `AGENT.md` file-defined) can opt into consuming existing platform attachments (`image`, `pdf`, and validated UTF-8 text `'file'`) via the reserved `__files` input envelope across staff runs, API keys, agent tokens, reruns, workflows, `ProcessDefinition` executions, and eval replays — with fail-closed `attachmentService` authorization, mandatory bounded streaming, encrypted provenance, viewer-gated run detail, and memory-safe observability.

## Requirement: Runner handling of `__files` input envelope
The system SHALL strictly parse `__files` on native runs, authorize and validate every attachment before model dispatch, deliver image, PDF, and UTF-8 text contents without silent `metadata-only` degradation, persist encrypted provenance on `AgentRun.inputAttachments`, and reject non-empty or malformed `__files` fail-closed on `ExternalAgentRunDispatcher` (`runtime: 'external'`).

### Scenario: Native agent receives an authorized image, PDF, or text attachment
- WHEN an authorized caller invokes an opt-in native agent with `{ ...businessInput, __files: { attachments: [{ attachmentId }] } }`
- THEN `NativeAgentRunner` loads the file through `attachmentService`, delivers binary `ModelMessage` `FilePart`s (images/PDFs) or guardrail-screened escaped `<untrusted_attachment>` user-message text, persists clean `AgentRun.input` and encrypted `AgentRun.inputAttachments`, and completes with the model observing the content.

### Scenario: Malformed `__files`, `ocrText: true`, or external-runtime `__files` is rejected
- WHEN a caller passes malformed `__files`, duplicate `attachmentId`s, or `ocrText: true` to a native/external agent, OR non-empty `__files` to a `runtime: 'external'` agent
- THEN the run fails before `createRun` and before any model/external call with `422` (`agent_attachment_envelope_invalid` or `agent_attachment_not_accepted`).

Source: .ai/specs/enterprise/agent-orchestrator/2026-12-25-native-agent-input-attachments.md

## Requirement: Workflow `INVOKE_AGENT` context forwarding
The system SHALL preserve `__files` when `executeInvokeAgent` copies `context.workflowContext` (`inputFromWorkflowContext: true` with empty `config.input`), while continuing to strip all other `__*` keys, and `ProcessDefinition` `validateAgainstInputSchema` SHALL strip top-level `__files` before schema validation while still rejecting other unknown fields with `400`.

### Scenario: Single-agent `ProcessDefinition` forwards `__files` into `INVOKE_AGENT`
- WHEN `executeInvokeAgent` runs with `{ dealId, __files: { attachments: [{ attachmentId }] }, __internalKey: 'secret' }` in `workflowContext`
- THEN `bridge.invokeAgentForWorkflow` receives `{ dealId, __files: { attachments: [{ attachmentId }] } }` without `__internalKey`.

Source: .ai/specs/enterprise/agent-orchestrator/2026-12-25-native-agent-input-attachments.md

## Requirement: Rerun, eval-case promotion, and correction flywheel for runs with input attachments
The system SHALL reconstruct `__files` from decrypted `sourceRun.inputAttachments` on `POST /runs/:id/rerun` (prior to `runRouteMutationGuards`), `evalCases.createFromRun`, and `corrections.create`, SHALL re-authorize every reconstructed attachment on rerun against the rerunning caller's live permissions, and SHALL normalize top-level `__files` in `canonicalInputKey` and `<untrusted_attachment nonce="...">` in `modelReplay.requestKey`.

### Scenario: Rerun re-applies attachments and re-authorizes live
- WHEN a caller reruns a run with `inputAttachments`
- THEN rerun reconstructs `__files` before `runRouteMutationGuards`, re-checks `attachments.view`, tenant/org scope, and owner policies live, logs a warning on SHA-256 drift, and fails `403`/`404` if revoked or deleted rather than running ungrounded.

### Scenario: Correction and eval-case creation preserve attachment references
- WHEN an operator runs `evalCases.createFromRun` or `corrections.create` on an attachment-bearing run
- THEN `AgentEvalCase.input` carries canonical `__files` (`{ attachmentId, as? }` only) and `canonicalInputKey` matches live runs with the same business input and attachments while preserving `hashManifest` stability.

Source: .ai/specs/enterprise/agent-orchestrator/2026-12-25-native-agent-input-attachments.md

## Requirement: Agent media-type opt-in declaration and sub-agent isolation
The system SHALL require native agents to declare `acceptedMediaTypes` (`'image' | 'pdf' | 'file'`) to accept non-empty `__files`, reject undeclared classes, and reject `__files` on nested `delegate_agent` sub-runs (`Boolean(ctx.parentRunId ?? getCurrentRunId())`).

### Scenario: Non-opt-in agent or nested `delegate_agent` sub-run rejects `__files`
- WHEN non-empty `__files` targets an agent omitting `acceptedMediaTypes` (or the file's class) OR a nested `delegate_agent` sub-run
- THEN the runtime fails pre-`createRun` with `422 agent_attachment_not_accepted`, and `delegate_agent` returns only the error code (never raw `[internal]` text).

Source: .ai/specs/enterprise/agent-orchestrator/2026-12-25-native-agent-input-attachments.md

## Requirement: Fail-closed attachment authorization across all principals and run-detail viewers
The system SHALL authorize every attachment via `attachmentService` with non-null `(tenantId, organizationId)` DB pinning, `effectiveAcl` `attachments.view` intersection, `requirePrivateReadFeature: true`, `BYTE_OWNER_REQUIREMENTS`, owner-policy resolvers, and parent-entity ACLs before reading bytes, SHALL never elevate regular API keys to `ownerUserId`, SHALL declare `enforcesOwnerAccessOnDirectReads = true` in `agent_orchestrator/data/attachment-access.ts`, and SHALL filter `GET /runs/[id]` `inputAttachments` per requesting viewer.

### Scenario: Unauthorized caller, cross-tenant ID, regular API key probing creator files, or principal missing `attachments.view` is denied
- WHEN invoker or (in `intersect` mode) bound `AgentPrincipal` lacks `attachments.view`, OR attachment is cross-tenant/org/global, OR a regular API key references its creator's private `documents`/`messages` file, OR owner/parent ACL denies
- THEN Phase A fails closed before any byte read or model call (`403 agent_attachment_access_denied` or `404 agent_attachment_not_found`).

### Scenario: Run detail filters `inputAttachments` against the viewer's current access
- WHEN a same-org `agent_orchestrator.trace.view` viewer requests `GET /runs/[id]` without `attachments.view`, denied by an owner policy, after revocation, or after deletion
- THEN `GET /runs/[id]` omits unauthorized/revoked/deleted entries (zero leaked `fileName`/`as`/`attachmentId`/`sha256`), while keeping internal encrypted `AgentRun.inputAttachments` intact for authorized reruns.

Source: .ai/specs/enterprise/agent-orchestrator/2026-12-25-native-agent-input-attachments.md

## Requirement: Explicit typed errors for size, MIME, empty content, storage config, bounded-read capability, and model modality
The system SHALL reject any attachment that cannot be delivered intact or streamed within an enforceable byte ceiling with a typed error (`422`, `503`, or `504`) and SHALL NEVER degrade to `metadata-only`, silently truncate text, or fall back to unbounded `driver.read`.

### Scenario: Oversized, unsupported MIME, empty content, or text-only model fails explicitly
- WHEN an attachment violates count, per-type byte, text-char, or remaining total-run byte caps (even with stale `fileSize`), has an unsupported MIME/invalid UTF-8/empty content, or targets a model lacking `image`/`pdf` capability
- THEN Phase A or bounded Phase B (`stream.destroy()`) fails explicitly with `422` (`agent_attachment_limit_exceeded`, `agent_attachment_unsupported_type`, `agent_attachment_empty_content`, or `agent_attachment_model_unsupported`) and zero model calls (or runtime backstop `422` without repair retry for unlisted models).

### Scenario: Storage config fault, missing bounded-read capability, or access timeout surfaces explicitly
- WHEN `AttachmentStorageConfigurationError` occurs, the driver fails `supportsBoundedStreamRead(driver)`, `attachmentService` is missing/incomplete in DI, or an access resolver times out (`504`)
- THEN the runtime propagates `503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID` unmodified (including on `/agent-api`), refuses non-streaming drivers without calling `driver.read` (`503 agent_attachment_bounded_read_unsupported`), maps missing DI service to `503 agent_attachment_service_unavailable`, and maps timeouts to `504 agent_attachment_access_timeout`.

Source: .ai/specs/enterprise/agent-orchestrator/2026-12-25-native-agent-input-attachments.md

## Requirement: Memory-safe observer/trace summarization and non-PII span telemetry
The system SHALL summarize all AI SDK v7 file/image parts to `{ type: 'file', mediaType, bytes, sha256 }` before `cloneForObserver` in `agent-call-observer.ts` and before `hashCanonical`/retention in `nativeModelCallRecorder.ts`, preserve already-summarized `FilePartSummary` digests under `redactPii: true` in `contentCapture.ts`, and emit only non-PII budget-safe `om.input.attachments.*` telemetry on LLM spans and `RunManifest` (never `fileName` or raw bytes).

### Scenario: Binary attachment passes through observer, recorder, and trace capture
- WHEN a native run executes with binary image or PDF attachments
- THEN no raw binary buffers or signed URLs are cloned or persisted in traces, `sha256` digests survive PII redaction unchanged, and `AgentSpan` / `RunManifest` stay within their 4000-char caps without echoing filenames.

Source: .ai/specs/enterprise/agent-orchestrator/2026-12-25-native-agent-input-attachments.md
