import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AgentExternalRunService } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/runtime/agentExternalRunService'
import { ElevenLabsAgentBinding, ElevenLabsConversation, type ElevenLabsConversationStatus } from '../data/entities'
import type { TransitionConversationInput, TransitionConversationResult } from '../commands/conversations'
import { CONVERSATION_INVALID_TRANSITION_CODE, getConversationJobEnqueuer } from '../commands/conversations'
import { buildCallPhaseProgress, computeAnsweredDeadline, ELEVENLABS_POST_CALL_FALLBACK_DELAY_MS } from './conversation-settings'
import { generateLinkToken, hashLinkToken } from './invitee'
import { RUN_SETTLEMENT_RETRY_DELAY_MS } from './queue'
import type { ElevenLabsClientFactory } from './credentials'
import type { DynamicVariables } from './variables'
import type { VoiceConversationResult } from '../data/validators'

const logger = createLogger('elevenlabs').child({ component: 'conversations' })

export const AGENT_EXTERNAL_RUN_SERVICE_KEY = 'agentExternalRunService'

type ExternalRunServiceForConversations = ExternalRunSettlerLike & Pick<AgentExternalRunService, 'progress'>

/** Anything that resolves DI keys: an Awilix container or a worker job context. */
export type ServiceResolver = { resolve: <T = unknown>(name: string) => T }

/** Server-side conversation context (encrypted column). Never returned to the browser as a whole. */
export type ConversationContext = {
  variables: Record<string, unknown>
  subject: { entityType: string; id: string; fields?: Record<string, string | number | boolean> } | null
  dynamicVariables: DynamicVariables
  /** Workflow instance that started the conversation through `INVOKE_AGENT`, when there is one. */
  workflowInstanceId?: string | null
}

export type ConversationOutcome = 'completed' | 'declined' | 'missed' | 'ended_by_user' | 'failed'

type CommandBusLike = {
  execute: <TInput, TResult>(commandId: string, options: { input: TInput; ctx: CommandRuntimeContext }) => Promise<{ result: TResult }>
}

export function readConversationContext(record: Pick<ElevenLabsConversation, 'context'>): ConversationContext {
  const raw = record.context && typeof record.context === 'object' ? record.context : {}
  const variables = raw.variables && typeof raw.variables === 'object' && !Array.isArray(raw.variables)
    ? (raw.variables as Record<string, unknown>)
    : {}
  const dynamicVariables = raw.dynamicVariables && typeof raw.dynamicVariables === 'object' && !Array.isArray(raw.dynamicVariables)
    ? (raw.dynamicVariables as DynamicVariables)
    : {}
  const subjectRaw = raw.subject
  const subject = subjectRaw && typeof subjectRaw === 'object' && !Array.isArray(subjectRaw)
    && typeof (subjectRaw as Record<string, unknown>).entityType === 'string'
    && typeof (subjectRaw as Record<string, unknown>).id === 'string'
    ? (subjectRaw as ConversationContext['subject'])
    : null
  const workflowInstanceId = typeof raw.workflowInstanceId === 'string' && raw.workflowInstanceId ? raw.workflowInstanceId : null
  return { variables, subject, dynamicVariables, workflowInstanceId }
}

/** Command context for server-side writers (runner, workers, public routes): no end-user actor. */
export function buildSystemCommandContext(
  container: ServiceResolver,
  scope: { tenantId: string; organizationId: string },
  request?: Request,
): CommandRuntimeContext {
  return {
    container,
    auth: null,
    organizationScope: {
      selectedId: scope.organizationId,
      filterIds: [scope.organizationId],
      allowedIds: [scope.organizationId],
      tenantId: scope.tenantId,
    },
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
    tenantId: scope.tenantId,
    ...(request ? { request } : {}),
  } as unknown as CommandRuntimeContext
}

