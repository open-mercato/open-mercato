# ElevenLabs Agents integration and external agent runtimes

**Date**: 2026-12-10
**Status**: Draft - ready for pre-implementation review
**Scope**: Enterprise (`@open-mercato/enterprise-elevenlabs` + `agent_orchestrator` changes); records every
conversation in the OSS `phone_calls` hub
**Related**:
- [`../2026-06-09-phone-calls-core-hub-and-tillio-provider.md`](../2026-06-09-phone-calls-core-hub-and-tillio-provider.md) - `phone_calls` hub; its Phase 8 (transcripts, `web` direction, detail page) is Part B.
- [`../2026-12-11-ai-tools-external-runtime-channel.md`](../2026-12-11-ai-tools-external-runtime-channel.md) - Part B: `external` tool opt-in and the `external-runtime` channel.
- [`../2026-12-11-workflows-invoke-agent-deferred-outcome.md`](../2026-12-11-workflows-invoke-agent-deferred-outcome.md) - Part B: `pending` outcome and deferred completion in workflows.
- The two `2026-12-11-*` Part B specs above land with PR #12292. Merge #12292 before this spec, or together with it,
  so these links resolve.
- [`agent-orchestrator/next/gap-analysis/gap-15-dispatch-adapters-a2a.md`](agent-orchestrator/next/gap-analysis/gap-15-dispatch-adapters-a2a.md) - no runtime adapter abstraction today; this spec adds a narrow one.
- [`agent-orchestrator/2026-11-24-trace-ingest-scope.md`](agent-orchestrator/2026-11-24-trace-ingest-scope.md) - trace ingest scope rules re-used for post-call traces.
- [`../2026-10-21-agent-platform-capabilities-roadmap.md`](../2026-10-21-agent-platform-capabilities-roadmap.md) - AO roadmap. Its re-squash / zero-DDL note is superseded: AO now uses stacked migrations
  (`agent_orchestrator/AGENTS.md`), and this spec adds one.
- [`../2026-08-10-bookings-module.md`](../2026-08-10-bookings-module.md) - booking domain the motivating demo needs; out of scope here (D1).

---

## TLDR

**Key points:**
- New enterprise provider package `@open-mercato/enterprise-elevenlabs` (module id `elevenlabs`) that connects
  ElevenLabs Agents - hosted, real-time voice agents - to Open Mercato. It can be switched on and off per tenant
  in the Integration Marketplace; credentials live encrypted in the database.
- `agent_orchestrator` (AO) learns to run an agent on an **external, hosted runtime**: a runner registry, a run
  that waits (`waiting_external`) until the provider reports the end of the conversation, a tool gateway that
  lets the provider execute allow-listed OM tools during the call, and post-call transcripts recorded as traces.
- Admins connect an existing ElevenLabs agent through a picker; OM mirrors its configuration read-only (prompt,
  first message, voice, language, LLM, tools, limits) and manages the OM side itself: which OM tools the agent
  may call, the webhook tools provisioned in ElevenLabs, and the dynamic variables passed into each call.
- The first channel is the browser (WebRTC). Outbound phone (Twilio / SIP trunk) and two-way config editing are
  later phases of this spec.

**Delivery parts** (one spec, separately shippable PRs):
- **Part A - AO external runtime contract** (enterprise, provider-neutral, shippable alone with a fake runner).
- **Part B - OSS prerequisites**, each specified in its own OSS spec (linked above); this document only states
  how Part A and Part C consume them:
  - `AiToolDefinition.external` opt-in and the `external-runtime` channel in `executeTool` (`shared`, `ai-assistant`);
  - the `pending` outcome, the `deferrable` flag and the `workflowDeferredAgentCompletion` service (`workflows`);
  - `phone_calls` Phase 8: transcript versions, `web` direction, detail page and routes.
- **Part C - `@open-mercato/enterprise-elevenlabs`** (enterprise package).

**Motivating use case:** voice booking. A visit is cancelled, a workflow picks a waitlisted customer and starts
the voice agent through `INVOKE_AGENT`; the customer talks to the agent in the browser, the agent checks
availability and books the slot through OM tools, and OM shows the booking, the outcome note and the transcript.

**Concerns:**
- D4 lets an external agent mutate data during a call without a per-action human review. This is a deliberate,
  narrow exception to AO's propose-only model, guarded by allow-lists, scoped tokens and full audit.
- ElevenLabs server tools are synchronous HTTP calls inside a live conversation; tool latency is user-facing.

## Decisions (2026-12-10)

| # | Question | Decision |
|---|---|---|
| D1 | Split | This spec covers only the ElevenLabs package and the AO changes. Booking domain, demo hosting (tenant pool, one-time login, embedded mode, tenant purge) and Guided Tour get separate specs. |
| D2 | Edition | Enterprise package with a hard dependency on `agent_orchestrator`. Every conversation is also recorded in the OSS `phone_calls` hub (call, participants, transcript, outcome). |
| D3 | Agent config in OM | Phase 1: link an existing ElevenLabs agent and show a read-only mirror of its configuration. Later phase: two-way editing (`PATCH`) with drift detection. OM always owns the OM-side config (tool allow-list, provisioned webhook tools, variable mapping). |
| D4 | Mutations during a call | Allowed for allow-listed tools through a conversation-scoped token; every call audited. |
| D5 | Tool exposure | Only tools that opt in through `defineAiTool({ external: { expose: true } })`. |
| D6 | Channels | Phase 1 `browser`. `phone_outbound` (Twilio native or SIP trunk) is a later phase behind the same channel interface. Inbound phone, batch calling and WhatsApp are out of scope. |
| D7 | Package name | `packages/enterprise-elevenlabs`, `@open-mercato/enterprise-elevenlabs` (repo rule for separate enterprise packages; changed from `@open-mercato/elevenlabs-integration` on 2026-12-14), module id `elevenlabs`, integration id `elevenlabs`. |

---

## Overview

ElevenLabs Agents is a hosted platform for conversational voice agents: speech recognition, an LLM, voice
synthesis and turn-taking run on ElevenLabs. The agent reaches business systems through **server (webhook)
tools** - HTTP calls it makes during the conversation - and reports the finished conversation through a
**post-call webhook** with transcript, analysis and metadata.

Open Mercato already has the pieces such an agent needs around it: the Integration Marketplace for credentials,
`agent_orchestrator` for agent runs, traces, evals and the workflow `INVOKE_AGENT` step, the `phone_calls` hub for
call records, and typed AI tools (`defineAiTool`) for business actions. What is missing is the glue that treats a
hosted agent as a first-class AO agent: AO today assumes it executes the agent loop itself.

**Audience:** tenants that want a voice agent to act on their OM data (scheduling, waitlists, order status,
follow-ups); integrators building demos and vertical apps on OM.

> **Market reference.** *Vapi*, *Retell* and *Twilio ConversationRelay* use the same split: the voice runtime is
> hosted, business actions are server tools with per-call auth, and an end-of-call report closes the record.
> Adopted: server tools with conversation-bound secrets, end-of-call webhook as the source of truth, dynamic
> variables per call. Rejected: making OM a real-time media relay (WebSocket audio through OM) - it adds
> latency, cost and operational load OM does not need when the provider already handles media.

## Problem statement

1. **AO cannot run a hosted agent.** `agentRuntime.run()` dispatches only to `native` or `opencode`
   (`agent_orchestrator/lib/runtime/agentRuntime.ts`); the `'external'` runtime label exists but nothing runs it.
2. **Runs are synchronous.** A voice conversation lasts minutes and ends with a webhook. There is no run state
   for "started elsewhere, waiting for the result", and the workflow bridge has no outcome that keeps the step
   parked for it.
3. **No scoped tool access for an external caller.** `/api/tools/execute` is read-only; MCP session keys need the
   model to pass a session token and are not meant for a third-party platform calling plain HTTP.
4. **No UI extension points in AO.** Agent detail tabs are hardcoded, so a provider package cannot add its
   configuration or a test-call panel.
5. **No transcripts in `phone_calls`.** The hub stores calls and participants; transcript versions are designed
   in its spec but not built, and the adapter contract is pull-only.
6. **No provider package.** Credentials, health checks, agent selection, tool provisioning, conversation tokens
   and webhook verification for ElevenLabs do not exist.

### Current state (gap map, 2026-12-10)

| Capability | State | Where / note |
|---|---|---|
| Integration Marketplace: encrypted DB credentials (KMS), per-tenant enable/disable, health check, generic detail UI, widget spot for extra tabs | EXISTS | `core/integrations`; pattern `packages/tillio` |
| Inbound provider webhooks | PARTIAL | `webhooks` inbound is async only; server tools need a synchronous provider-owned route (precedent: `channel-discord` interactions) |
| `phone_calls` hub: call, participants, ingest command, list page | EXISTS | pull-only adapter; no transcript, detail page or push ingest |
| AO `'external'` runtime label, trace ingest keyed by `(runtime, externalRunId)`, `run.progress` / `run.completed` broadcast events | EXISTS | |
| AO runner registry | MISSING | dispatch hardcoded native/opencode; `defineAgent` ignores `runtime` |
| AO asynchronous run | MISSING | synchronous runs; OpenCode polls with a 5 min timeout |
| Scoped tool calls from an external caller | PARTIAL | MCP session keys; `/api/tools/execute` read-only |
| AO UI extension points | MISSING | agent detail tabs hardcoded |
| Workflows: event trigger, `INVOKE_AGENT`, `WAIT_FOR_SIGNAL`, live run view (SSE) | EXISTS | |
| Outbound signed webhooks to external apps | EXISTS | Standard Webhooks, retries |

Gaps of the motivating demo that are **out of scope** (D1): booking domain, waitlist, one-time login, embedded
(iframe) mode, Guided Tour anchors, hard tenant purge, workflow step sub-statuses.

### ElevenLabs API facts (verified against docs, 2026-12-10)

| Need | Endpoint | Notes |
|---|---|---|
| Agent picker | `GET /v1/convai/agents` | cursor pagination, `search`, `tags`; `agent_id`, `name`, `voice_id`, `tags`, `last_call_time_unix_secs`, `archived` |
| Config mirror | `GET /v1/convai/agents/{agent_id}` | `conversation_config.agent` (`first_message`, `language`, `prompt.prompt`, `prompt.llm`, `prompt.tool_ids`, knowledge base), `tts.voice_id`, `conversation.max_duration_seconds`, `platform_settings` (evaluation, data collection, call limits, auth, privacy); `version_id`, `branch_id` |
| Two-way config (Phase 6) | `PATCH /v1/convai/agents/{agent_id}` | branches, drafts, deployments, versions also available |
| Webhook tools | Tools API list/get/create/update/delete | URL + method + headers (secrets) + LLM-filled params; response may set dynamic variables |
| Browser call | `GET /v1/convai/conversation/token?agent_id=…` | returns `token` + `conversation_id`; API key stays server-side |
| Outbound phone (Phase 7) | `POST /v1/convai/sip-trunk/outbound-call` (+ Twilio variant) | `agent_id`, `agent_phone_number_id`, `to_number`, `conversation_initiation_client_data.dynamic_variables` → `conversation_id` |
| End of call | post-call webhook `post_call_transcription`, `call_initiation_failure`; `GET /v1/convai/conversations/{id}` fallback | `ElevenLabs-Signature` HMAC with timestamp on the raw body; workspace webhook with per-agent override; dedupe by `conversation_id` |
| Regression tests (Phase 8) | Tests API, simulate conversation | |

