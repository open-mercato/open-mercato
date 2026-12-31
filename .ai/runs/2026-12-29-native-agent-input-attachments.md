# Execution Plan: Native Agent Input Attachments (`__files`)

Source doc: .ai/specs/enterprise/agent-orchestrator/2026-12-25-native-agent-input-attachments.md
Spec PR: #14335
Engine: om-auto-create-pr (steps: 19, --loop: no)

## Goal

Implement opt-in, fail-closed native input attachments (`__files`) for `agent_orchestrator` agents across staff runs, API keys, `/agent-api`, reruns, workflows (`INVOKE_AGENT`), `ProcessDefinition` executions, and eval replays — with read-only `attachmentService` authorization and bounded streaming, encrypted `agent_runs.input_attachments` provenance, viewer-gated run detail, memory-safe observer/trace capture, Playwright `TC-AGENT-ATT-001`, docs, upgrade/compatibility records, and capability archiving.

## Scope

- `@open-mercato/core`: `workflows` (`executeInvokeAgent` `__files` pass-through) and `attachments` (read-only `describeManyAuthorized`/`readAuthorized` with mandatory `supportsBoundedStreamRead`, `LegacyPublicStorageDriver.readStream`).
- `@open-mercato/shared` & `@open-mercato/ai-assistant`: `LlmModelInfo.inputModalities`, exported `resolveModelSelection` + `resolveAgentTargetModelMetadata`, `preResolvedAttachments`, pre-clone AI SDK v7 observer summarization in both paths, `'agent_attachment_error'` on `AiAgentDispatchDeniedError` + `run-object` HTTP mapper.
- `@open-mercato/cli`: `AGENT.md` `acceptedMediaTypes` parsing/validation and `FileAgentDescriptor` emission.
- `@open-mercato/enterprise` (`agent_orchestrator`): opt-in schema (`acceptedMediaTypes`, `attachmentLimits`), `loadInvokerAcl` `'__all__'` + `resolveCallerAcl`, `NativeAttachmentResolver`, `data/attachment-access.ts` (`enforcesOwnerAccessOnDirectReads = true`), runner/guardrail/dispatcher/HTTP/OpenAPI/i18n wiring, encrypted `agent_runs.input_attachments` + migrations + `lib/privacy.ts` + viewer-gated `GET /runs/[id]`, memory-safe trace/recorder/manifest telemetry, rerun/eval/correction/replay reconstruction, and `TC-AGENT-ATT-001`.
- `apps/mercato` & `packages/create-app/template`: `OM_AGENT_NATIVE_ATTACHMENT_*` `.env.example` vars and `OM_INTEGRATION_TEST` fixture agents.
- Docs, upgrade notes, permanent compatibility record, and `.ai/specs/capabilities/native-agent-input-attachments.md`.

## Risks

- Declaring `enforcesOwnerAccessOnDirectReads = true` empties `listUnguardedAttachmentReaders()`, automatically activating `inbox_ops` Resend inbound attachment ingestion when both modules are enabled (disclosed in upgrade note and permanent compatibility record).
- Stacked DB migration + forward-only `buildEncryptionMapBackfillSql` migration require `yarn db:migrate` on deployment.

## Progress

PR: #14752

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Additive Core & AI-Assistant Seams

- [x] 1.1 Characterize workflow `INVOKE_AGENT` `__files` filtering — 3c36b44692a
- [x] 1.2 Preserve `__files` in `executeInvokeAgent` & strict process `inputSchema` — 553132602b9
- [x] 1.3 Add `describeManyAuthorized` & `readAuthorized` to `AttachmentService` + `LegacyPublicStorageDriver.readStream` — 46588d83f57
- [x] 1.4 Add `inputModalities` & `resolveAgentTargetModelMetadata` — fc29c4fb615
- [x] 1.5 Add `preResolvedAttachments`, pre-clone observer summarization, & `'agent_attachment_error'` in `ai-assistant` — fc29c4fb615

### Phase 2: Native Attachment Resolver, Agent Opt-In & Error Contract

- [x] 2.1 Characterize current `__files` drop in `NativeAgentRunner` & `ExternalAgentRunDispatcher` — fc3b3a33d39
- [x] 2.2 Add `acceptedMediaTypes` & `attachmentLimits` declarations — 3fa7fe1d334
- [x] 2.3 Harden invoker ACL (`'__all__'` + `resolveCallerAcl`) & lazy API-key verification — 3fa7fe1d334
- [x] 2.4 Implement `parseFileInputStrict`, `reconstructRunInputWithFiles`, & `AgentAttachmentError` — 3fa7fe1d334
- [x] 2.5 Implement `NativeAttachmentResolver`, clear `KNOWN_DIRECT_ATTACHMENT_READER_MODULES`, & document env vars — 3fa7fe1d334
- [x] 2.6 Wire resolver into runners, tools, dispatcher & HTTP doors — 3fa7fe1d334

### Phase 3: Encrypted Provenance, Memory-Safe Traces, Rerun & Eval Replay

- [x] 3.1 Characterize rerun/eval/correction attachment loss — 636e2381f46
- [x] 3.2 Add encrypted `AgentRun.inputAttachments`, backfill migration, GDPR export & viewer-gated run detail — 52b21047a0a
- [x] 3.3 Harden trace capture (`contentCapture`, `nativeModelCallRecorder`, `genAiAttributes`, `runManifest`, `nativeTraceCapture`) — 52b21047a0a
- [x] 3.4 Wire rerun, eval-case promotion, correction flywheel, golden-match & offline replay — 52b21047a0a

### Phase 4: Integration Tests, Docs, Upgrade Notes, Validation & Capability Archive

- [x] 4.1 Add `OM_INTEGRATION_TEST` fixture agents, self-contained Playwright `TC-AGENT-ATT-001` & `.ai/qa/gated-integration-tests.md` entries — dbad4765066, 0b1179babb8
- [x] 4.2 Update `agents.mdx`, upgrade note & permanent compatibility record — dbad4765066
- [x] 4.3 Run full validation gate & merge latest `origin/main` — ee1f0a4d0c
- [x] 4.4 Archive the Delta in `.ai/specs/capabilities/native-agent-input-attachments.md` — dbad4765066