export async function executeConversationCommand<TInput, TResult>(
  container: ServiceResolver,
  commandId: string,
  input: TInput,
  scope: { tenantId: string; organizationId: string },
): Promise<TResult> {
  const commandBus = container.resolve<CommandBusLike>('commandBus')
  const { result } = await commandBus.execute<TInput, TResult>(commandId, {
    input,
    ctx: buildSystemCommandContext(container, scope),
  })
  return result
}

export async function transitionConversation(
  container: ServiceResolver,
  input: TransitionConversationInput,
): Promise<TransitionConversationResult> {
  return executeConversationCommand<TransitionConversationInput, TransitionConversationResult>(
    container,
    'elevenlabs.conversation.transition',
    input,
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
}

export function isInvalidTransitionError(error: unknown): boolean {
  if (!isCrudHttpError(error)) return false
  const body = error.body as Record<string, unknown> | undefined
  return body?.code === CONVERSATION_INVALID_TRANSITION_CODE
}

function reportFailure(error: unknown, code: string, attributes: Record<string, string>): void {
  logger.warn('conversation step failed', { code, ...attributes, err: error instanceof Error ? error.message : String(error) })
  getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code, attributes })
}

function resolveRunService(container: ServiceResolver): ExternalRunServiceForConversations | null {
  try {
    return container.resolve<ExternalRunServiceForConversations>(AGENT_EXTERNAL_RUN_SERVICE_KEY)
  } catch {
    return null
  }
}

/** The settlement call shared by every writer of the AO run (structural: AO's `agentExternalRunService`). */
export type ExternalRunSettlerLike = {
  complete(
    runId: string,
    payload: { status?: 'ok' | 'error'; output?: unknown; errorCode?: string },
  ): Promise<{ runId: string; status: string; alreadySettled: boolean; errorCode: string | null }>
}

export type RunSettlementPayload =
  | { status: 'ok'; output: VoiceConversationResult }
  | { status: 'error'; errorCode: string }

export type RunSettlementOutcome = 'settled' | 'already_settled' | 'no_run' | 'unavailable'

/**
 * The single path that settles an `elevenlabs.voice_conversation` run: decline, ring timeout, the
 * post-call webhook and its fallback all call `complete()` here (an error settles like `fail()`).
 * A run that is already settled is left unchanged (`already_settled`). Errors propagate.
 */
export async function settleExternalRun(
  service: ExternalRunSettlerLike | null | undefined,
  runId: string | null | undefined,
  payload: RunSettlementPayload,
): Promise<RunSettlementOutcome> {
  if (!runId) return 'no_run'
  if (!service) {
    logger.warn('agentExternalRunService is not registered; the AO run is left to the expiry sweeper', { runId })
    return 'unavailable'
  }
  const settlement = await service.complete(runId, payload)
  if (settlement.alreadySettled) {
    logger.info('run already settled; unchanged', { runId, runStatus: settlement.status })
    return 'already_settled'
  }
  return 'settled'
}

/**
 * AO codes whose settlement failure is transient: the run was settled but the workflow step was not
 * resumed (`external_run_delivery_failed`), or the run is not (yet) waiting (`external_run_not_waiting`).
 * Matched structurally (`retryable === true` or one of these codes) so this package never imports AO
 * error classes.
 */
const RETRYABLE_SETTLEMENT_CODES = new Set(['external_run_delivery_failed', 'external_run_not_waiting'])

export function isRetryableSettlementError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { retryable?: unknown; code?: unknown }
  if (candidate.retryable === true) return true
  return typeof candidate.code === 'string' && RETRYABLE_SETTLEMENT_CODES.has(candidate.code)
}

/**
 * Settles the AO run `ok` with a provider-neutral outcome. A retryable failure propagates so the caller
 * retries (a worker through its queue, a route through `settleRunOrScheduleRetry`); any other failure is
 * reported and the conversation state stands (the AO expiry sweeper bounds the wait).
 */
export async function completeRun(container: ServiceResolver, runId: string | null | undefined, outcome: ConversationOutcome): Promise<void> {
  try {
    await settleExternalRun(resolveRunService(container), runId, { status: 'ok', output: { outcome, summary: null, collected: {} } })
  } catch (error) {
    if (isRetryableSettlementError(error)) throw error
    reportFailure(error, 'elevenlabs.run_complete_failed', { runId: runId ?? '', outcome })
  }
}

