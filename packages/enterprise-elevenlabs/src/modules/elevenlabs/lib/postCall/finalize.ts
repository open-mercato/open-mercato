import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import type { VoiceConversationResult } from '../../data/validators'
import { ElevenLabsAgentBinding, ElevenLabsConversation } from '../../data/entities'
import type { FinalizeConversationInput, FinalizeConversationResult } from '../../commands/conversation-finalize'
import { emitConversationEventSafely } from '../../commands/conversations'
import { ELEVENLABS_INTEGRATION_ID } from '../constants'
import { buildSystemCommandContext, settleExternalRun, type RunSettlementOutcome } from '../conversation-service'
import type { ElevenLabsClientFactory } from '../credentials'
import { remoteToolNameFor } from '../provisioning'
import {
  AO_EXTERNAL_RUN_SERVICE_DI_KEY,
  AO_EXTERNAL_RUNTIME,
  AO_TRACE_INGEST_COMMAND_ID,
  ELEVENLABS_CONVERSATION_FINALIZE_COMMAND_ID,
  PHONE_CALLS_CALL_INGEST_COMMAND_ID,
  PHONE_CALLS_TRANSCRIPT_RECORD_COMMAND_ID,
} from './constants'
import {
  buildPhoneCallIngestInput,
  buildTraceIngestEnvelope,
  buildTranscriptSegments,
  resolveCallInitiationFailure,
  resolveTranscriptionOutcome,
  type ConversationFacts,
  type PostCallResolution,
  type ProvisionedToolIndex,
} from './mapping'
import {
  CALL_INITIATION_FAILURE_EVENT,
  POST_CALL_TRANSCRIPTION_EVENT,
  isRemoteConversationFinal,
  normalizeRemoteConversation,
  type NormalizedRemoteConversation,
} from './payload'
import { writeConversationSubjectNote, type SubjectNoteResult } from './subject-note'

const logger = createLogger('elevenlabs').child({ component: 'post-call' })

/** Structural view of AO's `agentExternalRunService` (resolved softly from DI; no package dependency on AO). */
export type ExternalRunSettlementLike = {
  runId: string
  status: string
  alreadySettled: boolean
  errorCode: string | null
}

export type ExternalRunServiceLike = {
  complete(
    runId: string,
    payload: { status?: 'ok' | 'error'; output?: unknown; errorCode?: string },
  ): Promise<ExternalRunSettlementLike>
  findByExternalRunId(
    runtime: string,
    externalRunId: string,
    scope?: { tenantId: string; organizationId: string },
  ): Promise<{ runId: string; agentId: string; status: string } | null>
}

export type PostCallEventPayload =
  | { type: typeof POST_CALL_TRANSCRIPTION_EVENT; data: unknown }
  | { type: typeof CALL_INITIATION_FAILURE_EVENT; failureReason: string | null }

export type FinalizeFromRemoteInput = {
  tenantId: string
  organizationId: string
  remoteConversationId: string
  source: 'webhook' | 'fallback'
  /** The verified event. Absent → the conversation is fetched with `GET /v1/convai/conversations/{id}`. */
  payload?: PostCallEventPayload
}

export type FinalizeFromRemoteResult =
  | { status: 'ignored'; reason: 'unknown_conversation' }
  | {
      status: 'finalized'
      conversationId: string
      conversationStatus: string
      transitioned: boolean
      phoneCallId: string
      transcriptVersion: number | null
      traceSpans: number
      run: RunSettlementOutcome
      subjectNote: SubjectNoteResult
    }

/** The remote conversation is still being analysed; the job retries later. */
export class PostCallNotReadyError extends Error {
  readonly retryable = true
  constructor(readonly remoteStatus: string | null) {
    super(`[internal] ElevenLabs conversation is not final yet (${remoteStatus ?? 'unknown'})`)
    this.name = 'PostCallNotReadyError'
  }
}

export class PostCallPayloadError extends Error {
  constructor() {
    super('[internal] ElevenLabs post-call payload has no usable conversation')
    this.name = 'PostCallPayloadError'
  }
}

export type PostCallDeps = {
  container: AwilixContainer
  em: EntityManager
  commandBus: CommandBus
  clientFactory?: ElevenLabsClientFactory
  externalRunService?: ExternalRunServiceLike
}

export function resolvePostCallDeps(container: AwilixContainer): PostCallDeps {
  return {
    container,
    em: (container.resolve('em') as EntityManager).fork(),
    commandBus: container.resolve('commandBus') as CommandBus,
    clientFactory: tryResolve<ElevenLabsClientFactory>(container, 'elevenLabsClientFactory'),
    externalRunService: tryResolve<ExternalRunServiceLike>(container, AO_EXTERNAL_RUN_SERVICE_DI_KEY),
  }
}