Regional hosts (US, EU, India, Singapore) exist. System variables in tool parameters, the server-tool timeout,
client overrides and webhook/tool creation through the API were verified live in Phase 0 (results in
[Phase 0](#phase-0---elevenlabs-verification-spike-blocks-phase-3)).

### Call channels (D6)

| Channel | How it works | OM needs | Constraints |
|---|---|---|---|
| `browser` (Phase 1) | OM mints a conversation token; browser SDK connects over WebRTC | token endpoint, ringing UI (OM panel or external app), mic-denied text fallback | the person must have a page open; no telephony cost |
| `phone_outbound` (Phase 7) | OM asks ElevenLabs to dial via Twilio or SIP trunk | phone number config, consent + calling-hours policy, `call_initiation_failure` handling | telephony account and cost, regulation |
| `phone_inbound`, batch, WhatsApp | - | - | out of scope |

## Proposed solution

Two layers with a narrow contract between them.

**AO (enterprise core)** gains a provider-neutral *external runtime contract*:
- `AgentRuntimeRunner` registry - a package registers a runner for a runtime key (`elevenlabs`).
- Asynchronous runs - a runner may return `pending`; the run moves to `waiting_external`, the workflow step stays
  parked, and the provider later completes the run through `agentExternalRunService.complete()`.
- External tool gateway - `agentExternalToolGateway.execute()` runs an allow-listed, externally exposed tool in
  the run's scope (tenant, organization, agent principal), records it as a tool span, and supports mutations.
- Expiry sweeper - a run in `waiting_external` past its deadline fails with `external_timeout`, so a missing
  webhook can never leave a workflow parked forever.
- Injection spots on agent detail, run detail and playground.

**The provider package** owns everything ElevenLabs-specific: credentials and health check, agent bindings and
the configuration mirror, tool provisioning in ElevenLabs, conversation lifecycle, the synchronous server-tool
route, post-call webhook verification, recording into `phone_calls`, and all UI.

AO takes one additive migration (stacked migrations, per `agent_orchestrator/AGENTS.md`): nullable
`agent_runs.external_runner`, `external_expires_at` and `external_claimed_at`, plus a partial sweeper index. The new
run status value fits the existing `varchar(20)` column, and all other new tables belong to the package.

### Design decisions

| Decision | Rationale |
|---|---|
| Runner registry in AO, ElevenLabs code in a package | AO stays provider-neutral; the next hosted runtime (Vapi, Retell, OpenAI Realtime) is another package. |
| OM agents stay code-defined; per-tenant config is a DB *binding* | Matches AO's registry model (code + file agents). The package ships one generic agent `elevenlabs.voice_conversation`; apps may declare their own agents with `runtime: 'external', externalRunner: 'elevenlabs'`. Tenants choose the ElevenLabs agent, tools and variables in the binding. |
| The post-call webhook is the source of truth for the end of a conversation | The client "ended" report is only a fast path; it never finalizes outcome or transcript. A fallback `GET /v1/convai/conversations/{id}` covers lost webhooks. |
| Conversation scope lives server-side, keyed by the ElevenLabs `conversation_id` | The conversation token endpoint returns `conversation_id` before the call starts. OM stores the context (subject, variables, allow-list) against it. The browser SDK can override dynamic variables, so nothing a tool trusts comes from them: the gateway injects the subject and scope from the stored context, and tool arguments can never name a different subject. Client overrides are disabled in the agent's `platform_settings` when tools are provisioned. |
| `runtime: 'external'` + `externalRunner: 'elevenlabs'` | `AgentRuntime` is a closed union validated by zod enums in AO routes; re-using the existing `'external'` value avoids widening it. The runner sub-key selects the registered runner. |
| Tool mutations run as audited commands of the agent principal | Re-uses AO's no-bypass enforcement; no per-call proposal (would add latency inside a live turn). |
| Record calls in `phone_calls` through its ingest command | Provider packages must not write hub entities directly (hub rule 1). |
| Read-only mirror first (D3) | Lowest risk; ElevenLabs remains the editor of voice and prompt. Two-way editing needs drift handling and is phased later. |

### Alternatives considered

| Alternative | Why rejected |
|---|---|
| ElevenLabs as a `phone_calls` provider only, no AO | Loses runs, traces, evals, workflow step and agent principals; D2 requires AO. |
| Per-tool AO proposals with auto-approval | Adds a disposition round-trip inside each conversation turn; the audit need is met by command audit logs and tool spans. |
| Generic exposure of every `defineAiTool` tool | Violates D5; most tools were not designed for an unauthenticated-by-session, latency-bound caller. |
| DB-defined AO agents created from the UI | AO has no per-tenant agent registry; adding one is a larger AO change than this feature needs. |
| Ingest post-call data through the public HMAC trace-ingest route | The package runs in-process; it calls the ingest service directly and keeps one HMAC surface (ElevenLabs' own). |

## User stories

- **Tenant admin** connects an ElevenLabs workspace with an API key so that OM can use its agents.
- **Tenant admin** picks an ElevenLabs agent from a list and sees its prompt, voice and limits in OM so that the
  voice agent is reviewable next to the OM tools it will use.
- **Tenant admin** chooses which OM tools the agent may call, sees which of them change data, and provisions them
  in ElevenLabs with one click.
- **Tenant admin** makes a test call in the browser and watches the transcript and tool calls live.
- **Workflow designer** adds `INVOKE_AGENT` with the voice agent and branches on its outcome
  (`booked`, `declined`, `missed`, ...).
- **Operator** opens a customer and sees the call, its outcome and transcript.
- **Security reviewer** sees every tool call an external agent made, with arguments, result and the run it
  belonged to.

---

## Architecture

```text
                    ┌──────────────────────────── Open Mercato ────────────────────────────────┐
                    │                                                                          │
                    │  @open-mercato/enterprise-elevenlabs           agent_orchestrator (AO)   │
 Admin UI ─────────►│  ├ integration + credentials (Marketplace)     ├ runner registry  [new]  │
                    │  ├ agent bindings + config mirror              ├ waiting_external [new]  │
                    │  ├ ElevenLabsRuntimeRunner ───registers──────► ├ external run svc [new]  │
 Workflow           │  ├ conversations (lifecycle, tokens)           ├ tool gateway     [new]  │
 INVOKE_AGENT ─────►│  ├ server-tool route ──────────execute───────► ├ expiry sweeper   [new]  │
                    │  ├ post-call webhook ──────────complete──────► └ trace ingest svc        │
 Browser / app ────►│  └ UI: picker, mirror, test call, call detail                            │
   accept → token   │            │ ingest                                                       │
                    │            ▼                                                              │
                    │  phone_calls hub: call, participants, transcript version [new]            │
                    └──────────────────────────────────────────────────────────────────────────┘
        ▲  WebRTC (browser SDK)              ▲ server tools (sync)        ▲ post-call webhook
        └──────────── ElevenLabs Agents ─────┴────────────────────────────┘
```

### Flow 1 - workflow starts a browser conversation

```text
workflow INVOKE_AGENT(agent=elevenlabs.voice_conversation, input={bindingKey, subject, variables})
  → AO agentRuntime.run → runner registry → ElevenLabsRuntimeRunner.start()
      → creates ElevenLabsConversation(status=requested, channel=browser, deadline)
      → emits elevenlabs.conversation.requested (clientBroadcast; deliverable via webhooks module)
      → returns { kind: 'pending', externalRunId: conversationId, expiresAt }
  → AO: run.status = waiting_external; bridge outcome { kind: 'pending' }; step stays parked
Invitee (OM user, external app server, or signed accept link) → POST /api/elevenlabs/conversations/{id}/accept
  → package mints ElevenLabs conversation token (GET /v1/convai/conversation/token)
  → stores remote_conversation_id, status=in_progress; context stays server-side
  → returns { conversationToken, dynamicVariables }   (display variables only: names, slot, clinic)
Browser SDK connects to ElevenLabs with the token (WebRTC)
```

The AO run is created at start with `runtime = 'external'` and `externalRunId = <OM conversation id>`; the
post-call trace ingest uses the same `(runtime, externalRunId)` and attaches to this run instead of creating a
second one.

**Who may accept.** A conversation is bound to one invitee at start (`invitee_kind` + `invitee_ref`):
- `user` - a backend user (test call); must be that user.
- `api_key` - a trusted external app server acting for the person (e.g. a demo shell); must be that key.
- `link` - a signed, single-use accept link (TTL = ring timeout) for a customer without an OM session.
Portal-authenticated customers (`requireCustomerAuth`) are a follow-up.

Ring timeout without accept/decline → status `missed` → run completed with outcome `missed`. The package owns this
timer: `start()` enqueues a delayed job `elevenlabs-ring-timeout` (delay = `ring_timeout_seconds`). If the conversation
is still `requested` when the job runs, the job moves it to `missed` and calls `agentExternalRunService.complete()`.
The runner returns `expiresAt` = ring timeout + `max_duration_seconds` + grace (the final `deadline_at`). The AO
sweeper therefore fires only as a backstop, after the package's own timers and the post-call fallback have failed.

### Flow 2 - server tool call during the conversation

```text
ElevenLabs → POST /api/elevenlabs/b/{bindingRouteKey}/tools/{toolName}
   headers: X-OM-Tool-Secret (provisioned into the remote tool definition)
   body:    { conversation_id (system variable), ...LLM-filled args }
  → bindingRouteKey (random, unguessable, per binding) → binding → tenant → that tenant's tool secret
  → verify secret in constant time (current or previous during rotation); body is untrusted until here
  → load conversation by (binding, remote_conversation_id); must be in_progress and before deadline
  → AO agentExternalToolGateway.execute({ runId, toolName, args, allowedTools, scope: stored context })
       → tool must have external.expose, be on the binding allow-list, pass ACL
       → subject/scope injected from stored context; args naming another subject are rejected
       → executes in the agent principal scope; mutations as audited commands
       → records AgentSpan(kind=tool) + AgentToolCall; emits agent_orchestrator.run.progress
  → 200 { ok, result } within the tool budget, or 200 { ok: false, error: <safe code> }
```

The design depends on ElevenLabs setting `system__conversation_id` server-side in tool parameters. Phase 0
confirmed this: a body parameter declared with `dynamic_variable: 'system__conversation_id'` carries the real
conversation id, and a client that sends any `system__*` dynamic variable has its connection closed (`1008`). The
tool-token fallback is therefore not built.

The webhook request carries no tool call id (the id, `chatcmpl-tool-…`, appears only in the transcript and in
`GET /v1/convai/tools/{id}/executions`), so the gateway idempotency key is
`sha256(conversation_id + toolName + canonical args)`. Post-call trace ingest de-duplicates tool spans by the
transcript `request_id`. ElevenLabs does not retry a failed or timed-out call; the LLM may call again, which
the idempotency key turns into a replay of the stored result.

### Flow 3 - end of conversation

```text
ElevenLabs → POST /api/elevenlabs/webhooks/post-call/{credentialRouteKey}  (ElevenLabs-Signature, raw body)
  → credentialRouteKey → credential set (one per ElevenLabs workspace; tenants sharing a workspace through the
    env preset share it) → verify HMAC + timestamp against current/previous secret; body untrusted until here
  → tenant = tenant of the stored conversation with this remote_conversation_id (never from the payload)
  → dedupe on (conversation_id, type) in elevenlabs_webhook_receipts
  → enqueue elevenlabs-post-call job → 200
Worker:
  → phone_calls.call.ingest (upsert by provider_key + external_call_id = conversation_id)
  → phone_calls.transcript.record (new transcript version)
  → AO trace ingest service: one llm span per agent turn, tool spans de-duplicated by tool call id
  → AO agentExternalRunService.complete(runId, { status, output: { outcome, summary, collected } })
       → output schema + guardrails + inline evals → result per agent result kind
       → run.status = ok | error; emits agent_orchestrator.run.completed
       → AO calls workflowDeferredAgentCompletion; workflows applies outputMapping / outcome routing and resumes the step
```

The browser "client ended" report moves the conversation to `ending` and enqueues a delayed job
`elevenlabs-post-call-fallback` (2 min) that fetches the conversation from the ElevenLabs API if the webhook has
not arrived.

**Late webhook after a terminal run.** The post-call webhook can arrive after the run has already ended, for example
when the sweeper failed it with `external_timeout`, or after a decline or a miss. The worker still records the call and
transcript in `phone_calls`, ingests the traces into the existing run, and marks the conversation `completed`.
`complete()` on a terminal run is a no-op that returns the stored result. The run status and the workflow outcome
never change after the run is terminal.

### AO external runtime contract

```ts
// agent_orchestrator/lib/runtime/runnerRegistry.ts
export interface AgentRuntimeRunner {
  readonly key: string                           // externalRunner key, e.g. 'elevenlabs'
  start(entry: AgentRegistryEntry, input: unknown, ctx: AgentRunCtx): Promise<AgentRunnerStartResult>
  cancel?(run: ExternalRunRef, reason: string): Promise<void>
}

export type AgentRunnerStartResult =
  | { kind: 'completed'; result: AgentResult }
  | { kind: 'pending'; externalRunId: string; expiresAt: Date; progress?: Record<string, unknown> }

export function registerAgentRuntimeRunner(runner: AgentRuntimeRunner): () => void
```

- `defineAgent` honours `runtime: 'external'` (today forced to `'native'`) together with a new optional
  `externalRunner` key. The `AgentRuntime` union and the AO zod enums stay unchanged. An agent whose runner is
  not registered fails at invocation with `external_runner_unavailable`.
- `agentRuntime.run()` resolves the runner from the registry before the built-in `opencode` / `native` branches.
  Admission control, principal binding and the no-bypass subscriber apply unchanged.
- `AgentRunStatus` gains `waiting_external`. `AgentResult` gains `{ kind: 'pending', runId, externalRunId,
  expiresAt }`. `InvokeAgentForWorkflowOutcome` gains `{ kind: 'pending'; runId }` - in AO **and** in the local copy
  of the workflows unions (Part B). AO returns `pending` only when the bridge call carries `ctx.deferrable === true`;
  otherwise it refuses with `external_runtime_not_deferrable` before starting the runner. AO stores
  `workflowInstanceId`, `stepId` and `invocationId` on the run. On `complete()`/`fail()` AO resolves
  `workflowDeferredAgentCompletion` (soft, `tryResolve`) and passes the final outcome; workflows applies it on its
  own code path, so `outputMapping`, outcome routing and fail-stop behave as for a synchronous run. AO never sends
  `proposal.ready` itself for an external run, and `workflows` never subscribes to AO events. AO cancels the
  external run when it sees `workflows.instance.cancelled` for a run it is waiting on.
- `agentExternalRunService` (DI): `complete(runId, payload)`, `fail(runId, code)`, `progress(runId, data)`,
  `findByExternalRunId(runtime, externalRunId)`. `complete` is idempotent per run: a second call, or a call on a run
  already failed or cancelled, returns the stored result and changes nothing.
- `agentExternalToolGateway` (DI): `execute({ runId, toolName, args, allowedTools, idempotencyKey })`.
  Idempotency key = `conversation_id + toolName + args hash` (ElevenLabs sends no tool call id in the request,
  Phase 0) so a repeated tool call never double-books.
- Run columns: `runs.wait_external` stamps `external_runner` (runner key), `external_expires_at` (deadline) and
  `external_run_id`; the settlement claim stamps `external_claimed_at`. The encrypted `output` of a waiting run holds
  only the settlement input (execution identity, INVOKE_AGENT disposition snapshot), replaced by the result.
- Sweeper worker `agent-external-run-expiry` every minute, filtered in SQL on those columns with a batch limit (index
  `agent_runs_external_sweep_idx` on `(status, external_expires_at) where external_runner is not null`):
  `waiting_external` past `external_expires_at` → `fail('external_timeout')` and runner `cancel()`; an external run
  still `running` more than 5 minutes after its claim (the settling process died) → re-claimed atomically and failed
  with `external_settlement_interrupted`, delivered to workflows like any failure.
- Evals: deterministic assertions and sampled LLM-judge run on completed external runs (already true for
  ingested runs). Suite replay throws `model_replay_unsupported_runtime` until Phase 8 adds a simulation hook.

### AI tool opt-in (D5)

Specified in [`../2026-12-11-ai-tools-external-runtime-channel.md`](../2026-12-11-ai-tools-external-runtime-channel.md).
Summary: an additive optional field on `AiToolDefinition`, next to `mcp`:

```ts
external?: {
  expose: boolean               // default false: never callable by an external runtime
  allowMutation?: boolean       // required in addition to isMutation for write tools
  description?: string          // caller-facing description used when provisioning the remote tool
  timeoutMs?: number            // tool budget hint, default 3000; the provisioned remote
                                //   response_timeout_secs is set above it (ElevenLabs minimum 5 s)
  subjectArg?: string           // argument the executor pins to the conversation subject
  subjectFree?: boolean         // or: the tool addresses no subject record
}
```

`McpToolContext.channel` gains `'external-runtime'`, and the context gains optional `externalScope`
(`{ runId, runtimeKey, subject?: { entityType, id } }`) filled from the stored conversation. The gateway calls
`executeTool` with `channel: 'external-runtime'` and records each call with `recordMcpToolCall`; the wizard
lists candidate tools through `listExternalRuntimeTools`. Agent-as-tool (`agentRef`) tools are never exposed. Tools receive the run's tenant,
organization and principal; they MUST NOT read tenant, organization or subject from arguments.

**Mutation mode.** The gateway passes `mutationMode` and `explicitDirectMode` from `resolveMcpExposureConfig`.
Writes run only when an operator set `OM_MCP_MUTATION_MODE=direct` explicitly; `deny`, `approval` and the unset
default refuse them (a live call cannot wait for a human), and the binding UI warns that write tools are
inactive. `isDestructive` tools are never callable. The per-run (one run = one conversation) tool rate limit is
enforced by the gateway for every external runtime, because the executor's shared limiter covers only `search`
(D4): default 30 calls/min, `OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE`, shared `rateLimiterService` with a
tenant-scoped key per run, checked after the allow-list and before execution; idempotent replays do not count;
refusal code `RATE_LIMITED` (`RATE_LIMIT_UNAVAILABLE` when the limiter fails).

## Data models

All tables belong to the `elevenlabs` module, carry `id`, `tenant_id`, `organization_id`, `created_at`,
`updated_at`, `deleted_at`, and are read through `findWithDecryption`.

### ElevenLabsAgentBinding (`elevenlabs_agent_bindings`)

| Column | Type | Notes |
|---|---|---|
| `key` | text | unique per organization; referenced from agent input and workflows |
| `route_key` | text | random, unguessable, globally unique; used in the tool URL |
| `name` | text | |
| `ao_agent_id` | text | OM agent id, default `elevenlabs.voice_conversation` |
| `remote_agent_id` | text | ElevenLabs `agent_id` |
| `remote_branch_id` | text, null | optional branch |
| `channels` | jsonb | `['browser']`; `phone_outbound` from Phase 7 |
| `allowed_tools` | jsonb | OM tool names; each must have `external.expose` |
| `variable_mapping` | jsonb | ElevenLabs dynamic variable → OM source (`subject.displayName`, `input.offeredSlot`, literal); literals are display text only, the validator rejects values that look like secrets |
| `max_duration_seconds` | int | enforced by deadline; must be ≤ remote `max_duration_seconds` |
| `ring_timeout_seconds` | int | default 60 |
| `config_snapshot` | jsonb | mirror of the remote agent (D3); **encrypted** (prompts may hold business-confidential text) |
| `snapshot_version_id` | text, null | remote `version_id` at refresh |
| `snapshot_fetched_at` | timestamptz, null | |
| `remote_updated_at` | timestamptz, null | drift detection |
| `provisioned_tools` | jsonb | `{ toolName: remoteToolId }` created by OM in ElevenLabs |
| `write_subject_note` | bool | default `true`; post a call summary note on the customer subject (2026-12-21) |
| `is_active` | bool | |

Optimistic locking through `updated_at` (default ON).

### ElevenLabsConversation (`elevenlabs_conversations`)

| Column | Type | Notes |
|---|---|---|
| `binding_id` | uuid | FK id |
| `agent_run_id` | uuid, null | AO run (FK id, no ORM relation) |
| `phone_call_id` | uuid, null | `phone_calls` record (FK id) |
| `remote_conversation_id` | text, null | unique; set on accept |
| `channel` | text | `browser` \| `phone_outbound` |
| `status` | text | `requested` → `in_progress` → `ending` → `completed`; or `declined`, `missed`, `failed`, `expired` |
| `subject_entity_type` / `subject_id` | text / uuid, null | e.g. customer person |
| `invitee_kind` / `invitee_ref` | text / text | `user` + user id, `api_key` + key id, `link` + link nonce hash |
| `context` | jsonb | resolved dynamic variables + input; **encrypted** (names, phone numbers) |
| `deadline_at` | timestamptz | ring timeout, then max duration + grace |
| `outcome` | text, null | provider-neutral: `completed`, `declined`, `missed`, `ended_by_user`, `failed` + agent output |
| `requested_at` / `answered_at` / `ended_at` | timestamptz | |
| `last_error` | text, null | safe code only |
| `subject_note_id` | uuid, null | `customers` comment written for this conversation (FK id, no ORM relation) |
| `subject_note_claimed_at` | timestamptz, null | claim taken before the note is written (5 min expiry) |

Indexes: `(organization_id, status, created_at)`, unique `remote_conversation_id`.
`context` also stores `workflowInstanceId` (the `INVOKE_AGENT` origin, from the runner start context).
The per-tenant concurrency limit counts rows in `requested | in_progress | ending`.

### ElevenLabsWebhookReceipt (`elevenlabs_webhook_receipts`)

`remote_conversation_id`, `event_type`, `received_at`, `processed_at`, `status`; unique
`(remote_conversation_id, event_type)` for dedupe. Tenant columns filled after the conversation is resolved;
receipts for unknown conversations keep null tenant and are purged after 7 days.

### ElevenLabsWebhookRouteKey (`elevenlabs_webhook_route_keys`)

`route_key` (unique), `tenant_id`, `organization_id`, `created_at`. The post-call route keys this installation
issued: the key derived from the stored API key and the key stored as `postCallWebhookRouteKey` when the workspace
webhook was registered. Written idempotently (`on conflict do nothing`, first registrant kept) by the
`integrations.credentials.updated` subscriber, webhook creation (`POST /api/elevenlabs/credentials/post-call-webhook`,
also on its idempotent re-run), provisioning, and the env preset (`seedDefaults`, `configure-from-env`). The public
webhook route rejects a key that is not here before it reads the body. Tenants sharing a workspace share one row; the
row's scope is the credential set that verifies deliveries for conversations OM does not know. No personal data
(privacy exemption). Migration `Migration20261215120000_elevenlabs_route_keys` (hand-written, module-scoped).

### Encryption (`encryption.ts`, `defaultEncryptionMaps`)

`elevenlabs_conversations.context`, `elevenlabs_agent_bindings.config_snapshot`. Credentials are encrypted by
`integrationCredentialsService`. Transcript segments are encrypted in `phone_calls`.

### Commands and undo

| Command | Undo |
|---|---|
| `elevenlabs.binding.create` / `.update` / `.delete` | Undoable (standard CRUD command pattern). |
| `elevenlabs.binding.provision_tools` | Not undoable: external side effect. Compensation: the command stores the previous remote tool set and a "Restore previous tools" action re-provisions it; tools created by a failed run are deleted. |
| `elevenlabs.conversation.transition` | Not undoable: state machine fed by external facts; every transition audited. |
| Mutations by tools during a call | Undo is whatever the tool's own command offers (e.g. cancelling a booking); the conversation detail links each mutation to its audit entry. |

### Secret rotation

`toolSecret` and `postCallWebhookSecret` each keep `current` and `previous` with a grace window (default 24 h).
Rotating the tool secret re-provisions every binding's remote tools; both values verify until the window ends.

### Credentials (Integration Marketplace, `integrationCredentialsService`)

| Field | Type | Notes |
|---|---|---|
| `apiKey` | secret | ElevenLabs API key |
| `region` | select | `default`, `us`, `eu`, `in`, `sg` → base URL |
| `postCallWebhookSecret` | secret | filled by OM: "Create webhook" calls `POST /v1/workspace/webhooks` (`auth_type: 'hmac'`) and stores the returned `webhook_secret`; manual entry stays possible, `helpDetails` shows the endpoint URL and steps |
| `toolSecret` | secret | generated by OM ("Generate"), sent as header by provisioned tools |

### `phone_calls` additions (OSS, delivered with this spec)

Built exactly as designed in the phone_calls spec (transcript slice), not redefined here:
`PhoneCallTranscriptVersion` (encrypted segments: speaker role, text, offset), command
`phone_calls.transcript.record`, event `phone_calls.transcript.recorded`, feature `phone_calls.transcript.view`,
call detail page `backend/phone_calls/[id]`. ElevenLabs calls use `provider_key = 'elevenlabs'`,
`external_call_id = conversation_id`, `provider_facts.channel`, `provider_facts.analysis`. A browser conversation
is not a phone call leg, so the phone_calls spec update adds an additive `direction` value `web`
(`phone_outbound` calls use `outbound`).

## API contracts

All routes validate with zod, declare `openApi`, and resolve tenant/organization from auth or the stored
conversation - never from request arguments.

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /api/elevenlabs/remote/agents?search&cursor` | `elevenlabs.bindings.manage` | Proxy of `GET /v1/convai/agents` for the picker; cached 60 s in the DI cache with tenant tag `elevenlabs:remote:<tenantId>`; upstream 429 → `rate_limited` + `retryAfter` |
| `GET /api/elevenlabs/remote/agents/{remoteAgentId}` | `elevenlabs.bindings.manage` | Normalized mirror of `GET /v1/convai/agents/{id}` |
| `GET/POST/PUT/DELETE /api/elevenlabs/bindings` | view / manage | `makeCrudRoute`, optimistic locking |
| `POST /api/elevenlabs/bindings/{id}/refresh` | manage | Re-fetch the snapshot; clears drift flag |
| `POST /api/elevenlabs/bindings/{id}/provision-tools` | manage | Create/update webhook tools in ElevenLabs for `allowed_tools`, attach to the agent; returns diff |
| `POST /api/elevenlabs/conversations/start` | `elevenlabs.conversations.start` (user or API key) | Start a conversation outside workflows: `{ bindingKey, channel, subject?, variables? }` → `{ id, status }`; creates the AO run |
| `POST /api/elevenlabs/conversations/{id}/accept` | the conversation's invitee only (user, API key, or signed link) | `→ { conversationToken, remoteConversationId, dynamicVariables, expiresAt }`; second accept → 409 |
| `POST /api/elevenlabs/conversations/{id}/decline` | invitee | → `declined`, completes the run |
| `POST /api/elevenlabs/conversations/{id}/client-ended` | invitee | Fast path → `ending` |
| `GET /api/elevenlabs/conversations[/{id}]` | `elevenlabs.conversations.view` | List and detail, incl. tool calls (from AO) and call link |
| `POST /api/elevenlabs/b/{bindingRouteKey}/tools/{toolName}` | binding's tool secret + stored conversation | Synchronous server-tool execution (Flow 2) |
| `POST /api/elevenlabs/webhooks/post-call/{credentialRouteKey}` | registered route key + ElevenLabs HMAC | Post-call intake (Flow 3); unknown route key → 401 before the body is read; 200 on an unknown conversation only once the signature verified (logged, ignored), else 401 |

Tool route response contract: always HTTP 200 with `{ ok: true, result }` or `{ ok: false, error: 'not_allowed' |
'expired' | 'invalid_arguments' | 'conflict' | 'unavailable' }` so the agent can speak a graceful answer; 401 only
for a bad tool secret. The per-conversation rate limit (default 30 calls/min) is enforced by the AO gateway, not by
the route; the route maps `RATE_LIMITED` / `RATE_LIMIT_UNAVAILABLE` to `unavailable`.

### Events (`elevenlabs` module, `createModuleEvents`)

`elevenlabs.conversation.requested`, `.answered`, `.declined`, `.missed`, `.ended`, `.failed`, `.summarized`
(all `clientBroadcast`, persistent); `elevenlabs.binding.created|updated|deleted` (crud). Every conversation event
carries one payload (`lib/conversation-events.ts`): `id`, `conversationId`, `bindingId`, `agentRunId`,
`workflowInstanceId`, `phoneCallId`, `channel`, `status`, `outcome`, `subjectEntityType`, `subjectId`,
`requestedAt`, `answeredAt`, `endedAt`, `durationSec`, `tenantId`, `organizationId` - no transcript, summary,
collected values, variables or invitee. `requested` adds `inviteeKind`; `summarized` (emitted once, when post-call
data first moves the conversation to `completed`) adds `hasSummary`, `transcriptVersion`, `collectedKeys`.
External apps subscribe through the `webhooks` module (Standard Webhooks signing): its event picker lists every
declared event not marked `excludeFromTriggers`, and its `*` subscriber delivers persistent events by tenant/org.

`summarized` instead of reusing `phone_calls.transcript.recorded`: the phone_calls event is keyed by phone call,
fires per transcript version and not at all for a call without transcript turns, while consumers of the voice
agent want one "post-call analysis is ready" signal per conversation, correlated to the binding, AO run and
workflow instance.

AO re-uses `agent_orchestrator.run.progress` (status `ringing`, `on_call`, tool called) and
`agent_orchestrator.run.completed`.

### ACL (`acl.ts`)

`elevenlabs.view`, `elevenlabs.bindings.manage`, `elevenlabs.conversations.start`,
`elevenlabs.conversations.view`. Transcript reads are gated by `phone_calls.transcript.view` only. `setup.ts`
grants all four to the admin role; other roles get none by default.

## UI/UX

All pages use `CrudForm`, `DataTable`, `LoadingMessage`/`ErrorMessage`, `StatusBadge`, semantic status tokens,
lucide icons, `useT()`; dialogs support `Cmd/Ctrl+Enter` and `Escape`.

1. **Marketplace card "ElevenLabs"** - generic credentials tab (API key, region, post-call webhook secret,
   generated tool secret), health badge (`GET /v1/convai/agents?page_size=1`), webhook help panel with the exact
   post-call URL and setup steps. Disabled integration → every route returns `integration_disabled`.
2. **"Agents" tab on the integration detail page** (injected into the integration detail widget spot) - bindings
   table (name, ElevenLabs agent, voice, OM tools count, drift badge, active). "Connect agent" wizard:
   1. pick an ElevenLabs agent (searchable list: name, voice, last call);
   2. review the mirror (prompt, first message, language, LLM, voice, remote tools, max duration, evaluation
      criteria) - read-only with "Open in ElevenLabs";
   3. choose OM tools (only `external.expose` tools; write tools flagged "changes data");
   4. map dynamic variables (detected `{{variables}}` in prompt / first message → OM source);
   5. provision tools in ElevenLabs (diff preview) and make a test call.
3. **Binding detail** - mirror panel, drift banner when the remote agent changed after the snapshot ("Refresh"),
   provisioned tools status, recent conversations.
4. **Test call panel** (binding detail, and AO agent detail "Voice" tab via new spot) - browser call with live
   transcript, tool-call timeline, mic permission handling (falls back to text messages), end call.
5. **Conversation detail** - status timeline, outcome, transcript, tool calls with arguments/results, links to AO
   run, phone call and subject record.
6. **Customer card widget** - "Calls" section (phone calls with transcript, injected via the customers detail
   spot, soft-optional: rendered only when `customers` is enabled).

New AO injection spots (additive contract surface): `agent_orchestrator.agent.detail:tabs`,
`agent_orchestrator.run.detail:sections`, `agent_orchestrator.playground:panels`.

### Frontend architecture contract

- Server components: binding list, conversation list/detail shells. Client components (`"use client"` ledger):
  wizard (multi-step state), test call panel (WebRTC + mic), drift banner actions, customer calls widget.
- The ElevenLabs browser SDK is imported only in the test call panel via dynamic `import()`; it must not enter the
  shared backend bundle. Budget: no change to the backend shell bundle; test call chunk ≤ 150 kB gzip.
- Hydration test: wizard and test panel render without SDK until the user clicks "Start call".

## Configuration

Env preset (managed deployments), applied from `setup.ts` and `mercato elevenlabs configure-from-env`:
`OM_ELEVENLABS_API_KEY`, `OM_ELEVENLABS_REGION`, `OM_ELEVENLABS_POST_CALL_WEBHOOK_SECRET`,
`OM_ELEVENLABS_TOOL_SECRET`, `OM_ELEVENLABS_PUBLIC_BASE_URL` (public URL used when provisioning tools and
showing the webhook URL). Mirror into `apps/mercato/.env.example` and the create-app template.
Limits: `OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS` (per tenant, default 5); the tool rate limit is AO's
`OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE` (default 30).

## Migration & backward compatibility

- **AO**: one additive migration, `Migration20261216130000_external_run_columns`: nullable `external_runner`,
  `external_expires_at`, `external_claimed_at` on `agent_runs` and partial index `agent_runs_external_sweep_idx`; no
  backfill (only new external runs set them). `AgentRuntime` union and AO zod enums unchanged (`'external'` re-used). Additive types
  (`AgentRunStatus`, `AgentResult`, `InvokeAgentForWorkflowOutcome` unions), optional `externalRunner`,
  new DI keys (`agentRuntimeRunnerRegistry`, `agentExternalRunService`, `agentExternalToolGateway`), new spots.
  Widened unions can break exhaustive `switch` in third-party code → documented in `UPGRADE_NOTES.md`.
  AO UI filters and run list must render `waiting_external`.
- **shared**: `AiToolDefinition.external` and `channel: 'external-runtime'` are optional/additive.
- **workflows** (Part B): `pending` outcome, `deferrable` flag, `workflowDeferredAgentCompletion` DI service; no
  schema change, no dependency on AO.
- **phone_calls** (Part B, its Phase 8): new table + migration, `web` direction value, new feature, events and routes
  (additive).
- **package**: own migrations and snapshot; registration in `apps/mercato/src/modules.ts` and the create-app
  template as an optional enterprise module.

## Implementation plan

### Phase 0 - ElevenLabs verification spike (blocks Phase 3)
Part A (Phase 1) is provider-neutral and can proceed in parallel. The spike gates only the ElevenLabs security
model: server tools (Flow 2) and tool provisioning.
Against a real ElevenLabs workspace, confirm and record in this spec:
1. `system__conversation_id` is set by ElevenLabs in server-tool parameters and cannot be overridden by the client.
2. Whether a tool call carries a stable call id (idempotency key); otherwise use `conversation_id + toolName +
   args hash`.
3. Client overrides can be disabled per agent in `platform_settings`.
4. Server-tool response timeout setting and behaviour on timeout.
5. Whether webhook and tool creation work through the API (needed for one-click provisioning).
Outcome decides between the primary design and the tool-token fallback in Flow 2.

**Results (2026-12-14, live workspace, text-only test agent, all test resources deleted afterwards):**

| # | Question | Result | Consequence |
|---|---|---|---|
| 1 | Server-set `system__conversation_id` | Yes. A body parameter with `dynamic_variable: 'system__conversation_id'` (also `system__agent_id`) arrives with the real values. A client sending `system__*` in `dynamic_variables` is disconnected (`1008 Invalid message received`); ordinary variables are accepted. `GET /v1/convai/conversation/token` returns `conversation_id` before the call starts. | Primary design. No tool-token fallback, no `tool_token_hash` column. |
| 2 | Stable tool call id | Not in the webhook request (headers: `User-Agent: ElevenLabs/1.0` plus configured headers only). The id (`chatcmpl-tool-…`) is in the transcript (`tool_calls[].request_id`) and in the tool executions API. | Idempotency key `conversation_id + toolName + args hash`; trace ingest de-duplicates by `request_id`. |
| 3 | Client overrides | Every `conversation_config_override` flag defaults to `false`; an override of a disabled field closes the connection (`1008 Override for field 'prompt' is not allowed by config.`). **`platform_settings.auth.enable_auth` defaults to `false`: anyone who knows the agent id can start a conversation.** | Binding health check requires every override flag `false` and `enable_auth: true` (OM mints tokens with the API key); provisioning sets both, drift shows a warning. |
| 4 | Server-tool timeout | Per tool `response_timeout_secs`, 5-300 s. On timeout the call fails as `external_server` / "Request timed out" (HTTP 504) after exactly the limit; the agent receives an error, no automatic retry. `tool_error_handling_mode` (`auto`/`summarized`/`passthrough`/`hide`) controls what the LLM sees. The endpoint is not told that ElevenLabs gave up. | OM budget below the remote timeout; a write that finishes after the remote timeout is replayed by the idempotency key if the LLM calls again. Provision with `tool_error_handling_mode: 'passthrough'` so the safe error code reaches the agent. |
| 5 | Tools and webhooks through the API | Yes. `POST /v1/convai/tools` (webhook type, headers, `dynamic_variable` params, timeout), attach through `conversation_config.agent.prompt.tool_ids`; `POST /v1/workspace/webhooks` returns `webhook_id` + `webhook_secret`; per-agent attach through `platform_settings.workspace_overrides.webhooks.post_call_webhook_id` + `events`. A webhook still referenced by an agent cannot be deleted (`webhook_in_use`). | One-click provisioning of tools and the post-call webhook; deprovisioning detaches from agents before deleting the webhook. |

### Phase 1 - Part A: AO external runtime contract (enterprise)
1. Runner registry + `defineAgent` honours `runtime: 'external'` + `externalRunner`; dispatch through the
   registry. Unit tests with a fake runner.
2. `waiting_external` status, `pending` result, `agentExternalRunService` (complete/fail/progress, idempotent).
3. Workflow bridge `pending` outcome (only when `deferrable`); on complete/fail AO calls
   `workflowDeferredAgentCompletion`; cancel on `workflows.instance.cancelled`. Integration test with a fake
   runner: park, resume with `outputMapping`, timeout through the `error` handle (requires the Part B workflows spec).
4. Expiry sweeper worker.
5. `agentExternalToolGateway` (allow-list, ACL, principal, mutation mode, scope injection, mutations as
   commands, idempotency, tool spans); depends on the Part B tool channel spec.
6. AO injection spots; run list/detail render `waiting_external`.

### Phase 2 - Part C: package skeleton and agent mirror
1. Package scaffold (`om-integration-builder`), integration definition, credentials, health check, env preset + CLI.
2. Bindings entity, CRUD API, remote agent picker + mirror, refresh, drift detection.
3. Integration detail "Agents" tab and wizard steps 1-4.

### Phase 3 - Part C: browser conversations and server tools
1. `ElevenLabsRuntimeRunner`, generic agent `elevenlabs.voice_conversation`, conversation entity and lifecycle.
2. Accept / decline / client-ended routes, conversation token, invitee binding, server-side context, `elevenlabs-ring-timeout` job.
3. Server-tool route + tool provisioning in ElevenLabs.
4. Test call panel (binding detail + AO "Voice" tab).

### Phase 4 - Post-call, transcripts, recording
1. Part B: `phone_calls` Phase 8 (OSS, separate PR, merged first).
2. Post-call webhook, worker, `phone_calls` ingest, trace ingest, `complete()`; fallback fetch.
3. Conversation detail page, customer card widget.

### Phase 5 - Workflow experience
1. Outcome mapping for `INVOKE_AGENT` branches; `run.progress` statuses (`ringing`, `on_call`) visible in the
   workflow run's agent panel.
2. Docs: user guide + a sample "waitlist recovery" workflow definition using a booking tool stub.

### Phase 6 - Two-way configuration (D3 later)
`PATCH` of prompt, first message, voice, language, limits from OM with version check against
`snapshot_version_id`; conflict → drift banner with diff.

### Phase 7 - Outbound phone channel (D6 later)
Phone number selection, `POST /v1/convai/sip-trunk/outbound-call` and Twilio variant, `call_initiation_failure`
→ `missed`/`failed`, consent and calling-hours policy hook.

### Phase 8 - Evals for the external runtime
Runner `simulate` hook backed by ElevenLabs simulate-conversation / Tests API for suite replay.

### Testing strategy

Unit: runner registry dispatch, status transitions, token binding and expiry, HMAC verification (valid, wrong,
replayed, stale timestamp), tool allow-list and ACL, idempotent tool call, variable mapping.

Integration (Playwright/API, self-contained fixtures, ElevenLabs HTTP mocked at the package client boundary):

| Path | Covers |
|---|---|
| `PUT /api/integrations/elevenlabs/credentials`, health | credentials saved encrypted, health ok/fail |
| `/api/elevenlabs/bindings` CRUD + refresh + provision-tools | binding lifecycle, optimistic lock 409, drift |
| `POST /api/elevenlabs/conversations/start` → accept → tools → post-call | full browser flow, run `waiting_external` → `ok`, phone call + transcript recorded |
| decline / ring timeout | `declined`, `missed`, run completed, workflow resumes |
| `POST /api/elevenlabs/b/{key}/tools/{tool}` | wrong secret 401, rotated secret in grace window, conversation of another binding, ended conversation, tool not allow-listed, argument naming another subject rejected, duplicate call idempotent, `OM_MCP_MUTATION_MODE=approval` refuses writes |
| `POST /api/elevenlabs/webhooks/post-call/{key}` | bad signature, duplicate delivery, unknown conversation, attaches to the existing AO run (no duplicate run row), late delivery after `external_timeout` records the call without changing the run |
| accept by a non-invitee | 403 for another user, another API key, reused or expired link |
| workflow `INVOKE_AGENT` with the voice agent | parked step resumes with outcome; sweeper fails expired run |
| integration disabled | every route returns `integration_disabled` |
| UI: wizard, test call panel (SDK mocked), conversation detail, customer widget | key UI paths |

## Risks & impact review

| Risk | Severity | Area | Mitigation | Residual |
|---|---|---|---|---|
| Client tampers with dynamic variables (subject ids) | High | security | Scope and subject come from the stored context, never from variables or arguments; client overrides disabled | Low |
| Tool route called without a real conversation | High | security | Unguessable route key + per-binding secret + live conversation lookup; Phase 0 verifies server-set `conversation_id` | Low |
| Forged or replayed webhooks | High | security | HMAC on raw body + timestamp window, dedupe on `(conversation_id, type)`, optional IP allow-list | Low |
| Agent mutates data wrongly (hallucinated slot) | High | data | Tools validate against live data; mutations are commands with audit and undo; agent prompt guidance; outcome review in conversation detail | Medium: no human in the loop by design (D4) |
| Duplicate booking from a retried tool call | Medium | data | Gateway idempotency key `conversation_id + toolName + args hash` (ElevenLabs sends no call id, Phase 0); tools idempotent per conversation | Low |
| Agent started without an OM-issued token | High | security / cost | Provisioning sets `platform_settings.auth.enable_auth: true` (default is `false`, Phase 0); health check and drift warning when it is off | Low |
| Post-call webhook never arrives | Medium | workflow | Fallback fetch after client end; sweeper fails at deadline | Low |
| Slow tools break conversation flow | Medium | UX | `timeoutMs` per tool below the remote `response_timeout_secs` (min 5 s), 200 + `unavailable` on timeout, p95 tool latency on conversation detail | Medium |
| Cost runaway (long or many calls) | Medium | cost | Max duration, per-tenant concurrency limit, ring timeout | Low |
| Shared ElevenLabs workspace across tenants | Medium | tenancy | Tenant resolved from stored conversation, never from agent id or payload | Low |
| Transcripts contain personal data | High | GDPR | Encrypted transcript and context; `phone_calls.transcript.view`; erasure follows phone_calls retention phase; ElevenLabs-side retention documented | Medium until phone_calls Phase 7 |
| ElevenLabs API changes | Low | integration | Single client module with response parsing tolerant to unknown fields; contract tests on recorded fixtures | Low |
| Widened AO unions break third-party code | Low | BC | UPGRADE_NOTES, release notes | Low |

## Final compliance report

| Rule | Status |
|---|---|
| Singular naming (entities, events, commands, features) | Pass |
| FK ids only across modules (AO run, phone call, subject) | Pass |
| `tenant_id` + `organization_id` on all tables; tenant never from payload | Pass |
| Encryption maps for PII (`context`, transcript segments, credentials) + `findWithDecryption` | Pass (declared) |
| zod validation + `openApi` on all routes | Pass (declared) |
| Canonical primitives (`makeCrudRoute`, `CrudForm`, `DataTable`, `apiCall`, `createModuleEvents`, DI cache) | Pass |
| Optimistic locking on bindings | Pass |
| Provider code in its own package; preset only inside the package | Pass |
| AO schema change is additive (nullable columns, new index; migration + snapshot, stacked-migration policy) | Pass |
| Backward compatibility: additive only, UPGRADE_NOTES for widened unions | Pass |
| Commands with undo/compensation documented | Pass |
| OSS scope not specified in the enterprise spec (Part B lives in OSS specs) | Pass |
| Integration tests listed for all new API and key UI paths | Pass |
| Design system tokens, i18n, dialog keyboard rules | Pass (declared) |

## Out of scope / follow-ups

- Booking domain (slots, availability, booking tools) - `2026-08-10-bookings-module.md`.
- Demo hosting: tenant pool, one-time login, embedded/iframe mode with `frame-ancestors`, hard tenant purge.
- Guided Tour module and anchors.
- Workflow step sub-statuses and enforced `WAIT_FOR_SIGNAL` timeout (not needed here: AO sweeper bounds the wait).
- Inbound phone, batch calling, WhatsApp.

## Implementation Status

| Phase / step | Status | Date | Notes |
|---|---|---|---|
| Phase 1.1 - runner registry, `defineAgent` `runtime: 'external'` + `externalRunner`, dispatch | Done | 2026-12-14 | `lib/runtime/runnerRegistry.ts`, `lib/runtime/externalAgentRunner.ts`; refusals before any run row: `external_runner_unavailable`, `external_runtime_not_deferrable` (workflow caller without `deferrable`, nested delegation), `model_replay_unsupported_runtime` (eval source or offline replay), `agent_call_settings_unsupported` |
| Phase 1.2 - `waiting_external`, `pending` result, `agentExternalRunService` | Done | 2026-12-14 | `lib/runtime/agentExternalRunService.ts`; settlement claim is an atomic `waiting_external -> running` update (`runs.claim_external`, stamps `external_claimed_at`), so `complete` / `fail` / sweeper / cancel race safely; a call on a settled run returns the stored result and only re-delivers the stored outcome to workflows (ignored there if already applied) |
| Phase 1.3 - workflow bridge `pending`, deferred completion, cancel on `workflows.instance.cancelled` | Done | 2026-12-14 | Bridge refuses non-deferrable calls before the runner starts and returns the existing run for a retried `invocationId`; proposal agents are disposed at completion with the stored `onResult` / `review`; workflows code unchanged |
| Phase 1.4 - expiry sweeper `agent-external-run-expiry` | Done | 2026-12-14 | System schedule every 60 s (registered with the other AO schedules); SQL filter on `external_expires_at` (batch 200), `fail('external_timeout')` then runner `cancel()`; also fails external runs stuck in `running` > 5 min after their claim with `external_settlement_interrupted` |
| Phase 1.5 - `agentExternalToolGateway` | Done | 2026-12-14 | `lib/runtime/externalToolGateway.ts`, DI `agentExternalToolGateway`. Idempotency on the run's tool span (deterministic `external-tool:<sha256>` span id, unique per run), so no extra table. Callable only in `waiting_external` before `external_expires_at`, else `run_not_active` (`lib/runtime/externalToolRunAccess.ts`); runtime key = `external_runner`, falling back to the run's `runtime`. Per-run tool rate limit (default 30/min, `OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE`, shared `rateLimiterService`; replays not counted). Gap: write tools run as the agent principal with audit correlation; not under the no-bypass guard. |
| Phase 1.6 - AO injection spots, `waiting_external` rendering | Done | 2026-12-14 | `extension-points.ts`; agent detail tabs, run detail sections, playground panels; run status badge + i18n (en, pl, de, es, ko) also covers `cancelled` |
| Phase 3.1 - runtime runner, generic agent, conversation lifecycle | Done | 2026-12-14 | `lib/runtime-runner.ts` (runner key `elevenlabs`, registered from `di.ts`), `ai-agents.ts` (`elevenlabs.voice_conversation`), commands `elevenlabs.conversation.create|transition|reissue_link`, `lib/conversation-settings.ts` (state machine, deadlines, concurrency limit) |
| Phase 3.2 - accept / decline / client-ended, invitee binding, ring timeout | Done | 2026-12-14 | `api/conversations/**`, `lib/invitee.ts`, `lib/invitee-route.ts`, worker `elevenlabs-ring-timeout`; post-call fallback worker runs `lib/postCall/fallback.ts` (Phase 4) |
| Phase 3.3 - server-tool route | Done | 2026-12-14 | `api/b/[routeKey]/tools/[toolName]/route.ts` + `lib/tool-route.ts`, `lib/tool-call.ts`; provisioning itself shipped in Phase 2 |
| Phase 3.4 - test call panel, AO "Voice" tab | Done | 2026-12-14 | `components/TestCallPanel.tsx`, `components/voiceSession.ts` (lazy `@elevenlabs/client`), widget `elevenlabs.injection.voice-tab` on `agent_orchestrator.agent.detail:tabs` |
| Phase 4.1 - `phone_calls` Phase 8 (Part B, OSS) | Done (separate PR) | 2026-12-14 | Consumed through commands `phone_calls.call.ingest` and `phone_calls.transcript.record`; `elevenlabs` now `requires` `phone_calls` |
| Phase 4.2 - post-call webhook, worker, ingest, trace ingest, `complete()`, fallback | Done | 2026-12-15 | `api/webhooks/post-call/[credentialRouteKey]`, `lib/postCall/*`, `workers/post-call.ts`, `workers/post-call-fallback.ts` -> `lib/postCall/fallback.ts`, command `elevenlabs.conversation.finalize` (same state machine as `elevenlabs.conversation.transition`) |
| Phase 4.3 - conversation detail page, recent conversations, customer card widget | Done | 2026-12-15 | `/backend/elevenlabs/conversations/{id}`, binding detail panel, tab on `detail:customers.person:tabs` and `detail:customers.company:tabs` |
| Phase 5.1 - outcome mapping for `INVOKE_AGENT` branches | Done (configuration + docs, no engine change) | 2026-12-15 | Routing already worked: the deferred completion delivers `research` with `data = { outcome, summary, collected }`; `outputMapping` `callOutcome: data.outcome` (+ `data.summary`, `data.collected`) and conditional transitions branch on it. Documented and covered by a unit test and `TC-ELEVENLABS-007` |
| Phase 5.1 - live `ringing` / `on_call` / `ending` in the workflow run panel | Done | 2026-12-15 | Package emits `run.progress` `{ phase, status, externalRunner, conversationId }`; new workflows spot `workflows.instance.step:deferred-agent` (additive, no AO import) hosts the package widget `elevenlabs.injection.workflow-call-status`; conversations list gains the `agentRunId` filter |
| Phase 5.2 - user guide, waitlist-recovery sample, booking tool stub | Done | 2026-12-15 | `apps/docs/docs/enterprise/elevenlabs-voice-agents.mdx`; `src/modules/elevenlabs/examples/waitlist-recovery.workflow.json` and `booking-tool.stub.ts` (not registered) |
| Review hardening - settlement retries, public-route limits, oracles, replay window, invitee privacy | Done | 2026-12-15 | See "Implementation notes (review hardening)" below |
| Lifecycle event payloads + `summarized` event | Done | 2026-12-21 | `lib/conversation-events.ts` (one payload builder for create/transition/finalize), `workflowInstanceId` stored in the conversation context by the runner, `clientBroadcast` on all conversation events, `elevenlabs.conversation.summarized` from `lib/postCall/finalize.ts`; `elevenlabs.conversation.finalize` result gains `event` (additive) |
| Call summary note on the customer subject | Done | 2026-12-21 | `lib/postCall/subject-note.ts`: after finalize, `customers.comments.create` through the command bus (skipped when the command is not registered), once per conversation via a conditional claim on `subject_note_claimed_at` + `subject_note_id`; binding switch `write_subject_note` (API `writeSubjectNote`, form checkbox); migration `Migration20261221120000_elevenlabs_subject_notes` (hand-written, module-scoped) |
| Transcript preview on the customer Voice conversations tab | Done | 2026-12-21 | `RecentConversationsPanel` `expandableTranscripts`: rows with a phone call expand to the lazy-loaded transcript (`components/ConversationTranscript.tsx`, shared with the detail page); the panel refetches on matching `elevenlabs.conversation.*` browser events |

**Implementation notes (review hardening, 2026-12-15).**
- Settlement retries: `completeRun` / `failRun` rethrow retryable AO errors (structural: `retryable === true`, or code
  `external_run_delivery_failed` / `external_run_not_waiting`; no AO import) and still report-and-swallow the rest.
  The ring-timeout worker lets the error fail the job (queue retry); a retried job finds the conversation `missed`
  and calls `complete()` again (idempotent per run). The synchronous decline (and a miss noticed by accept/decline)
  answers 200 because the conversation transition committed, and hands the settlement to the new queue
  `elevenlabs-run-settlement` (worker `workers/run-settlement.ts`, 5 attempts, first retry after 5 s), which settles
  from the stored status (`declined` / `missed`). A repeated decline also re-attempts the settlement. If even the
  enqueue fails, the failure is reported and the AO expiry sweeper is the bound. Chosen over 202/5xx because the
  user's decline is already durable and the AO delivery is a backend concern.
- Post-call webhook: rate limit per client IP (300/min) and global (1200/min), no longer keyed by the
  attacker-chosen route key; then the route key must exist in `elevenlabs_webhook_route_keys`, otherwise 401 without
  reading the body. Body cap lowered from 10 MB to 4 MB (transcription payloads carry no audio; `post_call_audio` is a
  separate, unsubscribed event; a 2 h call at ~1-2 KB per turn stays near 2 MB). Verify-first ordering: the
  delivery is verified against the route key's registered credential set before the conversation lookup, so an
  unknown conversation, an unsupported event, an unparsable body and a bad signature all answer 401 to an unsigned
  sender; a signed delivery for an unknown conversation still answers 200 `ignored`, so ElevenLabs does not retry
  it or auto-disable the webhook (10+ consecutive failures). A conversation of another credential set sharing the
  route key must also verify against its own secret.
- Invitee routes (accept / decline / client-ended): per-IP limit (60/min, also on `link`), body read with
  `readBoundedRequestBody` (4 KB, 413 above), and unknown conversation, missing credential and wrong invitee all
  answer the same 404 `conversation_not_found` (was 404 / 401 / 403).
- Server-tool route: per-IP (600/min; ElevenLabs egress IPs are shared) and per-route-key (240/min) limits before
  the binding lookup and secret check. All limits fail open (no limiter registered or store unreachable) and share
  the fallback bucket when the client IP is not trusted (`trustProxyDepth` 0).
- Tool idempotency: the key now includes a 120 s epoch-aligned bucket
  (`sha256(conversation_id, tool, args, bucket)`), so identical calls replay only within one bucket (never more than
  120 s apart), covering the Phase 0 timeout-then-LLM-retry case; a retry that straddles a bucket boundary executes
  again. Implemented EL-side; the AO gateway is unchanged.
- Privacy: the conversations data class also covers `auth:user` / `user_id`: conversations where the user is the
  invitee (`invitee_kind = 'user'`, `invitee_ref`). Erasure clears context and error, plus the subject link for a
  subject match and the invitee reference (set to `erased`) for an invitee match. Remaining limit: people named only
  inside the encrypted context (subject `fields`, input variables), e.g. by email or phone, are not found; that
  would need decrypting every conversation of the tenant. Link invitees have no identity stored (hash only).

**Implementation notes (Part A).**
- The AO run of an external agent is created with `runtime = 'external'`; the runner returns `externalRunId`, which AO
  stamps when the run moves to `waiting_external`. `findByExternalRunId(runtime, externalRunId)` accepts `'external'` or
  the runner key. The runner receives the persisted run id as `ctx.runId` (`AgentRunnerStartCtx = AgentRunCtx & { runId }`).
- Operational state is in columns (migration `Migration20261216130000_external_run_columns`): `external_runner`,
  `external_expires_at`, `external_claimed_at`, next to the existing `external_run_id`. The sweeper, the tool gateway,
  `cancel()` and `findByExternalRunId()` read them without decrypting. While a run waits, its encrypted `output` holds
  only the settlement input: the execution identity the settling writes are attributed to and the INVOKE_AGENT
  disposition snapshot. Both are consumed once by settlement, never filtered on, and `complete()` replaces them with
  the settled result. Workflow linkage uses the existing `workflow_instance_id`, `step_id` and `invocation_id` columns.
- `complete()` runs output schema + output guardrails (`checkOutput`), creates the proposal for a proposal agent and runs
  the inline deterministic evals (`evaluateRun`). The integrity-rule pipeline (`runOutputPipeline`) is not applied to
  external runs in Phase 1: it needs model tool calls that the hosted runtime reports only through trace ingest.
- If the workflows completion keeps failing (3 attempts for retryable errors), `complete()` / `fail()` throw
  `external_run_delivery_failed` (retryable) after settling; calling again re-delivers the stored outcome.
- `AgentExternalRunSettlement.workflowDelivery` reports `delivered | ignored | not_applicable | unavailable`.
- Integration test (`TC-AO-…`) with a fake runner is not included: registering a runner needs a test-only module path in
  the running app, which does not exist yet. Unit tests cover dispatch, refusals, settlement, idempotency, workflow
  delivery, cancel and the sweeper.
- Resolved (2026-12-14): `agent_orchestrator/AGENTS.md` (stacked migrations, no new persistent fields in JSONB) wins
  over the earlier "AO no DDL" line. Runner key and deadline moved from the pending `output` to columns, and the
  claim timestamp lets the sweeper recover a settlement interrupted after the `waiting_external -> running` claim.
- Review fixes (2026-12-15):
  - Claim token. `runs.claim_external` returns the stamped `external_claimed_at` as `claimToken`. For a run with
    `external_runner`, `runs.complete` / `runs.fail` take `externalClaimToken` and write only if a conditional UPDATE
    matching `status = 'running' AND external_claimed_at = <token>` applies (`IS NULL` for the unclaimed start path).
    The guard and the settling flush share one transaction, and the command returns `applied`. A superseded settler
    stops before the proposal, the disposition and the workflow delivery. Every delivery after a settle sends the
    outcome derived from the reloaded stored run. Native runs settle as before.
  - Delivery marker. Column `agent_runs.external_delivery_pending` (migration
    `Migration20261216130100_external_delivery_pending`, partial index `agent_runs_external_delivery_idx` on
    `updated_at`) is set in the settling write when the run belongs to a workflow invocation. It is cleared when the
    delivery is `delivered`, `ignored`, `not_applicable` or `unavailable`. The sweeper redelivers pending runs (batch
    200, at least 60 s after the last attempt, oldest attempt first). A failed retry bumps `updated_at`, so one
    broken run cannot block the batch.
  - Start stamps. The dispatcher stamps `external_runner` and a provisional `external_expires_at` (1 h; replaced by
    `runs.wait_external`) at creation. The sweeper fails `running` external runs that were never claimed and are
    older than 10 min with `external_start_interrupted`. `complete()` / `fail()` on such a run throw
    `ExternalRunNotWaitingError` (`external_run_not_waiting`, `retryable: true`) instead of returning
    `alreadySettled`. The workflow bridge fails a stuck run of a retried invocation with the same code, so a retry
    never reads it as `pending` forever.
  - Gateway principal. The external tool gateway uses the execution identity (`runAs`, including
    `onBehalfOfUserId`) stored on the parked run. Audit attribution and the approval requester match the native run.
    It re-resolves only for a run parked without a stored identity, and then uses the stored invoking user.

**Implementation notes (Phase 2, Part C), done 2026-12-14.**

- **Package** `packages/enterprise-elevenlabs` (`@open-mercato/enterprise-elevenlabs`, module id `elevenlabs`),
  enabled only with `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS=true`
  (`apps/mercato/src/modules.ts` and the create-app template). `di.ts` registers nothing when the gate is off.
- **Integration** `elevenlabs`: credentials `apiKey`, `region` (default/us/eu/in/sg base URLs),
  `postCallWebhookSecret` (webhook help), `toolSecret`; health check `GET /v1/convai/agents?page_size=1`
  (degraded while the tool or webhook secret is missing). OM-managed state (webhook id, rotation grace values)
  lives in a separate credentials record `elevenlabs_runtime`, because the credentials PUT replaces the whole blob.
- **Env preset** `OM_ELEVENLABS_*` applied from `setup.ts` (`seedDefaults`) and `mercato elevenlabs configure-from-env
  --tenant --org [--force]`; keeps stored credentials unless `--force`.
- **Typed client** `lib/client.ts` (agents list/get/patch, tools create/update/delete/list, workspace webhooks,
  conversation token, conversation get) with tolerant zod parsing and typed `ElevenLabsApiError` codes. DI:
  `elevenLabsClientFactory(scope)` and `elevenLabsHealthCheck`.
- **Data**: `elevenlabs_agent_bindings` (optimistic locking via `updated_at`, random `route_key`),
  `elevenlabs_conversations` (no `tool_token_hash`, per Phase 0), `elevenlabs_webhook_receipts`; encryption map for
  `config_snapshot`, conversation `context` and `last_error`. Migration `Migration20261214120000_elevenlabs` and the
  module snapshot were written by hand from the entity metadata (the agent could not run `yarn db:generate` against
  a database); review with `yarn db:generate` before merge.
- **Commands**: `elevenlabs.binding.create|update|delete` (undoable, stale-checked undo),
  `elevenlabs.binding.refresh_snapshot`, `elevenlabs.binding.provision_tools`, `elevenlabs.binding.deprovision_tools`
  (not undoable; they change a remote system).
- **API**: `/api/elevenlabs/bindings` (`makeCrudRoute`), `bindings/{id}/refresh|drift|provision-tools|deprovision-tools`,
  `remote/agents`, `remote/agents/{remoteAgentId}`, `tool-candidates`, `status`, `credentials/tool-secret`,
  `credentials/post-call-webhook`.
- **Provisioning**: one webhook tool per allowed `external-runtime` tool at
  `/api/elevenlabs/b/{routeKey}/tools/{toolName}`, `X-OM-Tool-Secret` header, `conversation_id` bound to
  `system__conversation_id`, `response_timeout_secs` = tool timeout + 1 s (5-300), `tool_error_handling_mode:
  'passthrough'`; agent patched with `enable_auth: true`, every override flag `false`, and the workspace post-call
  webhook attached (created on first run, secret stored encrypted). Deprovisioning detaches before deleting tools and
  keeps the workspace webhook (other tenants may share the key).
- **UI**: "Agents" tab on the integration detail page (connection status, tool secret, webhook, bindings table),
  connect wizard (agent, review, settings, variables, provisioning preview; test call is a marked placeholder),
  binding detail page (settings form with optimistic locking, drift banner and refresh, provisioned tools, mirror).
- **Tests**: unit (client, regions, credentials and preset, health, route keys, validators, provisioning payload,
  drift, binding and provisioning commands); integration `TC-ELEVENLABS-001` and `TC-ELEVENLABS-002` against an
  in-process fake ElevenLabs server reached through a loopback-only `testApiBaseUrl` credential honoured only under
  the integration runner.
- **Open points**: ~~post-call webhook route-key resolution index~~ (resolved in Phase 4 without an index, see
  below); the tool secret is visible to members of the ElevenLabs workspace in the tool config; tool candidates are
  checked against the full `external-runtime` list, per-caller ACL is enforced at call time (Phase 3); ElevenLabs
  PATCH merge semantics for `prompt` not verified live; ~~conversations table is privacy-exempt~~ (Phase 4 erasure
  handler).

**Implementation notes (Phase 3, Part C), done 2026-12-14.**

- **Runner and agent**: `createElevenLabsRuntimeRunner()` is registered once per process (instance on `globalThis`) for
  runner key `elevenlabs`; the module now `requires` `agent_orchestrator`. `elevenlabs.voice_conversation`
  (`runtime: 'external'`, `externalRunner: 'elevenlabs'`, feature `elevenlabs.conversations.start`) takes
  `{ bindingKey | bindingId, subject?, variables?, invitee? }`. The binding's `aoAgentId` must equal the started agent
  (`binding_agent_mismatch`). `start()` writes the conversation through `elevenlabs.conversation.create` inside AO
  `withAuditedCommand` and returns `pending` with `externalRunId` = conversation id and `expiresAt` = ring timeout +
  max duration + 300 s grace. `cancel()` moves the conversation to `expired` (`external_timeout`) or `failed`.
- **Statuses**: `requested -> in_progress | declined | missed | failed | expired`; `in_progress -> ending | completed |
  failed | expired`; `ending -> completed | failed | expired`; `failed | expired -> completed` (late post-call data).
  `deadline_at` is the ring deadline while `requested`, then answered time + max duration + grace. Transitions run
  under a row lock, are idempotent for the same status and answer 409 `invalid_transition` otherwise. Events
  `elevenlabs.conversation.*` are emitted after commit.
- **Concurrency**: active = `requested | in_progress | ending`, counted per tenant under a transaction advisory lock;
  `OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS` (default 5) -> 429 `concurrency_limit`.
- **Invitee**: `user` (default for a user caller), `api_key` (default for an API key caller), `link` (default for a
  workflow). A link stores only the sha256 of a 32-byte token; the token is returned once by
  `POST /api/elevenlabs/conversations/start` and can be reissued (old token invalidated) with
  `POST /api/elevenlabs/conversations/{id}/link`. Accept/decline/client-ended take it from `X-OM-Conversation-Link`
  or body `token`, never from the query string.
- **Accept** mints the token with the server-side key (`GET /v1/convai/conversation/token`), stores the returned
  `conversation_id` as `remote_conversation_id` in the same transition to `in_progress`, and returns the token, the
  remote id and the resolved dynamic variables only. Accept after the ring deadline marks the conversation `missed`.
  Decline completes the AO run with outcome `declined`; the ring-timeout job completes it with `missed`.
- **Client-ended** moves `in_progress -> ending` and schedules `elevenlabs-post-call-fallback` (120 s) with
  `PostCallFallbackJob = { tenantId, organizationId, conversationId }`; the worker calls `runPostCallFallback` in
  `lib/postCall/fallback.ts` (Phase 4). The start route lives at `/conversations/start` because Phase 4 owns `GET`
  on `/api/elevenlabs/conversations` and `/conversations/{id}`.
- **Run result** (`voiceConversationResultSchema`): `{ outcome, summary: string | null (max 4000), collected }`, the same
  shape the post-call worker completes with; decline / ring timeout settle the run `ok` with outcome `declined` /
  `missed`. Every settlement (decline, ring timeout, post-call, fallback) goes through `settleExternalRun()` in
  `lib/conversation-service.ts` (`agentExternalRunService.complete()`, `status: 'error'` for failures). `subject.entityType` is stored as given in `subject_entity_type`; callers pass
  `customers:person` or `customers:company` (the Phase 4 post-call ingest maps `customers:person` to the callee).
- **Server-tool route** (public): route key (16-64 url-safe chars) -> binding -> tenant; constant-time compare against
  the current and, within 24 h of rotation, previous tool secret (401 otherwise, body not read before); conversation by
  (binding, `conversation_id`) in `in_progress` before `deadline_at`; idempotency key
  `sha256(conversation_id \0 toolName \0 canonical JSON args)`; AO `agentExternalToolGateway` with the binding
  allow-list and the stored scope and subject. Refusals are `200 { ok: false, error }` with `not_allowed | expired |
  invalid_arguments | conflict | unavailable` (`RATE_LIMITED` / `RATE_LIMIT_UNAVAILABLE` -> `unavailable`).
- **Bindings API** additively returns `toolEndpointPath` (`/api/elevenlabs/b/{routeKey}/tools`).
- **UI**: test call panel in the wizard (replaces the placeholder) and on the binding page; AO agent detail "Voice"
  tab lists the bindings of that agent. Microphone denied -> text-only session. The AO agent page now passes injected
  tab labels through `t()`, so i18n keys work as `groupLabel`.
- **Dependencies**: `@elevenlabs/client` pinned to `1.39.2` (newer releases were inside the repo's 5-day npm age
  gate), `@open-mercato/enterprise`, `@open-mercato/queue`. No migration in this phase.
- **Tests**: unit (`conversation-commands`, `invitee-and-tool-call`, `tool-route`, `runner-and-service`);
  integration `TC-ELEVENLABS-003` (conversations, invitee, link reissue) and `TC-ELEVENLABS-004` (server-tool route,
  secret rotation, refusals) against the fake ElevenLabs server (token endpoint added).
- **Open points**: the generic agent's principal has only `elevenlabs.view`, so tools needing other features are
  refused by ACL; apps declare their own agent with a fitting principal. The Voice tab is injected on every agent and
  shows a note for non-ElevenLabs agents (no visibility predicate on injected tabs). Conversations left in `ending`
  count toward the concurrency limit until the post-call webhook or its fallback settles them (or the AO sweeper
  expires them). The server-tool route
  has no per-IP rate limit (the per-run gateway limit applies after authentication). Enabling
  `OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS` now also needs `OM_ENABLE_ENTERPRISE_MODULES_AGENTS`.

**Implementation notes (Phase 4 steps 2-3, Part C), done 2026-12-14.**

- **Signature** (`lib/postCall/signature.ts`): header `ElevenLabs-Signature: t=<unix>,v0=<hex>`, HMAC-SHA256 over
  `<t>.<raw body>` (sources: https://elevenlabs.io/docs/agents-platform/workflows/post-call-webhooks and the SDK
  `elevenlabs-js` `src/wrapper/webhooks.ts`). The SDK accepts timestamps up to 30 min old; OM keeps that window,
  also rejects timestamps more than 5 min in the future, and compares in constant time. Accepted secrets: the
  current one and the previous one during the rotation grace (`acceptedSecrets`).
- **Tenant resolution without a scan or an index table**: before verification the body is used only to read
  `data.conversation_id` and load the stored conversation by the unique `remote_conversation_id`. That row fixes
  tenant and organization, so exactly one credential set is read. The path key must equal
  `credentialRouteKeyFor(credentials)` or the stored `runtime.postCallWebhookRouteKey` (constant time), then the HMAC
  is checked. Tenant and organization never come from the payload. Unknown conversations return `200 ignored`
  without a receipt (ElevenLabs stops retrying; nothing is stored for data we do not own). No migration.
  *Superseded 2026-12-15 (review hardening):* known route keys are stored in `elevenlabs_webhook_route_keys` and
  checked before the body is read, the delivery is verified against the route key's registered credential set
  first, and `200 ignored` for an unknown conversation is returned only to a verified sender (otherwise 401).
- **Route**: public (`requireAuth: false`), enterprise gate (404), route key format check, rate limit 120/60 s per
  key + IP, body cap 10 MB (413) (*2026-12-15:* per IP 300/min + global 1200/min, registered-key check, 4 MB). `401 verification_failed` for every signature/route-key failure, `400` for a body
  that is not a post-call event, `200 { ok, status: accepted|duplicate|ignored }` otherwise.
- **Receipts and dedupe**: one `elevenlabs_webhook_receipts` row per `(remote_conversation_id, event_type)`, always
  with tenant and organization. A replay of a processed/ignored/failed receipt is `duplicate`; a receipt still
  `received` is re-enqueued (lost job); a concurrent insert is `duplicate`; an enqueue failure deletes the receipt and
  returns 500 so ElevenLabs retries. Handled events: `post_call_transcription`, `call_initiation_failure`
  (`post_call_audio` and others are ignored).
- **Queue** `elevenlabs-post-call` (`OM_ELEVENLABS_POST_CALL_CONCURRENCY`, default 2, max 10; 5 attempts). The job
  carries ids and a sanitized `failureReason` only, never transcript text; the worker re-fetches the conversation
  with `GET /v1/convai/conversations/{id}` and retries while its status is not `done`/`failed`.
- **Finalize** (`finalizeConversationFromRemote(container, { tenantId, organizationId, remoteConversationId,
  source: 'webhook'|'fallback', payload? })`), every step idempotent: `phone_calls.call.ingest` (provider
  `elevenlabs`, external id = ElevenLabs conversation id, direction `web` or `outbound`, callee participant carries
  `metadata.personId` for a `customers:person` subject) -> `phone_calls.transcript.record` (spoken turns, agent ->
  `agent`, user -> `callee`) -> `agent_orchestrator.trace.ingest` (non-fatal) -> `agentExternalRunService.complete()`
  -> `elevenlabs.conversation.finalize`. AO is resolved softly (`tryResolve`); without it the run is left to the AO
  sweeper.
- **Agent output contract** for the Phase 3 result schema: `{ outcome: string, summary: string | null, collected: Record }`.
  `outcome` is the data-collection item `outcome` when ElevenLabs returns one, else `completed`; `collected` is the
  data-collection values (not named `data`: AO's `shapeResult` unwraps a top-level `data` key of a research result as
  its envelope, which would drop `outcome` and `summary`). `call_initiation_failure` busy/no-answer -> conversation `missed`, run `ok` with outcome
  `missed`; any other reason -> `failed`, run `error` `elevenlabs_call_initiation_failed`; a remote `failed`
  conversation -> run `error` `elevenlabs_conversation_failed`.
- **Trace ingest**: one `llm` span per agent turn (`elevenlabs:turn:<index>`) and one `tool` span per transcript
  tool call, de-duplicated by `request_id` (`elevenlabs:tool:<request_id>`). Calls to OM-provisioned tools are
  skipped because the AO tool gateway already recorded them live; their request ids are listed on the turn span
  (`omToolRequestIds`). Spans carry no message text. The envelope never carries run status or output.
- **Late webhook after a terminal run**: call, transcript and spans are still recorded; `complete()` returns
  `alreadySettled` and the run is unchanged. `elevenlabs.conversation.finalize` uses the Phase 3 state machine
  (`isTransitionAllowed`, row lock, `eventForTransition`): an allowed transition takes the reported status (a late
  `completed` may upgrade `failed`/`expired`); an active conversation whose reported status is not allowed from there
  (`missed` after the call was answered) ends `failed`; any other terminal state only gets a missing `phone_call_id`
  attached. Events fire on transition only, with the same mapping as `elevenlabs.conversation.transition`.
- **Fallback** `lib/postCall/fallback.ts` `runPostCallFallback(container, PostCallFallbackJob)`, called by the Phase 3
  worker `workers/post-call-fallback.ts`: skips when a post-call receipt exists, when the call never connected (no remote id) or the
  conversation is already terminal with a phone call; otherwise fetches and finalizes like the webhook.
- **API**: `GET /api/elevenlabs/conversations` (filters `bindingId`, `subjectId`, `status`, paged, newest first) and
  `GET /api/elevenlabs/conversations/{id}` (conversation + receipts; never returns `context`), feature
  `elevenlabs.conversations.view`. Transcript and tool calls are read from `phone_calls`
  (`phone_calls.transcript.view`) and the AO run (`agent_orchestrator.trace.view`).
- **Privacy**: data class `elevenlabs.conversations` (subject `customers:person`, identifier `person_id`), handler
  `elevenLabsConversationsPrivacyHandler`: export includes the decrypted context; erase anonymizes (context, subject
  link, last error) or hard-deletes; conversations still active are retained (`open_case`). Calls and transcripts
  are erased by the `phone_calls` handlers through the participant `personId`. Bindings and receipts stay exempt.
- **Tests**: unit (signature valid/wrong/rotated/stale/future, intake tenant resolution/route key/dedupe/replay/
  enqueue failure/unsupported/disabled, mapping, trace de-dup and provisioned-tool skip, finalize order and
  `complete()` mapping, late webhook, `call_initiation_failure`, not-ready retry, fallback, finalize plan, privacy
  handler, agent output contract); integration `TC-ELEVENLABS-005` (webhook route + worker against the fake
  ElevenLabs `GET conversation`; the conversation is started and accepted through the Phase 3 routes) and
  `TC-ELEVENLABS-006` (list/detail API, other-organization 404, detail page and binding panel; the visible
  conversation comes from the start route, the other-organization row is seeded with SQL because the start route
  always uses the caller's organization).
- **Subject**: the start route and runner store `subject_entity_type` as given; customer subjects use
  `customers:person` / `customers:company` (documented on the start route). The ingest maps `customers:person` (and
  the aliases `customers.person`, `customers:customer_person_profile`, `customers:customer_entity`) to the callee
  `metadata.personId`; the customer tab queries by `subjectId`, so person and company tabs both work.
- **Gating**: `apps/mercato/src/modules.ts` (and the create-app template) enable `elevenlabs` only with
  `OM_ENABLE_ENTERPRISE_MODULES`, `OM_ENABLE_ENTERPRISE_MODULES_AGENTS` and `OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS`,
  so `yarn generate` never sees it without `agent_orchestrator`; the module `requires`
  `integrations`, `ai_assistant`, `agent_orchestrator` and `phone_calls`.
- **Open points**: a `call_initiation_failure` on an answered browser conversation settles the run `ok` with outcome
  `missed` while the conversation ends `failed` (`lastError` `call_<reason>`), because the state machine has no
  `in_progress -> missed`; telephony (Phase 5) may revisit this. Integration suites `TC-ELEVENLABS-003..006` were not
  run in this change (no running app).

**Implementation notes (Phase 5), done 2026-12-15.**

- **Outcome mapping needed no workflows change.** AO completes the deferred step with the agent's `research`
  result, so the INVOKE_AGENT envelope is `{ kind: 'research', disposition: 'researcher', data: { outcome,
  summary, collected } }`. Designers map it with `outputMapping` (`callOutcome: 'data.outcome'`, `callSummary:
  'data.summary'`, `callData: 'data.collected'`; without a mapping it lands under `<stepId>_agent`) and branch with
  transition `condition`s on the mapped key. The fixed outcome handles stay governance states (workflows spec
  section 7.2): a normal end takes `researcher`, a failed / timed-out call (`external_timeout`,
  `elevenlabs_conversation_failed`, `elevenlabs_call_initiation_failed`) takes `error`. Because wiring any
  outcome route makes every unwired non-`approved` outcome inherit the error directive, the sample wires
  `researcher` to an AUTOMATED route step (conditional transitions per outcome + unconditional fallback) and
  `error` to a user task.
- **Call phases.** `buildCallPhaseProgress(phase, conversationId)` (`lib/conversation-settings.ts`) is the one
  payload: `{ phase, status, externalRunner: 'elevenlabs', conversationId }` (`status` mirrors `phase` and
  keeps the Phase 3 key). Emitted at start (runner `progress`, `ringing`), accept (`on_call`) and
  client-ended (`ending`) through `agentExternalRunService.progress()`; AO rebroadcasts it as
  `agent_orchestrator.run.progress` (`clientBroadcast`). Tool-call progress of the same run keeps
  `phase: started | finished` and is ignored by the widget.
- **Workflows UI without coupling.** Workflows mounts the additive injection spot
  `workflows.instance.step:deferred-agent` (declared in `extension-points.ts`, constant in
  `lib/deferred-agent-spot.ts`) in the run inspector's external-agent wait and in the instance banner, with
  context `{ runId, state, stepId, instanceId, placement: 'inspector' | 'banner' }`. Workflows imports neither
  AO nor the package. The package widget (feature `elevenlabs.conversations.view`) loads the conversation by
  `GET /api/elevenlabs/conversations?agentRunId=` (new additive filter), shows Ringing / On call / Ending call
  or the final status with a link to the conversation, and refreshes on `run.progress` call phases and
  `run.completed` for that run. It renders nothing for runs that are not ElevenLabs conversations.
- **Docs and sample.** The user guide covers enabling, credentials, webhook and tool secret, bindings,
  `enable_auth` / overrides (Phase 0), allowed tools and `OM_MCP_MUTATION_MODE=direct`, test call, API and
  `INVOKE_AGENT` starts, outcomes and branching, transcripts, privacy, limits and troubleshooting. The sample
  definition is validated by a package unit test (schema + Problems-panel evaluation + runner input) and run
  end to end by `TC-ELEVENLABS-007`. The booking tool is a stub under `examples/` (never registered); the guide
  shows declaring an app agent with `externalRunner: 'elevenlabs'` and a principal that holds the booking
  feature, since the generic agent's principal has only `elevenlabs.view`.
- **Tests**: unit `workflow-experience.test.ts` (phases, progress payload, widget presentation, i18n, injection,
  `agentRunId` filter, outcome mapping through `mapAgentResultToContext`, sample definition, stub tool),
  updated `runner-and-service.test.ts`; core `runStepInspectorDeferredAgentSpot.test.tsx`; integration
  `TC-ELEVENLABS-007` (workflow parks on the call, link accept, live `on_call` in the run panel, signed
  post-call webhook against the fake ElevenLabs, resume on the `booked` branch, `callOutcome` in context).
- **Open points**: `TC-ELEVENLABS-003..007` were not run in this change (no running app); `TC-ELEVENLABS-007`
  type-checks. The sample's `follow_up` task is queued to the `admin` role; adjust per tenant. The call phase
  is not stored on the AO run, so a page opened mid-call reads the phase from the conversation status.

## Changelog

- 2026-12-10 - Skeleton, gap map and open questions.
- 2026-12-10 - Recorded decisions D1, D2, D4, D5, D7; added verified ElevenLabs API facts and call channel comparison.
- 2026-12-10 - D3 and D6 resolved per recommendation; full design: AO external runtime contract, data model, API,
  UI, phases, tests, risks.
- 2026-12-10 - Fresh-context review applied: Part A/B/C split, Phase 0 spike, server-side conversation scope (no
  trust in client variables), route keys for tenant resolution before secret checks, invitee-bound accept,
  `runtime: 'external'` + `externalRunner`, AO-signalled workflow resume, mutation mode, receipts table,
  encryption map, commands/undo, secret rotation, `web` call direction.
- 2026-12-11 - D2 confirmed (enterprise, hard AO dependency, records into `phone_calls`). Part B moved to three OSS
  documents (tool channel spec, workflows deferred outcome spec, `phone_calls` Phase 8). Workflow resume now goes
  through `workflowDeferredAgentCompletion` instead of an AO-sent `proposal.ready`, so `outputMapping`, outcome
  routing and fail-stop keep working; added the `deferrable` flag and cancellation on `workflows.instance.cancelled`.
- 2026-12-14 - Review fixes: Part B specs ship with #12292 (merge order); Phase 0 gates Phase 3, not Part A; the
  package owns the ring-timeout timer, and the AO `expiresAt` is only a backstop; defined the late post-call webhook
  after a terminal run.
- 2026-12-14 - Phase 0 done against a live workspace: server-set `system__conversation_id` confirmed and
  `system__*` client variables rejected, so the tool-token fallback and `tool_token_hash` are dropped; no tool
  call id in the webhook request (idempotency key from conversation, tool and args); overrides off by default but
  `enable_auth` off by default too (provisioning and health check enforce it); remote tool timeout 5-300 s, no
  retry; tools and the post-call webhook (with its HMAC secret) can be provisioned through the API.
- 2026-12-14 - D7 renamed from `@open-mercato/elevenlabs-integration` to `@open-mercato/enterprise-elevenlabs` (`packages/enterprise-elevenlabs`) to follow the
  repo rule for separate enterprise packages.
- 2026-12-14 - Phase 1 step 5: `agentExternalToolGateway` (allow-list, run scope, agent principal, executor
  pass-through, idempotent replay from the run's tool span, per-tool time budget, audit + tool span + progress).
- 2026-12-14 - The per-conversation tool rate limit lives in the AO gateway for every external runtime
  (`OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE`, default 30); the provider route only maps the refusal.
- 2026-12-14 - Part A Phase 1 steps 1, 2, 3, 4 and 6 implemented (runner registry, `waiting_external` + `pending`,
  `agentExternalRunService`, workflow bridge deferral and cancellation, expiry sweeper, AO injection spots); added
  Implementation Status.
- 2026-12-14 - AO DDL instead of "no DDL": `agent_runs.external_runner`, `external_expires_at`, `external_claimed_at`
  and index `agent_runs_external_sweep_idx`; the sweeper filters in SQL and also fails runs whose settlement was
  interrupted (`external_settlement_interrupted`); the tool gateway refuses past `external_expires_at` and reports the
  runner key.
- 2026-12-14 - Phase 2 implemented: `@open-mercato/enterprise-elevenlabs` package, credentials and health check, env preset,
  typed client, bindings with mirror, drift and tool provisioning, Agents tab, connect wizard and binding page.
- 2026-12-14 - Phase 3 implemented: ElevenLabs runtime runner and `elevenlabs.voice_conversation`, conversation
  lifecycle commands, invitee binding with single-use links, accept/decline/client-ended, ring timeout, public
  server-tool route, test call panel and AO "Voice" tab; post-call fallback worker stubbed for Phase 4.
- 2026-12-14 - Phase 4 steps 2-3: signed post-call webhook resolved through the stored conversation (no route-key
  index), id-only `elevenlabs-post-call` jobs, `phone_calls` ingest + transcript, AO trace ingest and `complete()`,
  `elevenlabs.conversation.finalize`, fallback fetch, conversation detail page, recent conversations, customer tab,
  conversations privacy handler.
- 2026-12-15 - Phases 3 and 4 integrated: the post-call fallback worker runs `lib/postCall/fallback.ts`,
  `elevenlabs.conversation.finalize` follows the Phase 3 state machine, one run-settlement path and result schema
  `{ outcome, summary, data }`, conversations privacy handler replaces the exemption, Phase 4 integration tests
  renumbered to `TC-ELEVENLABS-005/006` and started through the start route, `elevenlabs` gated on the AO flag.
- 2026-12-15 - Phase 5 implemented: INVOKE_AGENT outcome branching through `outputMapping` (`data.outcome`) and
  conditional transitions (no workflows engine change), `run.progress` call phases `ringing` / `on_call` /
  `ending`, workflows injection spot `workflows.instance.step:deferred-agent` with the ElevenLabs live call-status
  widget, `agentRunId` conversation filter, user guide, waitlist-recovery sample and booking tool stub,
  `TC-ELEVENLABS-007`.
- 2026-12-15 - Part A review fixes: settlement uses a claim token (a superseded settler writes and delivers
  nothing), `external_delivery_pending` with sweeper redelivery, start stamps plus `external_start_interrupted` and
  retryable `external_run_not_waiting`, and the gateway uses the stored on-behalf-of identity.
- 2026-12-15 - Review hardening: retryable AO settlement errors propagate (ring-timeout queue retry, new
  `elevenlabs-run-settlement` queue for decline/miss on request paths); post-call route keys registered in
  `elevenlabs_webhook_route_keys` and checked before the body is read, per-IP + global webhook limits, 4 MB cap,
  verify-first ordering (unknown conversation indistinguishable from a bad signature for unsigned senders); bounded
  4 KB invitee bodies, per-IP invitee/link limits and a uniform 404 for unknown / unauthenticated / wrong invitee;
  per-IP + per-route-key server-tool limits; 120 s replay window in the tool idempotency key; invitee users covered
  by the conversations privacy handler.
- 2026-12-16 - Review fixes (M4-M6): accept returns the token only when its `requested -> in_progress` transition
  actually changed the row (the losing concurrent accept answers 409 `already_answered`); tool deletions that fail
  during provision/deprovision are kept in `elevenlabs_agent_bindings.pending_tool_removals`, retried on the next
  run, shown in the diff (`retryRemovals`) and as a warning in the UI, and block binding deletion; provision and
  deprovision take a per-binding lease (`provisioning_started_at`, conditional claim, 5 min expiry; a held lease
  answers 409 `provisioning_in_progress`), and preview/apply/remove honour the binding `updatedAt` optimistic-lock
  header (stale -> 409 `optimistic_lock_conflict`, surfaced via `surfaceRecordConflict`). Migration
  `Migration20261216140000_elevenlabs_provisioning_fence`.
- 2026-12-16 - AO review fixes: the tool gateway takes a durable execution claim (the tool span inserted under its
  deterministic id and `agent_spans_run_external_uq`, no `ended_at`) before executing, so one idempotency key runs once
  across replicas; a loser replays the stored result or answers retryable `call_in_progress`, and a claim older than the
  tool budget + 60 s is never re-executed (`duplicate_call`). `runs.complete` inserts the proposal of an external run in
  the same transaction as the terminal transition (never `ok` without its proposal). Cancellation also covers a run
  still starting (`running`, unclaimed) via a conditional `runs.cancel`; its late `runs.wait_external` does not apply and
  the dispatcher calls `runner.cancel()` for the call it opened (`external_run_not_parked`).
- 2026-12-16 - TC-ELEVENLABS-007 fixes: the waitlist-recovery example's `call_waitlisted` step is `AUTOMATED` (a
  `WAIT_FOR_SIGNAL` step parks without running its activities, so the voice agent was never invoked). The run result's
  data-collection field is renamed `data` -> `collected` (`{ outcome, summary, collected }`): AO's `shapeResult` treats a
  top-level `data` key of a research result as the envelope, so the old shape reached workflows as the data-collection
  map alone and `data.summary` / `data.data` never resolved. Mapping path is now `data.collected`.
- 2026-12-21 - Conversation lifecycle events made externally consumable: every `elevenlabs.conversation.*` event
  carries one non-PII payload (ids incl. `workflowInstanceId` and subject type/id, status, outcome, timestamps,
  `durationSec`, tenant/org), all are `clientBroadcast`, and the new `elevenlabs.conversation.summarized` marks stored
  post-call analysis (chosen over reusing `phone_calls.transcript.recorded`). Post-call finalization writes one call
  summary note (outcome, summary, ending reason, data-collection highlights, duration, conversation link) on a
  `customers:person` / `customers:company` subject through `customers.comments.create`, idempotent across webhook and
  fallback, configurable per binding (`write_subject_note`, default on). The customer Voice conversations tab
  expands each recorded call to its transcript. Tests: unit `conversation-events`, `subject-note`, extended
  `post-call-finalize`, `runner-and-service`, `binding-commands`, `validators`; integration `TC-ELEVENLABS-008`.