export async function failRun(container: ServiceResolver, runId: string | null | undefined, code: string): Promise<void> {
  try {
    await settleExternalRun(resolveRunService(container), runId, { status: 'error', errorCode: code })
  } catch (error) {
    if (isRetryableSettlementError(error)) throw error
    reportFailure(error, 'elevenlabs.run_fail_failed', { runId: runId ?? '' })
  }
}

export type SettleOrRetryOutcome = 'settled' | 'retry_scheduled' | 'retry_unavailable'

/**
 * Settlement for synchronous paths (the invitee's decline, a miss noticed by accept or decline). The
 * conversation transition already committed, so the user's request succeeds either way: a retryable AO
 * failure becomes an `elevenlabs-run-settlement` job that re-settles from the stored conversation status
 * (`complete()` is idempotent per run). If even the enqueue fails, the failure is reported and the AO
 * expiry sweeper remains the bound.
 */
export async function settleRunOrScheduleRetry(
  container: ServiceResolver,
  conversation: Pick<ElevenLabsConversation, 'id' | 'tenantId' | 'organizationId'>,
  runId: string | null | undefined,
  outcome: 'declined' | 'missed',
): Promise<SettleOrRetryOutcome> {
  try {
    await completeRun(container, runId, outcome)
    return 'settled'
  } catch (error) {
    reportFailure(error, 'elevenlabs.run_settle_retry_scheduled', { runId: runId ?? '', outcome })
    try {
      await getConversationJobEnqueuer().enqueueRunSettlement(
        { conversationId: conversation.id, tenantId: conversation.tenantId, organizationId: conversation.organizationId },
        RUN_SETTLEMENT_RETRY_DELAY_MS,
      )
      return 'retry_scheduled'
    } catch (enqueueError) {
      reportFailure(enqueueError, 'elevenlabs.run_settlement_enqueue_failed', { conversationId: conversation.id })
      return 'retry_unavailable'
    }
  }
}

/** Outcome a terminal, not-answered conversation settles its run with; null for every other status. */
export function settlementOutcomeOf(status: ElevenLabsConversationStatus): 'declined' | 'missed' | null {
  if (status === 'declined') return 'declined'
  if (status === 'missed') return 'missed'
  return null
}

export async function reportRunProgress(container: ServiceResolver, runId: string | null | undefined, data: Record<string, unknown>): Promise<void> {
  if (!runId) return
  const service = resolveRunService(container)
  if (!service) return
  try {
    await service.progress(runId, data)
  } catch (error) {
    logger.debug('run progress emit failed', { runId, err: error instanceof Error ? error.message : String(error) })
  }
}

export async function loadConversation(em: EntityManager, id: string): Promise<ElevenLabsConversation | null> {
  return findOneWithDecryption(em, ElevenLabsConversation, { id })
}

export async function loadBindingFor(em: EntityManager, conversation: ElevenLabsConversation): Promise<ElevenLabsAgentBinding | null> {
  return findOneWithDecryption(
    em,
    ElevenLabsAgentBinding,
    { id: conversation.bindingId, tenantId: conversation.tenantId, organizationId: conversation.organizationId },
    undefined,
    { tenantId: conversation.tenantId, organizationId: conversation.organizationId },
  )
}

function scopeOf(conversation: ElevenLabsConversation): { id: string; tenantId: string; organizationId: string } {
  return { id: conversation.id, tenantId: conversation.tenantId, organizationId: conversation.organizationId }
}

/**
 * Ring timeout: a conversation still `requested` at its ring deadline is `missed`, and the run
 * completes with outcome `missed`. Idempotent and safe against a concurrent accept (the transition
 * expects `requested`). `settlement: 'throw'` (the ring-timeout worker) lets a retryable AO failure
 * fail the job so the queue retries it; `'schedule'` (request paths) hands it to the settlement queue.
 */