function toFacts(conversation: ElevenLabsConversation, binding: ElevenLabsAgentBinding | null, remoteConversationId: string): ConversationFacts {
  return {
    id: conversation.id,
    tenantId: conversation.tenantId,
    organizationId: conversation.organizationId,
    channel: conversation.channel,
    subjectEntityType: conversation.subjectEntityType ?? null,
    subjectId: conversation.subjectId ?? null,
    context: conversation.context ?? null,
    requestedAt: conversation.requestedAt,
    bindingName: binding?.name ?? null,
    remoteAgentId: binding?.remoteAgentId ?? null,
    remoteConversationId,
  }
}

function provisionedIndex(binding: ElevenLabsAgentBinding | null): ProvisionedToolIndex {
  const tools = binding?.provisionedTools ?? {}
  return {
    remoteToolIds: new Set(Object.values(tools)),
    remoteToolNames: new Set(Object.keys(tools).map((name) => remoteToolNameFor(name))),
  }
}

async function loadEvent(
  deps: PostCallDeps,
  scope: IntegrationScope,
  input: FinalizeFromRemoteInput,
): Promise<{ eventType: string; remote: NormalizedRemoteConversation | null; resolution: PostCallResolution }> {
  if (input.payload?.type === CALL_INITIATION_FAILURE_EVENT) {
    return {
      eventType: CALL_INITIATION_FAILURE_EVENT,
      remote: null,
      resolution: resolveCallInitiationFailure(input.payload.failureReason),
    }
  }
  let remote: NormalizedRemoteConversation | null
  if (input.payload?.type === POST_CALL_TRANSCRIPTION_EVENT) {
    remote = normalizeRemoteConversation(input.payload.data)
  } else {
    if (!deps.clientFactory) throw new Error('[internal] elevenLabsClientFactory is not registered')
    const client = await deps.clientFactory(scope)
    remote = normalizeRemoteConversation(await client.getConversation(input.remoteConversationId))
    if (remote && !isRemoteConversationFinal(remote.status)) throw new PostCallNotReadyError(remote.status)
  }
  if (!remote || remote.conversationId !== input.remoteConversationId) throw new PostCallPayloadError()
  return { eventType: POST_CALL_TRANSCRIPTION_EVENT, remote, resolution: resolveTranscriptionOutcome(remote) }
}

function endingReasonOf(resolution: PostCallResolution, remote: NormalizedRemoteConversation | null): string | null {
  if (resolution.kind === 'missed') return resolution.reason
  if (resolution.kind === 'failed') return resolution.errorCode
  return remote?.terminationReason ?? null
}

function agentOutputOf(resolution: PostCallResolution): VoiceConversationResult {
  if (resolution.kind === 'completed') return { outcome: resolution.outcome, summary: resolution.summary, collected: resolution.collected }
  return { outcome: resolution.outcome, summary: null, collected: {} }
}