export async function markMissed(
  container: ServiceResolver,
  conversation: ElevenLabsConversation,
  options: { settlement?: 'throw' | 'schedule' } = {},
): Promise<'missed' | 'skipped'> {
  if (conversation.status !== 'requested') return 'skipped'
  try {
    const result = await transitionConversation(container, {
      ...scopeOf(conversation),
      to: 'missed',
      from: ['requested'],
      outcome: 'missed',
      endedAt: new Date(),
    })
    if (!result.changed) return 'skipped'
    if (options.settlement === 'throw') await completeRun(container, result.agentRunId, 'missed')
    else await settleRunOrScheduleRetry(container, conversation, result.agentRunId, 'missed')
    return 'missed'
  } catch (error) {
    if (isInvalidTransitionError(error)) return 'skipped'
    throw error
  }
}

export type AcceptOutcome =
  | { ok: true; conversationToken: string; remoteConversationId: string; dynamicVariables: DynamicVariables; expiresAt: string }
  | { ok: false; code: 'not_requested' | 'missed' | 'binding_unavailable' | 'remote_conversation_missing' }

/**
 * Accept: mints the ElevenLabs conversation token with the server-side API key and binds the
 * returned `conversation_id` to this conversation BEFORE the call starts, so every server-tool call
 * resolves to it. The browser gets the token and the display variables only; the context stays here.
 */
export async function acceptConversation(params: {
  container: ServiceResolver
  em: EntityManager
  conversation: ElevenLabsConversation
  now?: Date
}): Promise<AcceptOutcome> {
  const { container, em, conversation } = params
  const now = params.now ?? new Date()
  if (conversation.status !== 'requested') return { ok: false, code: 'not_requested' }
  if (conversation.deadlineAt.getTime() <= now.getTime()) {
    await markMissed(container, conversation)
    return { ok: false, code: 'missed' }
  }
  const binding = await loadBindingFor(em, conversation)
  if (!binding || binding.deletedAt || !binding.isActive) return { ok: false, code: 'binding_unavailable' }

  const clientFactory = container.resolve<ElevenLabsClientFactory>('elevenLabsClientFactory')
  const client = await clientFactory({ tenantId: conversation.tenantId, organizationId: conversation.organizationId })
  const minted = await client.getConversationToken(binding.remoteAgentId, { branchId: binding.remoteBranchId ?? null })
  if (!minted.conversationId) return { ok: false, code: 'remote_conversation_missing' }

  const answeredAt = new Date()
  const deadlineAt = computeAnsweredDeadline(binding, answeredAt)
  let transition: TransitionConversationResult
  try {
    transition = await transitionConversation(container, {
      ...scopeOf(conversation),
      to: 'in_progress',
      from: ['requested'],
      remoteConversationId: minted.conversationId,
      answeredAt,
      deadlineAt,
    })
  } catch (error) {
    if (isInvalidTransitionError(error)) return { ok: false, code: 'not_requested' }
    throw error
  }
  if (!transition.changed) {
    logger.info('concurrent accept lost the race; minted token discarded', { conversationId: conversation.id })
    return { ok: false, code: 'not_requested' }
  }
  await reportRunProgress(container, conversation.agentRunId, buildCallPhaseProgress('on_call', conversation.id))
  return {
    ok: true,
    conversationToken: minted.token,
    remoteConversationId: minted.conversationId,
    dynamicVariables: readConversationContext(conversation).dynamicVariables,
    expiresAt: deadlineAt.toISOString(),
  }
}

/**
 * The invitee declines. A repeated decline re-attempts the run settlement (idempotent per run), so a
 * settlement that failed earlier is retried by the invitee as well as by the settlement queue.
 */