async function ingestTraces(
  deps: PostCallDeps,
  ctx: CommandRuntimeContext,
  scope: IntegrationScope,
  params: { conversation: ElevenLabsConversation; binding: ElevenLabsAgentBinding | null; remote: NormalizedRemoteConversation },
): Promise<number> {
  if (!deps.externalRunService) return 0
  try {
    const run = await deps.externalRunService.findByExternalRunId(AO_EXTERNAL_RUNTIME, params.conversation.id, scope)
    if (!run) return 0
    const envelope = buildTraceIngestEnvelope({
      omConversationId: params.conversation.id,
      agentId: run.agentId,
      remote: params.remote,
      provisioned: provisionedIndex(params.binding),
      fallbackStart: params.conversation.answeredAt ?? params.conversation.requestedAt,
    })
    if (envelope.spans.length === 0) return 0
    await deps.commandBus.execute(AO_TRACE_INGEST_COMMAND_ID, {
      input: { tenantId: scope.tenantId, organizationId: scope.organizationId, payload: envelope },
      ctx,
    })
    return envelope.spans.length
  } catch (error) {
    logger.warn('post-call trace ingest failed', { conversationId: params.conversation.id, err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.post_call_trace_ingest_failed' })
    return 0
  }
}

async function settleRun(
  deps: PostCallDeps,
  conversation: ElevenLabsConversation,
  resolution: PostCallResolution,
): Promise<RunSettlementOutcome> {
  const outcome = await settleExternalRun(
    deps.externalRunService,
    conversation.agentRunId,
    resolution.kind === 'failed' ? { status: 'error', errorCode: resolution.errorCode } : { status: 'ok', output: agentOutputOf(resolution) },
  )
  if (outcome === 'already_settled') {
    logger.info('post-call data arrived after the run settled; run unchanged', { conversationId: conversation.id })
  }
  return outcome
}

/**
 * Single entry for the end of a conversation, used by the webhook worker and the fallback fetch.
 * Every step is idempotent (call upsert by external id, transcript de-duplicated by content hash,
 * spans by external span id, `complete()` per run, finalize per conversation), so a retried job
 * re-runs it safely. Tenant and organization always come from the stored conversation.
 */
export async function finalizeWithDeps(deps: PostCallDeps, input: FinalizeFromRemoteInput): Promise<FinalizeFromRemoteResult> {
  const scope: IntegrationScope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const conversation = await findOneWithDecryption(
    deps.em,
    ElevenLabsConversation,
    { remoteConversationId: input.remoteConversationId, ...scope },
    undefined,
    scope,
  )
  if (!conversation) return { status: 'ignored', reason: 'unknown_conversation' }
  const binding = await findOneWithDecryption(deps.em, ElevenLabsAgentBinding, { id: conversation.bindingId, ...scope }, undefined, scope)
  const ctx = buildSystemCommandContext(deps.container, scope)
  const { eventType, remote, resolution } = await loadEvent(deps, scope, input)
  const facts = toFacts(conversation, binding, input.remoteConversationId)

  const ingestInput = buildPhoneCallIngestInput({
    conversation: facts,
    remote,
    resolution,
    eventType,
    integrationId: ELEVENLABS_INTEGRATION_ID,
  })
  const { result: ingested } = await deps.commandBus.execute<typeof ingestInput, { phoneCallId: string; created: boolean }>(
    PHONE_CALLS_CALL_INGEST_COMMAND_ID,
    { input: ingestInput, ctx },
  )

  let transcriptVersion: number | null = null
  const segments = remote ? buildTranscriptSegments(remote.transcript) : []
  if (segments.length > 0) {
    const { result } = await deps.commandBus.execute<Record<string, unknown>, { version: number }>(
      PHONE_CALLS_TRANSCRIPT_RECORD_COMMAND_ID,
      {
        input: {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          phoneCallId: ingested.phoneCallId,
          providerKey: ingestInput.providerKey,
          segments,
          language: remote?.language ?? null,
          metadata: { source: input.source, remoteConversationId: input.remoteConversationId },
        },
        ctx,
      },
    )
    transcriptVersion = result.version
  }

  const traceSpans = remote && conversation.agentRunId ? await ingestTraces(deps, ctx, scope, { conversation, binding, remote }) : 0
  const run = await settleRun(deps, conversation, resolution)

  const finalizeInput: FinalizeConversationInput = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    conversationId: conversation.id,
    status: resolution.kind,
    outcome: resolution.outcome,
    phoneCallId: ingested.phoneCallId,
    answeredAt: ingestInput.answeredAt ?? null,
    endedAt: ingestInput.endedAt ?? null,
    lastError: resolution.kind === 'failed' ? resolution.errorCode : resolution.kind === 'missed' ? `call_${resolution.reason.replace(/[^a-z0-9_]/g, '_')}` : null,
  }
  const { result: finalized } = await deps.commandBus.execute<FinalizeConversationInput, FinalizeConversationResult>(
    ELEVENLABS_CONVERSATION_FINALIZE_COMMAND_ID,
    { input: finalizeInput, ctx },
  )

  if (finalized.transitioned && finalized.status === 'completed' && resolution.kind === 'completed' && finalized.event) {
    await emitConversationEventSafely('elevenlabs.conversation.summarized', {
      ...finalized.event,
      hasSummary: Boolean(resolution.summary),
      transcriptVersion,
      collectedKeys: Object.keys(resolution.collected),
    }, { tenantId: conversation.tenantId, organizationId: conversation.organizationId })
  }

  const subjectNote = await writeConversationSubjectNote(
    { em: deps.em, commandBus: deps.commandBus },
    ctx,
    {
      conversation,
      writeSubjectNote: binding?.writeSubjectNote ?? true,
      facts: {
        agentName: binding?.name ?? null,
        resolution,
        endingReason: endingReasonOf(resolution, remote),
        durationSec: ingestInput.durationSeconds ?? null,
      },
    },
  )

  logger.info('post-call processed', {
    conversationId: conversation.id,
    source: input.source,
    eventType,
    status: finalized.status,
    transitioned: finalized.transitioned,
    run,
    subjectNote: subjectNote.status,
  })
  return {
    status: 'finalized',
    conversationId: conversation.id,
    conversationStatus: finalized.status,
    transitioned: finalized.transitioned,
    phoneCallId: ingested.phoneCallId,
    transcriptVersion,
    traceSpans,
    run,
    subjectNote,
  }
}

/** Entry point shared by the webhook worker and the fallback fetch (Phase 3 wires the fallback job to it). */
export async function finalizeConversationFromRemote(
  container: AwilixContainer,
  input: FinalizeFromRemoteInput,
): Promise<FinalizeFromRemoteResult> {
  return finalizeWithDeps(resolvePostCallDeps(container), input)
}