export async function declineConversation(container: ServiceResolver, conversation: ElevenLabsConversation): Promise<{ ok: boolean }> {
  if (conversation.status === 'declined') {
    await settleRunOrScheduleRetry(container, conversation, conversation.agentRunId, 'declined')
    return { ok: true }
  }
  try {
    const result = await transitionConversation(container, {
      ...scopeOf(conversation),
      to: 'declined',
      from: ['requested'],
      outcome: 'declined',
      endedAt: new Date(),
    })
    if (result.changed) await settleRunOrScheduleRetry(container, conversation, result.agentRunId, 'declined')
    return { ok: true }
  } catch (error) {
    if (isInvalidTransitionError(error)) return { ok: false }
    throw error
  }
}

/**
 * The browser says the call ended. Only a fast path: the conversation moves to `ending` and the
 * post-call fallback is scheduled; the post-call webhook (Phase 4) settles outcome and transcript.
 */
export async function reportClientEnded(container: ServiceResolver, conversation: ElevenLabsConversation): Promise<{ ok: boolean; status: ElevenLabsConversationStatus }> {
  if (conversation.status !== 'ending') {
    let result: TransitionConversationResult
    try {
      result = await transitionConversation(container, {
        ...scopeOf(conversation),
        to: 'ending',
        from: ['in_progress'],
        endedAt: new Date(),
      })
    } catch (error) {
      if (isInvalidTransitionError(error)) return { ok: false, status: conversation.status }
      throw error
    }
    if (result.changed) {
      await reportRunProgress(container, conversation.agentRunId, buildCallPhaseProgress('ending', conversation.id))
    }
  }
  const elapsedMs = conversation.endedAt ? Math.max(0, Date.now() - conversation.endedAt.getTime()) : 0
  try {
    await getConversationJobEnqueuer().enqueuePostCallFallback(
      { tenantId: conversation.tenantId, organizationId: conversation.organizationId, conversationId: conversation.id },
      Math.max(0, ELEVENLABS_POST_CALL_FALLBACK_DELAY_MS - elapsedMs),
    )
  } catch (error) {
    reportFailure(error, 'elevenlabs.post_call_fallback_enqueue_failed', { conversationId: conversation.id })
    throw error
  }
  return { ok: true, status: 'ending' }
}

/**
 * Issues a new accept link for a `link` invitee and invalidates the previous one (only the hash is
 * stored). Lets the external app that delivers the invitation obtain the token for a conversation a
 * workflow started.
 */
export async function reissueLink(container: ServiceResolver, conversation: ElevenLabsConversation): Promise<{ ok: true; linkToken: string; expiresAt: string } | { ok: false; code: 'not_link' | 'not_requested' }> {
  if (conversation.inviteeKind !== 'link') return { ok: false, code: 'not_link' }
  if (conversation.status !== 'requested' || conversation.deadlineAt.getTime() <= Date.now()) return { ok: false, code: 'not_requested' }
  const linkToken = generateLinkToken()
  try {
    await executeConversationCommand(container, 'elevenlabs.conversation.reissue_link', {
      ...scopeOf(conversation),
      inviteeRef: hashLinkToken(linkToken),
    }, conversation)
  } catch (error) {
    if (isInvalidTransitionError(error)) return { ok: false, code: 'not_requested' }
    throw error
  }
  return { ok: true, linkToken, expiresAt: conversation.deadlineAt.toISOString() }
}

/**
 * AO cancelled the run (expiry sweeper, workflow cancellation). The run is already settled by AO,
 * so only the conversation moves: `expired` for the AO deadline, `failed` otherwise. A conversation
 * that is already terminal is left alone.
 */
export async function cancelConversationForRun(
  container: ServiceResolver,
  conversation: ElevenLabsConversation,
  reason: string,
): Promise<void> {
  const to: ElevenLabsConversationStatus = reason === 'external_timeout' ? 'expired' : 'failed'
  if (!['requested', 'in_progress', 'ending'].includes(conversation.status)) return
  const lastError = /^[a-z][a-z0-9_.-]{0,99}$/.test(reason) ? reason : 'cancelled'
  try {
    await transitionConversation(container, {
      ...scopeOf(conversation),
      to,
      outcome: 'failed',
      lastError,
      endedAt: new Date(),
    })
  } catch (error) {
    if (isInvalidTransitionError(error)) return
    throw error
  }
}
