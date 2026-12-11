import crypto from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findAndCountWithDecryption, findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  DATA_EXIT_ACTION_REQUIRED_FEATURE,
  DATA_EXIT_ERASURE_APPROVE_FEATURE,
  DATA_EXIT_SUBJECT_SERVICE_DI_KEY,
  DataExitSubjectError,
  type DataExitSubjectAction,
  type DataExitSubjectActor,
  type DataExitSubjectCapabilities,
  type DataExitSubjectPreviewResult,
  type DataExitSubjectResolveResult,
  type DataExitSubjectRunSummary,
  type DataExitSubjectScope,
  type DataExitSubjectService,
  type DataExitSubjectTarget,
} from '../../../lib/data-exit-subject-contract'
import { PrivacyRequest, PrivacyRequestAction, PrivacyRequestEvent } from '../data/entities'
import { emitPrivacyEvent } from '../events'
import { actorHasFeature, assertActorScope, canActorAccessScope, isValidUuid, resolveActorCurrentAccess } from './access'
import {
  DEFAULT_DISPATCH_LEASE_MS,
  PRIVACY_DISPATCH_QUEUE,
  PRIVACY_FROZEN_STATES,
  PRIVACY_LIVE_ACTION_STATES,
  PRIVACY_NON_RUN_DISPOSITIONS,
  resolveCaseRetentionDays,
  resolveIpRetentionDays,
  resolveReviewTargetDays,
  type PrivacyCloseDisposition,
  type PrivacyDecisionCode,
  type PrivacyIpAttribution,
  type PrivacyRecorderActorKind,
  type PrivacyRequestSource,
  type PrivacyRequestState,
  type PrivacyRequestedRight,
  type PrivacyRequesterActorKind,
  type PrivacyVerificationMethod,
} from './constants'
import { PrivacyRequestError, type PrivacyErrorCode } from './errors'
import { matchesConfirmationPhrase, resolveConfirmationPhrase } from './phrases'
import {
  serializeRequestDetail,
  serializeRequestListRow,
  serializeRestrictedEvidence,
  type PrivacyRequestDetailView,
  type PrivacyRequestListRow,
  type PrivacyRestrictedEvidenceView,
} from './serialize'

const logger = createLogger('enterprise:privacy').child({ component: 'request-service' })

const RECEIPT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const MAX_RECEIVED_AT_FUTURE_SKEW_MS = 60_000
const DEFAULT_REVIEW_TTL_MS = 15 * 60 * 1000

export type PrivacyDispatchJobPayload = {
  actionId: string
  requestId: string
  tenantId: string
}

let dispatchQueue: Queue<PrivacyDispatchJobPayload> | null = null

export function getPrivacyDispatchQueue(): Queue<PrivacyDispatchJobPayload> {
  dispatchQueue ??= createModuleQueue<PrivacyDispatchJobPayload>(PRIVACY_DISPATCH_QUEUE, { concurrency: 1 })
  return dispatchQueue
}

export async function enqueuePrivacyActionDispatch(payload: PrivacyDispatchJobPayload): Promise<void> {
  try {
    await getPrivacyDispatchQueue().enqueue(payload, { jobType: 'privacy.dispatch_action' })
  } catch (error) {
    logger.warn('Failed to enqueue privacy action dispatch; periodic sweep will recover', {
      err: error,
      actionId: payload.actionId,
      requestId: payload.requestId,
    })
    getTelemetryRuntime()?.reportError(error, { module: 'privacy', code: 'privacy.dispatch_enqueue_failed' })
  }
}

export function generateOpaqueReceipt(): string {
  const chars: string[] = []
  for (let index = 0; index < 12; index += 1) {
    chars.push(RECEIPT_ALPHABET[crypto.randomInt(RECEIPT_ALPHABET.length)])
  }
  return `PRV-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}`
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex')
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000)
}

function isActionPermittedForRight(right: PrivacyRequestedRight, action: DataExitSubjectAction): boolean {
  if (right === 'access_export') return action === 'export'
  return action === 'anonymize' || action === 'hard_delete'
}

function isDestructiveAction(action: DataExitSubjectAction): boolean {
  return action === 'anonymize' || action === 'hard_delete'
}

function mapRunStatusToRequestState(run: DataExitSubjectRunSummary): PrivacyRequestState {
  switch (run.status) {
    case 'scheduled':
    case 'queued':
    case 'running':
      return 'processing'
    case 'pending_approval':
      return 'pending_approval'
    case 'completed':
      return 'ready_for_response'
    case 'incomplete':
    case 'failed':
    case 'refused':
    case 'cancelled':
    case 'expired':
      return 'attention_required'
  }
}

function mapRunStatusToActionState(
  run: DataExitSubjectRunSummary,
): PrivacyRequestAction['confirmationState'] {
  switch (run.status) {
    case 'scheduled':
    case 'queued':
    case 'running':
    case 'pending_approval':
      return 'admitted'
    case 'completed':
      return 'completed'
    case 'incomplete':
      return 'incomplete'
    case 'failed':
      return 'failed'
    case 'refused':
      return 'refused'
    case 'cancelled':
      return 'cancelled'
    case 'expired':
      return 'expired'
  }
}

function assertOptimisticLock(request: PrivacyRequest, expectedUpdatedAt: string | null | undefined): void {
  if (!expectedUpdatedAt) {
    throw new PrivacyRequestError(
      'optimistic_lock_conflict',
      'Missing expected record version (updatedAt). Refresh and try again.',
      409,
      {
        currentUpdatedAt: request.updatedAt.toISOString(),
        expectedUpdatedAt: null,
      },
    )
  }
  const expectedMs = Date.parse(expectedUpdatedAt)
  const actualMs = request.updatedAt.getTime()
  if (!Number.isFinite(expectedMs) || Math.abs(expectedMs - actualMs) > 1) {
    throw new PrivacyRequestError(
      'optimistic_lock_conflict',
      'This privacy request was updated by someone else. Refresh and review again.',
      409,
      {
        currentUpdatedAt: request.updatedAt.toISOString(),
        expectedUpdatedAt,
      },
    )
  }
}

function assertNotClosed(request: PrivacyRequest): void {
  if (request.state === 'closed') {
    throw new PrivacyRequestError('already_closed')
  }
}

function sanitizeMaskedLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const redacted = trimmed.replace(/([^\s@()<>]+)@([^\s@()<>]+\.[^\s@()<>]+)/g, (_full, local: string, domain: string) => {
    if (local.includes('*')) return `${local}@${domain}`
    const prefix = local.slice(0, 1)
    return `${prefix}***@${domain}`
  })
  return redacted.slice(0, 120)
}

function mapDataExitErrorToPrivacyCode(code: DataExitSubjectError['code']): PrivacyErrorCode {
  switch (code) {
    case 'forbidden':
      return 'forbidden'
    case 'scope_forbidden':
      return 'scope_forbidden'
    case 'plan_expired':
      return 'plan_expired'
    case 'invalid_plan':
    case 'plan_mismatch':
      return 'plan_mismatch'
    case 'plan_blocked':
      return 'plan_blocked'
    case 'run_limit':
      return 'run_limit'
    case 'erasure_runner_unavailable':
      return 'erasure_runner_unavailable'
    default:
      return 'validation_failed'
  }
}

type ModuleConfigLike = {
  getValue<T = unknown>(moduleId: string, name: string, options?: { defaultValue?: T | null; scope?: { tenantId?: string | null } }): Promise<T | null>
}

function assertNotFrozen(request: PrivacyRequest): void {
  if (PRIVACY_FROZEN_STATES.includes(request.state)) {
    throw new PrivacyRequestError('case_frozen')
  }
}

async function assertNoLiveAction(em: EntityManager, request: PrivacyRequest): Promise<void> {
  assertNotFrozen(request)
  const live = await em.findOne(PrivacyRequestAction, {
    requestId: request.id,
    tenantId: request.tenantId,
    confirmationState: { $in: [...PRIVACY_LIVE_ACTION_STATES] },
  })
  if (live) {
    throw new PrivacyRequestError('case_frozen')
  }
}

async function assertNoActiveUnexpiredExport(em: EntityManager, request: PrivacyRequest): Promise<void> {
  if (request.linkedRunAction !== 'export' || request.linkedRunStatus !== 'completed') return
  const linkedAction = request.linkedRunId
    ? await em.findOne(PrivacyRequestAction, {
        requestId: request.id,
        tenantId: request.tenantId,
        linkedRunId: request.linkedRunId,
      })
    : null
  if (!linkedAction || !linkedAction.deliveryExpiredAt) {
    throw new PrivacyRequestError(
      'delivery_not_expired',
      'A completed export already exists for this case. Record delivery_expired after archive expiry before starting a replacement.',
    )
  }
}

async function emitSafePrivacyEvent(
  eventId: 'privacy.request.received' | 'privacy.request.verified' | 'privacy.request.action_confirmed' | 'privacy.request.dispatched' | 'privacy.request.closed',
  request: PrivacyRequest,
): Promise<void> {
  try {
    await emitPrivacyEvent(eventId, {
      requestId: request.id,
      tenantId: request.tenantId,
      organizationId: request.organizationId ?? null,
      state: request.state,
    })
  } catch (error) {
    logger.warn('Failed to emit privacy lifecycle event', { err: error, eventId, requestId: request.id })
  }
}

function appendDecisionEvent(
  em: EntityManager,
  input: {
    request: PrivacyRequest
    actorKind: 'customer' | 'staff' | 'system' | 'mcp'
    actorUserId: string | null
    decisionCode: PrivacyDecisionCode
    action?: DataExitSubjectAction | null
    attemptId?: string | null
    linkedRunId?: string | null
    disposition?: PrivacyCloseDisposition | null
    transitionId?: string | null
  },
): PrivacyRequestEvent {
  const row = em.create(PrivacyRequestEvent, {
    requestId: input.request.id,
    tenantId: input.request.tenantId,
    organizationId: input.request.organizationId ?? null,
    transitionId: input.transitionId ?? null,
    actorKind: input.actorKind,
    actorUserId: input.actorUserId,
    decisionCode: input.decisionCode,
    action: input.action ?? null,
    attemptId: input.attemptId ?? null,
    linkedRunId: input.linkedRunId ?? null,
    disposition: input.disposition ?? null,
  })
  em.persist(row)
  return row
}

export type CreateStaffPrivacyRequestInput = {
  actor: DataExitSubjectActor
  tenantId: string
  organizationId: string | null
  requestedRight: PrivacyRequestedRight
  source: Exclude<PrivacyRequestSource, 'portal'>
  recorderActorKind: Exclude<PrivacyRecorderActorKind, 'customer'>
  recordedByUserId: string | null
  approvedByUserId?: string | null
  subjectRef?: DataExitSubjectTarget | null
  controllerReference?: string | null
  receivedAt?: string | null
  sourceIp: string | null
  sourceIpAttribution: PrivacyIpAttribution
  idempotencyKey?: string | null
  idempotencyActorKey?: string | null
}

export type CreatePortalPrivacyRequestInput = {
  tenantId: string
  organizationId: string
  customerUserId: string
  maskedLabel?: string
  sourceIp: string | null
  sourceIpAttribution: PrivacyIpAttribution
  idempotencyKey?: string | null
}

export type ListPrivacyRequestsInput = {
  actor: DataExitSubjectActor
  page: number
  pageSize: number
  receipt?: string
  state?: PrivacyRequestState
  right?: PrivacyRequestedRight
  source?: PrivacyRequestSource
  organizationId?: string
  receivedFrom?: string
  receivedTo?: string
}

export interface PrivacyRequestService {
  getDataExitCapabilities(scope: DataExitSubjectScope): Promise<DataExitSubjectCapabilities>
  createStaffRequest(input: CreateStaffPrivacyRequestInput): Promise<{ request: PrivacyRequest; created: boolean }>
  createPortalRemovalRequest(input: CreatePortalPrivacyRequestInput): Promise<{ request: PrivacyRequest; created: boolean }>
  listPortalRequests(scope: { tenantId: string; organizationId: string; customerUserId: string }): Promise<PrivacyRequest[]>
  getPortalRequestByReceipt(scope: { tenantId: string; organizationId: string; customerUserId: string; receipt: string }): Promise<PrivacyRequest | null>
  listStaffRequests(input: ListPrivacyRequestsInput): Promise<{ items: PrivacyRequestListRow[]; total: number; page: number; pageSize: number; totalPages: number }>
  getStaffRequestDetail(actor: DataExitSubjectActor, requestId: string): Promise<PrivacyRequestDetailView>
  getRestrictedEvidence(actor: DataExitSubjectActor, requestId: string): Promise<PrivacyRestrictedEvidenceView>
  resolveSubjectsForRequest(actor: DataExitSubjectActor, requestId: string, identifiers: Array<{ kind: string; value: string }>): Promise<DataExitSubjectResolveResult>
  verifySubject(input: {
    actor: DataExitSubjectActor
    requestId: string
    subjectRef: DataExitSubjectTarget
    verificationMethod: PrivacyVerificationMethod
    expectedUpdatedAt: string | null
  }): Promise<PrivacyRequestDetailView>
  previewAction(input: {
    actor: DataExitSubjectActor
    requestId: string
    action: DataExitSubjectAction
  }): Promise<DataExitSubjectPreviewResult>
  reviewAction(input: {
    actor: DataExitSubjectActor
    requestId: string
    action?: DataExitSubjectAction
    planReference: string
    expectedUpdatedAt: string | null
  }): Promise<{
    attemptId: string
    reviewToken: string
    phrase: string
    expiresAt: string
    requiresIndependentApproval: boolean
    requestVersion: string
    action: DataExitSubjectAction
    tenantId: string
    organizationId: string | null
  }>
  confirmAction(input: {
    actor: DataExitSubjectActor
    requestId: string
    reviewToken: string
    confirmation: string
    expectedUpdatedAt: string | null
  }): Promise<{
    attemptId: string
    runId: string | null
    status: PrivacyRequestState
    linkedRunStatus: string | null
    replayed: boolean
    tenantId: string
    organizationId: string | null
  }>
  dispatchActionById(actionId: string): Promise<{
    status: PrivacyRequestState
    runId: string | null
    terminalErrorCode?: PrivacyErrorCode | null
    terminalErrorMessage?: string | null
  }>
  recoverPendingDispatches(): Promise<{ processed: number }>
  approveLinkedRun(input: {
    actor: DataExitSubjectActor
    requestId: string
    runId: string
    approvalProof: string
  }): Promise<PrivacyRequestDetailView>
  retryLinkedRun(input: {
    actor: DataExitSubjectActor
    requestId: string
    runId?: string
  }): Promise<PrivacyRequestDetailView>
  closeRequest(input: {
    actor: DataExitSubjectActor
    requestId: string
    disposition: PrivacyCloseDisposition
    expectedUpdatedAt: string | null
  }): Promise<PrivacyRequestDetailView>
  runRetentionSweep(now?: Date): Promise<{
    scrubbedIps: number
    scrubbedActions: number
    scrubbedCases: number
  }>
}

export function createPrivacyRequestService(deps: {
  container: AwilixContainer
  em: EntityManager
}): PrivacyRequestService {
  const getSubjectService = (): DataExitSubjectService | null =>
    tryResolve<DataExitSubjectService>(deps.container, DATA_EXIT_SUBJECT_SERVICE_DI_KEY) ?? null

  const resolveTenantDays = async (
    tenantId: string,
    configName: 'ip_retention_days' | 'case_retention_days' | 'review_target_days',
    fallbackDays: number,
    maxDays: number = 3650,
  ): Promise<number> => {
    const configService = tryResolve<ModuleConfigLike>(deps.container, 'moduleConfigService')
    if (!configService) return fallbackDays
    try {
      const value = await configService.getValue<number | string>('privacy', configName, {
        defaultValue: null,
        scope: { tenantId },
      })
      const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= maxDays) return Math.floor(parsed)
    } catch {
      // Fall back to deployment defaults if tenant config is unavailable.
    }
    return fallbackDays
  }

  const loadScopedRequest = async (
    actor: DataExitSubjectActor,
    requestId: string,
    em: EntityManager = deps.em.fork(),
  ): Promise<PrivacyRequest> => {
    if (!isValidUuid(requestId)) {
      throw new PrivacyRequestError('not_found')
    }
    const where: Record<string, unknown> = { id: requestId, deletedAt: null }
    if (!actor.isSuperAdmin || actor.isApiKey) {
      if (!actor.tenantId) throw new PrivacyRequestError('not_found')
      where.tenantId = actor.tenantId
    }
    const row = await findOneWithDecryption(
      em,
      PrivacyRequest,
      where,
      undefined,
      { tenantId: actor.isSuperAdmin && !actor.isApiKey ? undefined : (actor.tenantId ?? undefined) },
    )
    if (!row) throw new PrivacyRequestError('not_found')
    if (!canActorAccessScope(actor, { tenantId: row.tenantId, organizationId: row.organizationId ?? null })) {
      throw new PrivacyRequestError('not_found')
    }
    return row
  }

  const loadRequestBundle = async (
    em: EntityManager,
    request: PrivacyRequest,
  ): Promise<{ actions: PrivacyRequestAction[]; events: PrivacyRequestEvent[] }> => {
    const [actions, events] = await Promise.all([
      findWithDecryption(
        em,
        PrivacyRequestAction,
        { requestId: request.id, tenantId: request.tenantId },
        { orderBy: { createdAt: 'desc' } },
        { tenantId: request.tenantId, organizationId: request.organizationId ?? undefined },
      ),
      em.find(
        PrivacyRequestEvent,
        { requestId: request.id, tenantId: request.tenantId },
        { orderBy: { createdAt: 'desc' }, limit: 100 },
      ),
    ])
    return { actions, events }
  }

  const syncRunProjection = async (
    actor: DataExitSubjectActor,
    request: PrivacyRequest,
    actions: PrivacyRequestAction[],
  ): Promise<DataExitSubjectRunSummary | null> => {
    const subjectService = getSubjectService()
    if (!subjectService) return null
    const activeOrLatestAction =
      actions.find((entry) => entry.id === request.activeActionId) ??
      actions.find((entry) => Boolean(entry.linkedRunId)) ??
      null
    const runId = request.linkedRunId ?? activeOrLatestAction?.linkedRunId ?? null
    const scope: DataExitSubjectScope = {
      tenantId: request.tenantId,
      organizationId: request.organizationId ?? null,
    }
    let summary: DataExitSubjectRunSummary | null = null
    if (runId) {
      try {
        summary = await subjectService.getRunStatus(actor, scope, runId)
      } catch (error) {
        logger.warn('Failed to read linked Data Exit run status', { err: error, runId, requestId: request.id })
      }
    } else if (activeOrLatestAction?.dispatchOriginKey) {
      try {
        summary = await subjectService.findRunByOriginKey(actor, scope, activeOrLatestAction.dispatchOriginKey)
      } catch (error) {
        logger.warn('Failed to reconcile linked Data Exit run by origin key', {
          err: error,
          requestId: request.id,
        })
      }
    }
    if (!summary) return null

    const mappedActionState = mapRunStatusToActionState(summary)
    const mappedRequestState =
      request.state === 'closed'
        ? 'closed'
        : activeOrLatestAction?.deliveryExpiredAt
          ? request.state
          : mapRunStatusToRequestState(summary)

    const needsUpdate =
      request.linkedRunId !== summary.runId ||
      request.linkedRunStatus !== summary.status ||
      request.state !== mappedRequestState ||
      (activeOrLatestAction && activeOrLatestAction.linkedRunStatus !== summary.status)

    if (needsUpdate) {
      const fork = deps.em.fork()
      const storedReq = await fork.findOne(PrivacyRequest, { id: request.id, deletedAt: null })
      if (storedReq) {
        storedReq.linkedRunId = summary.runId
        storedReq.linkedRunStatus = summary.status
        storedReq.linkedRunAction = summary.action
        if (storedReq.state !== 'closed' && !activeOrLatestAction?.deliveryExpiredAt) {
          storedReq.state = mappedRequestState
        }
        if (isDestructiveAction(summary.action) && summary.appliedEffects) {
          storedReq.appliedDestructiveEffect = true
        }
        if (
          summary.status === 'completed' ||
          summary.status === 'incomplete' ||
          summary.status === 'failed' ||
          summary.status === 'refused' ||
          summary.status === 'cancelled' ||
          summary.status === 'expired'
        ) {
          storedReq.activeActionId = null
        }
        if (activeOrLatestAction) {
          const storedAction = await fork.findOne(PrivacyRequestAction, { id: activeOrLatestAction.id })
          if (storedAction) {
            storedAction.linkedRunId = summary.runId
            storedAction.linkedRunStatus = summary.status
            storedAction.confirmationState = mappedActionState
            storedAction.appliedEffects = summary.appliedEffects
            activeOrLatestAction.linkedRunId = summary.runId
            activeOrLatestAction.linkedRunStatus = summary.status
            activeOrLatestAction.confirmationState = mappedActionState
            activeOrLatestAction.appliedEffects = summary.appliedEffects
          }
        }
        appendDecisionEvent(fork, {
          request: storedReq,
          actorKind: 'system',
          actorUserId: null,
          decisionCode: 'action_reconciled',
          action: summary.action,
          attemptId: activeOrLatestAction?.attemptId ?? null,
          linkedRunId: summary.runId,
        })
        await fork.flush()
        request.linkedRunId = storedReq.linkedRunId
        request.linkedRunStatus = storedReq.linkedRunStatus
        request.linkedRunAction = storedReq.linkedRunAction
        request.state = storedReq.state
        request.activeActionId = storedReq.activeActionId
        request.appliedDestructiveEffect = storedReq.appliedDestructiveEffect
        request.updatedAt = storedReq.updatedAt
      }
    }
    return summary
  }

  const service: PrivacyRequestService = {
    async getDataExitCapabilities(scope: DataExitSubjectScope): Promise<DataExitSubjectCapabilities> {
      const subjectService = getSubjectService()
      if (!subjectService) {
        return {
          available: false,
          actions: { export: false, anonymize: false, hard_delete: false },
          requireTwoPersonErasureApproval: false,
        }
      }
      return subjectService.getCapabilities(scope)
    },

    async createStaffRequest(input: CreateStaffPrivacyRequestInput) {
      assertActorScope(input.actor, { tenantId: input.tenantId, organizationId: input.organizationId })
      if (!input.subjectRef && !input.controllerReference) {
        throw new PrivacyRequestError('validation_failed', 'Provide a subject reference or controller reference.')
      }

      const now = new Date()
      let receivedAt = now
      if (input.receivedAt) {
        const parsed = new Date(input.receivedAt)
        if (Number.isNaN(parsed.getTime())) {
          throw new PrivacyRequestError('validation_failed', 'Invalid receivedAt timestamp.')
        }
        if (parsed.getTime() > now.getTime() + MAX_RECEIVED_AT_FUTURE_SKEW_MS) {
          throw new PrivacyRequestError('received_at_future')
        }
        receivedAt = parsed
      }

      const payloadHash = sha256Hex(
        JSON.stringify({
          requestedRight: input.requestedRight,
          organizationId: input.organizationId ?? null,
          subjectRef: input.subjectRef
            ? { kind: input.subjectRef.kind, id: input.subjectRef.id }
            : null,
          controllerReference: input.controllerReference ?? null,
          receivedAt: input.receivedAt ?? null,
        }),
      )

      const idempotencyActorKey =
        input.idempotencyActorKey ??
        `${input.source}:${input.recordedByUserId ?? input.actor.userId ?? 'anonymous'}`

      const result = await deps.em.transactional(async (tx) => {
        if (input.idempotencyKey) {
          await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [
            `privacy_intake:${input.tenantId}:${idempotencyActorKey}:${input.idempotencyKey}`,
          ])
          const existing = await findOneWithDecryption(
            tx,
            PrivacyRequest,
            {
              tenantId: input.tenantId,
              idempotencyActorKey,
              intakeIdempotencyKey: input.idempotencyKey,
              deletedAt: null,
            },
            undefined,
            { tenantId: input.tenantId, organizationId: input.organizationId ?? undefined },
          )
          if (existing) {
            if (existing.intakePayloadHash && existing.intakePayloadHash !== payloadHash) {
              throw new PrivacyRequestError('idempotency_conflict')
            }
            return { request: existing, created: false }
          }
        }

        const receipt = generateOpaqueReceipt()
        const ipRetentionDays = await resolveTenantDays(input.tenantId, 'ip_retention_days', resolveIpRetentionDays())
        const reviewTargetDays = await resolveTenantDays(input.tenantId, 'review_target_days', resolveReviewTargetDays(), 365)
        const request = tx.create(PrivacyRequest, {
          id: crypto.randomUUID(),
          receipt,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          requestedRight: input.requestedRight,
          source: input.source,
          requesterActorKind: input.subjectRef?.kind === 'customer_accounts:user' ? 'customer' : 'external',
          requesterActorId: null,
          recorderActorKind: input.recorderActorKind,
          recordedByUserId: input.recordedByUserId,
          approvedByUserId: input.approvedByUserId ?? null,
          identityAssuranceState: 'unverified',
          candidateSubject: input.subjectRef ?? null,
          verifiedSubject: null,
          controllerReference: input.controllerReference ?? null,
          sourceIp: input.sourceIp,
          sourceIpAttribution: input.sourceIpAttribution,
          sourceIpExpiresAt: input.sourceIp ? addDays(now, ipRetentionDays) : null,
          intakeIdempotencyKey: input.idempotencyKey ?? null,
          idempotencyActorKey: input.idempotencyKey ? idempotencyActorKey : null,
          intakePayloadHash: input.idempotencyKey ? payloadHash : null,
          state: 'received',
          appliedDestructiveEffect: false,
          receivedAt,
          reviewTargetAt: addDays(receivedAt, reviewTargetDays),
        })
        tx.persist(request)
        appendDecisionEvent(tx, {
          request,
          actorKind: input.source === 'mcp' ? 'mcp' : 'staff',
          actorUserId: input.recordedByUserId,
          decisionCode: 'request_received',
        })
        await tx.flush()
        return { request, created: true }
      })

      if (result.created) {
        await emitSafePrivacyEvent('privacy.request.received', result.request)
      }
      return result
    },

    async createPortalRemovalRequest(input: CreatePortalPrivacyRequestInput) {
      const now = new Date()
      const idempotencyActorKey = `portal:${input.customerUserId}`
      const payloadHash = sha256Hex(
        JSON.stringify({
          requestedRight: 'removal',
          organizationId: input.organizationId,
          customerUserId: input.customerUserId,
        }),
      )

      const result = await deps.em.transactional(async (tx) => {
        await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [
          `privacy_portal:${input.tenantId}:${input.organizationId}:${input.customerUserId}`,
        ])
        if (input.idempotencyKey) {
          const byKey = await findOneWithDecryption(
            tx,
            PrivacyRequest,
            {
              tenantId: input.tenantId,
              idempotencyActorKey,
              intakeIdempotencyKey: input.idempotencyKey,
              deletedAt: null,
            },
            undefined,
            { tenantId: input.tenantId, organizationId: input.organizationId },
          )
          if (byKey) {
            return { request: byKey, created: false }
          }
        }

        const existingOpen = await findOneWithDecryption(
          tx,
          PrivacyRequest,
          {
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            source: 'portal',
            requestedRight: 'removal',
            requesterActorId: input.customerUserId,
            state: { $ne: 'closed' },
            deletedAt: null,
          },
          { orderBy: { createdAt: 'desc' } },
          { tenantId: input.tenantId, organizationId: input.organizationId },
        )
        if (existingOpen) {
          return { request: existingOpen, created: false }
        }

        const receipt = generateOpaqueReceipt()
        const ipRetentionDays = await resolveTenantDays(input.tenantId, 'ip_retention_days', resolveIpRetentionDays())
        const reviewTargetDays = await resolveTenantDays(input.tenantId, 'review_target_days', resolveReviewTargetDays(), 365)
        const request = tx.create(PrivacyRequest, {
          id: crypto.randomUUID(),
          receipt,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          requestedRight: 'removal',
          source: 'portal',
          requesterActorKind: 'customer',
          requesterActorId: input.customerUserId,
          recorderActorKind: 'customer',
          recordedByUserId: input.customerUserId,
          identityAssuranceState: 'portal_authenticated',
          candidateSubject: {
            kind: 'customer_accounts:user',
            id: input.customerUserId,
            ...(input.maskedLabel ? { maskedLabel: sanitizeMaskedLabel(input.maskedLabel) } : {}),
          },
          verifiedSubject: null,
          controllerReference: null,
          sourceIp: input.sourceIp,
          sourceIpAttribution: input.sourceIpAttribution,
          sourceIpExpiresAt: input.sourceIp ? addDays(now, ipRetentionDays) : null,
          intakeIdempotencyKey: input.idempotencyKey ?? null,
          idempotencyActorKey: input.idempotencyKey ? idempotencyActorKey : null,
          intakePayloadHash: input.idempotencyKey ? payloadHash : null,
          state: 'received',
          appliedDestructiveEffect: false,
          receivedAt: now,
          reviewTargetAt: addDays(now, reviewTargetDays),
        })
        tx.persist(request)
        appendDecisionEvent(tx, {
          request,
          actorKind: 'customer',
          actorUserId: input.customerUserId,
          decisionCode: 'request_received',
        })
        await tx.flush()
        return { request, created: true }
      })

      if (result.created) {
        await emitSafePrivacyEvent('privacy.request.received', result.request)
      }
      return result
    },

    async listPortalRequests(scope) {
      return findWithDecryption(
        deps.em.fork(),
        PrivacyRequest,
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          source: 'portal',
          requesterActorId: scope.customerUserId,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'desc' }, limit: 20 },
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
      )
    },

    async getPortalRequestByReceipt(scope) {
      return findOneWithDecryption(
        deps.em.fork(),
        PrivacyRequest,
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          source: 'portal',
          requesterActorId: scope.customerUserId,
          receipt: scope.receipt,
          deletedAt: null,
        },
        undefined,
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
      )
    },

    async listStaffRequests(input: ListPrivacyRequestsInput) {
      const where: Record<string, unknown> = { deletedAt: null }
      if (!input.actor.isSuperAdmin || input.actor.isApiKey) {
        if (!input.actor.tenantId) {
          return { items: [], total: 0, page: input.page, pageSize: input.pageSize, totalPages: 0 }
        }
        where.tenantId = input.actor.tenantId
        if (input.actor.allowedOrganizationIds !== null) {
          if (input.actor.allowedOrganizationIds.length === 0) {
            return { items: [], total: 0, page: input.page, pageSize: input.pageSize, totalPages: 0 }
          }
          where.organizationId = { $in: [...input.actor.allowedOrganizationIds] }
        }
      }

      if (input.organizationId) {
        assertActorScope(input.actor, {
          tenantId: (where.tenantId as string | undefined) ?? input.actor.tenantId ?? '',
          organizationId: input.organizationId,
        })
        where.organizationId = input.organizationId
      }
      if (input.state) where.state = input.state
      if (input.right) where.requestedRight = input.right
      if (input.source) where.source = input.source
      if (input.receipt) {
        where.receipt = { $ilike: `%${input.receipt.replace(/[%_]/g, '')}%` }
      }
      if (input.receivedFrom || input.receivedTo) {
        const range: Record<string, Date> = {}
        if (input.receivedFrom) range.$gte = new Date(input.receivedFrom)
        if (input.receivedTo) range.$lte = new Date(input.receivedTo)
        where.receivedAt = range
      }

      const [rows, total] = await findAndCountWithDecryption(
        deps.em.fork(),
        PrivacyRequest,
        where,
        {
          orderBy: { createdAt: 'desc' },
          limit: input.pageSize,
          offset: (input.page - 1) * input.pageSize,
        },
        { tenantId: input.actor.isSuperAdmin ? undefined : (input.actor.tenantId ?? undefined) },
      )
      return {
        items: rows.map(serializeRequestListRow),
        total,
        page: input.page,
        pageSize: input.pageSize,
        totalPages: Math.ceil(total / input.pageSize),
      }
    },

    async getStaffRequestDetail(actor, requestId) {
      const em = deps.em.fork()
      const request = await loadScopedRequest(actor, requestId, em)
      const { actions, events } = await loadRequestBundle(em, request)
      const linkedRun = await syncRunProjection(actor, request, actions)
      return serializeRequestDetail(request, actions, events, linkedRun)
    },

    async getRestrictedEvidence(actor, requestId) {
      if (!actorHasFeature(actor, 'privacy.requests.evidence.view')) {
        throw new PrivacyRequestError('forbidden')
      }
      const em = deps.em.fork()
      const request = await loadScopedRequest(actor, requestId, em)
      appendDecisionEvent(em, {
        request,
        actorKind: 'staff',
        actorUserId: actor.isApiKey ? null : actor.userId,
        decisionCode: 'evidence_viewed',
      })
      await em.flush()
      return serializeRestrictedEvidence(request)
    },

    async resolveSubjectsForRequest(actor, requestId, identifiers) {
      if (!actorHasFeature(actor, 'privacy.requests.review')) {
        throw new PrivacyRequestError('forbidden')
      }
      const em = deps.em.fork()
      const request = await loadScopedRequest(actor, requestId, em)
      assertNotClosed(request)
      await assertNoLiveAction(em, request)
      const subjectService = getSubjectService()
      if (!subjectService) {
        throw new PrivacyRequestError('data_exit_unavailable')
      }
      return subjectService.resolveSubjects(actor, {
        scope: { tenantId: request.tenantId, organizationId: request.organizationId ?? null },
        identifiers,
      })
    },

    async verifySubject(input) {
      if (!actorHasFeature(input.actor, 'privacy.requests.review')) {
        throw new PrivacyRequestError('forbidden')
      }
      const subjectService = getSubjectService()
      if (!subjectService) {
        throw new PrivacyRequestError('data_exit_unavailable')
      }
      const now = new Date()
      const updated = await deps.em.transactional(async (tx) => {
        const request = await loadScopedRequest(input.actor, input.requestId, tx)
        assertNotClosed(request)
        await assertNoLiveAction(tx, request)
        assertOptimisticLock(request, input.expectedUpdatedAt)

        const sanitizedLabel = sanitizeMaskedLabel(input.subjectRef.maskedLabel)
        request.verifiedSubject = {
          kind: input.subjectRef.kind,
          id: input.subjectRef.id,
          ...(sanitizedLabel ? { maskedLabel: sanitizedLabel } : {}),
        }
        request.verificationMethod = input.verificationMethod
        request.verifiedByUserId = input.actor.isApiKey ? null : input.actor.userId
        request.verifiedAt = now
        request.identityAssuranceState = 'staff_verified'
        if (request.state === 'received' || request.state === 'attention_required') {
          request.state = 'in_review'
        }
        request.updatedAt = now

        // Invalidate any open unconsumed reviewed actions because verified subject/version changed.
        const openReviewed = await tx.find(PrivacyRequestAction, {
          requestId: request.id,
          tenantId: request.tenantId,
          confirmationState: 'reviewed',
        })
        for (const action of openReviewed) {
          action.confirmationState = 'superseded'
          action.reviewTokenHash = null
          action.planReference = null
          action.confirmationPhrase = null
          action.targetSubject = null
          action.updatedAt = now
        }

        appendDecisionEvent(tx, {
          request,
          actorKind: 'staff',
          actorUserId: input.actor.isApiKey ? null : input.actor.userId,
          decisionCode: 'subject_verified',
        })
        await tx.flush()
        return request
      })

      await emitSafePrivacyEvent('privacy.request.verified', updated)
      return service.getStaffRequestDetail(input.actor, updated.id)
    },

    async previewAction(input) {
      if (!actorHasFeature(input.actor, 'privacy.requests.execute')) {
        throw new PrivacyRequestError('forbidden')
      }
      if (!actorHasFeature(input.actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[input.action])) {
        throw new PrivacyRequestError('forbidden')
      }
      const em = deps.em.fork()
      const request = await loadScopedRequest(input.actor, input.requestId, em)
      assertNotClosed(request)
      await assertNoLiveAction(em, request)
      if (request.appliedDestructiveEffect) {
        throw new PrivacyRequestError('destructive_already_applied')
      }
      if (input.action === 'export') {
        await assertNoActiveUnexpiredExport(em, request)
      }
      if (!request.verifiedSubject) {
        throw new PrivacyRequestError('unverified_subject')
      }
      if (!isActionPermittedForRight(request.requestedRight, input.action)) {
        throw new PrivacyRequestError('action_not_allowed')
      }
      const subjectService = getSubjectService()
      if (!subjectService) {
        throw new PrivacyRequestError('data_exit_unavailable')
      }

      const preview = await subjectService.previewAction(input.actor, {
        scope: { tenantId: request.tenantId, organizationId: request.organizationId ?? null },
        action: input.action,
        subjects: [request.verifiedSubject],
      })

      appendDecisionEvent(em, {
        request,
        actorKind: 'staff',
        actorUserId: input.actor.isApiKey ? null : input.actor.userId,
        decisionCode: 'action_previewed',
        action: input.action,
      })
      await em.flush()
      return preview
    },

    async reviewAction(input) {
      if (!actorHasFeature(input.actor, 'privacy.requests.execute')) {
        throw new PrivacyRequestError('forbidden')
      }
      if (input.action && !actorHasFeature(input.actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[input.action])) {
        throw new PrivacyRequestError('forbidden')
      }
      const subjectService = getSubjectService()
      if (!subjectService) {
        throw new PrivacyRequestError('data_exit_unavailable')
      }

      const em = deps.em.fork()
      const requestSnapshot = await loadScopedRequest(input.actor, input.requestId, em)
      assertNotClosed(requestSnapshot)
      await assertNoLiveAction(em, requestSnapshot)
      if (requestSnapshot.appliedDestructiveEffect) {
        throw new PrivacyRequestError('destructive_already_applied')
      }
      if (!requestSnapshot.verifiedSubject) {
        throw new PrivacyRequestError('unverified_subject')
      }
      if (input.action && !isActionPermittedForRight(requestSnapshot.requestedRight, input.action)) {
        throw new PrivacyRequestError('action_not_allowed')
      }
      assertOptimisticLock(requestSnapshot, input.expectedUpdatedAt)

      // Validate caller's planReference against Data Exit (signature, expiry, scope, subject, action, and live digest).
      let preview: DataExitSubjectPreviewResult
      if (typeof subjectService.verifyPlanReference === 'function') {
        preview = await subjectService.verifyPlanReference(input.actor, {
          scope: { tenantId: requestSnapshot.tenantId, organizationId: requestSnapshot.organizationId ?? null },
          planReference: input.planReference,
          expectedAction: input.action,
          subjects: [requestSnapshot.verifiedSubject],
        })
      } else {
        if (!input.action) {
          throw new PrivacyRequestError('validation_failed', 'Action is required when plan verification is unavailable.')
        }
        preview = await subjectService.previewAction(input.actor, {
          scope: { tenantId: requestSnapshot.tenantId, organizationId: requestSnapshot.organizationId ?? null },
          action: input.action,
          subjects: [requestSnapshot.verifiedSubject],
        })
        if (preview.planReference && input.planReference !== preview.planReference) {
          throw new PrivacyRequestError('plan_mismatch', 'Plan reference does not match the current Data Exit preview.')
        }
      }

      const resolvedAction = preview.action
      if (!actorHasFeature(input.actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[resolvedAction])) {
        throw new PrivacyRequestError('forbidden')
      }
      if (!isActionPermittedForRight(requestSnapshot.requestedRight, resolvedAction)) {
        throw new PrivacyRequestError('action_not_allowed')
      }
      if (resolvedAction === 'export') {
        await assertNoActiveUnexpiredExport(em, requestSnapshot)
      }
      if (preview.blockers.length > 0) {
        throw new PrivacyRequestError('plan_blocked', 'Data Exit reported blockers for this action.', 422, {
          blockers: preview.blockers,
        })
      }

      const { translate } = await resolveTranslations()
      const phrase = resolveConfirmationPhrase(resolvedAction, translate)
      const reviewToken = crypto.randomBytes(32).toString('base64url')
      const reviewTokenHash = sha256Hex(reviewToken)
      const attemptId = crypto.randomUUID()
      const now = new Date()
      const previewExpMs = Date.parse(preview.expiresAt)
      const expiresAt = new Date(
        Number.isFinite(previewExpMs) && previewExpMs > now.getTime()
          ? previewExpMs
          : now.getTime() + DEFAULT_REVIEW_TTL_MS,
      )

      const created = await deps.em.transactional(async (tx) => {
        const request = await loadScopedRequest(input.actor, input.requestId, tx)
        assertNotClosed(request)
        await assertNoLiveAction(tx, request)
        if (request.appliedDestructiveEffect) {
          throw new PrivacyRequestError('destructive_already_applied')
        }
        if (resolvedAction === 'export') {
          await assertNoActiveUnexpiredExport(tx, request)
        }
        assertOptimisticLock(request, input.expectedUpdatedAt)
        if (!request.verifiedSubject) {
          throw new PrivacyRequestError('unverified_subject')
        }

        const actionRow = tx.create(PrivacyRequestAction, {
          id: crypto.randomUUID(),
          requestId: request.id,
          attemptId,
          tenantId: request.tenantId,
          organizationId: request.organizationId ?? null,
          actorUserId: input.actor.userId,
          actorIsApiKey: Boolean(input.actor.isApiKey),
          action: resolvedAction,
          targetSubject: request.verifiedSubject,
          requestVersion: request.updatedAt.toISOString(),
          planReference: preview.planReference,
          planDigest: preview.planDigest,
          reviewTokenHash,
          confirmationPhrase: phrase,
          requiresIndependentApproval: preview.requiresIndependentApproval,
          confirmationState: 'reviewed',
          expiresAt,
        })
        tx.persist(actionRow)
        appendDecisionEvent(tx, {
          request,
          actorKind: 'staff',
          actorUserId: input.actor.isApiKey ? null : input.actor.userId,
          decisionCode: 'action_reviewed',
          action: resolvedAction,
          attemptId,
        })
        await tx.flush()
        return {
          requestVersion: request.updatedAt.toISOString(),
          tenantId: request.tenantId,
          organizationId: request.organizationId ?? null,
        }
      })

      return {
        attemptId,
        reviewToken,
        phrase,
        expiresAt: expiresAt.toISOString(),
        requiresIndependentApproval: preview.requiresIndependentApproval,
        requestVersion: created.requestVersion,
        action: resolvedAction,
        tenantId: created.tenantId,
        organizationId: created.organizationId,
      }
    },

    async confirmAction(input) {
      if (!actorHasFeature(input.actor, 'privacy.requests.execute')) {
        throw new PrivacyRequestError('forbidden')
      }
      if (!isValidUuid(input.requestId)) {
        throw new PrivacyRequestError('not_found')
      }
      const tokenHash = sha256Hex(input.reviewToken)
      const now = new Date()
      let expiredActionToMarkId: string | null = null

      const claimed = await deps.em.transactional(async (tx) => {
        // Acquire advisory lock BEFORE loading request/action so concurrent retries serialize cleanly.
        await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [`privacy_confirm:${input.requestId}`])
        const request = await loadScopedRequest(input.actor, input.requestId, tx)
        const actionRow = await findOneWithDecryption(
          tx,
          PrivacyRequestAction,
          {
            requestId: request.id,
            tenantId: request.tenantId,
            reviewTokenHash: tokenHash,
          },
          undefined,
          { tenantId: request.tenantId, organizationId: request.organizationId ?? undefined },
        )
        if (!actionRow) {
          throw new PrivacyRequestError('review_token_invalid')
        }
        if (!actorHasFeature(input.actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[actionRow.action])) {
          throw new PrivacyRequestError('forbidden')
        }
        if (
          actionRow.actorUserId !== input.actor.userId ||
          Boolean(actionRow.actorIsApiKey) !== Boolean(input.actor.isApiKey)
        ) {
          throw new PrivacyRequestError('review_token_invalid', 'Confirmation token belongs to a different operator.')
        }
        if ((actionRow.organizationId ?? null) !== (request.organizationId ?? null)) {
          throw new PrivacyRequestError('plan_mismatch', 'Request scope changed since review.')
        }

        // Exact same-actor replay of an already accepted attempt returns the linked run / current state,
        // or re-surfaces the terminal error if pre-admission failed without creating a run.
        if (
          actionRow.consumedAt !== null &&
          actionRow.confirmationState !== 'reviewed' &&
          actionRow.confirmationState !== 'superseded'
        ) {
          if (!actionRow.confirmationPhrase || !matchesConfirmationPhrase(actionRow.confirmationPhrase, input.confirmation)) {
            throw new PrivacyRequestError('confirmation_phrase_mismatch')
          }
          if (
            !actionRow.linkedRunId &&
            (actionRow.confirmationState === 'refused' || actionRow.confirmationState === 'expired')
          ) {
            throw new PrivacyRequestError((actionRow.lastErrorCode as PrivacyErrorCode) || 'review_token_invalid')
          }
          return {
            actionId: actionRow.id,
            attemptId: actionRow.attemptId,
            runId: actionRow.linkedRunId ?? null,
            status: request.state,
            linkedRunStatus: actionRow.linkedRunStatus ?? null,
            replayed: true,
            tenantId: request.tenantId,
            organizationId: request.organizationId ?? null,
          }
        }

        if (actionRow.confirmationState !== 'reviewed') {
          throw new PrivacyRequestError('review_token_invalid')
        }
        if (actionRow.expiresAt.getTime() <= now.getTime()) {
          expiredActionToMarkId = actionRow.id
          return { expired: true as const }
        }
        assertNotClosed(request)
        await assertNoLiveAction(tx, request)
        if (request.appliedDestructiveEffect) {
          throw new PrivacyRequestError('destructive_already_applied')
        }
        if (actionRow.action === 'export') {
          await assertNoActiveUnexpiredExport(tx, request)
        }
        assertOptimisticLock(request, input.expectedUpdatedAt)
        if (actionRow.requestVersion !== request.updatedAt.toISOString()) {
          throw new PrivacyRequestError('review_token_invalid', 'Request changed after review confirmation.')
        }
        if (
          !request.verifiedSubject ||
          !actionRow.targetSubject ||
          request.verifiedSubject.kind !== actionRow.targetSubject.kind ||
          request.verifiedSubject.id !== actionRow.targetSubject.id
        ) {
          throw new PrivacyRequestError('plan_mismatch', 'Verified subject changed since review.')
        }
        if (!actionRow.confirmationPhrase || !matchesConfirmationPhrase(actionRow.confirmationPhrase, input.confirmation)) {
          throw new PrivacyRequestError('confirmation_phrase_mismatch')
        }

        const originKey = `privacy:${request.id}:${actionRow.attemptId}`
        actionRow.confirmationState = 'dispatching'
        actionRow.confirmedAt = now
        actionRow.consumedAt = now
        actionRow.dispatchOriginKey = originKey
        actionRow.updatedAt = now

        request.state = 'dispatching'
        request.activeActionId = actionRow.id
        request.linkedRunAction = actionRow.action
        request.updatedAt = now

        appendDecisionEvent(tx, {
          request,
          actorKind: 'staff',
          actorUserId: input.actor.isApiKey ? null : input.actor.userId,
          decisionCode: 'action_confirmed',
          action: actionRow.action,
          attemptId: actionRow.attemptId,
          transitionId: `confirm:${actionRow.attemptId}`,
        })
        await tx.flush()

        return {
          actionId: actionRow.id,
          attemptId: actionRow.attemptId,
          runId: null,
          status: request.state,
          linkedRunStatus: null,
          replayed: false,
          tenantId: request.tenantId,
          organizationId: request.organizationId ?? null,
        }
      })

      if ('expired' in claimed && claimed.expired) {
        if (expiredActionToMarkId) {
          const cleanupEm = deps.em.fork()
          const expAction = await cleanupEm.findOne(PrivacyRequestAction, { id: expiredActionToMarkId })
          if (expAction && expAction.confirmationState === 'reviewed') {
            expAction.confirmationState = 'expired'
            expAction.planReference = null
            expAction.targetSubject = null
            expAction.updatedAt = now
            await cleanupEm.flush()
          }
        }
        throw new PrivacyRequestError('review_token_expired')
      }

      if (claimed.replayed) {
        return {
          attemptId: claimed.attemptId,
          runId: claimed.runId,
          status: claimed.status,
          linkedRunStatus: claimed.linkedRunStatus,
          replayed: true,
          tenantId: claimed.tenantId,
          organizationId: claimed.organizationId,
        }
      }

      const freshReq = await deps.em.fork().findOne(PrivacyRequest, { id: input.requestId })
      if (freshReq) {
        await emitSafePrivacyEvent('privacy.request.action_confirmed', freshReq)
      }

      // Immediately attempt durable dispatch; queue worker fallback if dispatch stays pending.
      const dispatched = await service.dispatchActionById(claimed.actionId)
      if (dispatched.terminalErrorCode) {
        throw new PrivacyRequestError(
          dispatched.terminalErrorCode,
          dispatched.terminalErrorMessage ?? undefined,
        )
      }
      if (dispatched.status === 'dispatching' || (dispatched.status === 'attention_required' && !dispatched.runId)) {
        await enqueuePrivacyActionDispatch({
          actionId: claimed.actionId,
          requestId: input.requestId,
          tenantId: claimed.tenantId,
        })
      }

      const postReq = await deps.em.fork().findOne(PrivacyRequest, { id: input.requestId })
      return {
        attemptId: claimed.attemptId,
        runId: dispatched.runId,
        status: postReq?.state ?? dispatched.status,
        linkedRunStatus: postReq?.linkedRunStatus ?? null,
        replayed: false,
        tenantId: claimed.tenantId,
        organizationId: claimed.organizationId,
      }
    },

    async dispatchActionById(actionId: string) {
      const leaseId = crypto.randomUUID()
      const now = new Date()
      const leaseExpiresAt = new Date(now.getTime() + DEFAULT_DISPATCH_LEASE_MS)

      const claimed = await deps.em.transactional(async (tx) => {
        await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [`privacy_dispatch:${actionId}`])
        const action = await findOneWithDecryption(tx, PrivacyRequestAction, { id: actionId })
        if (!action) return null
        if (action.confirmationState !== 'dispatching' && action.confirmationState !== 'confirmed') {
          const req = await tx.findOne(PrivacyRequest, { id: action.requestId })
          return {
            alreadySettled: true as const,
            status: req?.state ?? 'in_review',
            runId: action.linkedRunId ?? null,
          }
        }
        if (action.leaseId && action.leaseExpiresAt && action.leaseExpiresAt.getTime() > now.getTime()) {
          const req = await tx.findOne(PrivacyRequest, { id: action.requestId })
          return {
            alreadySettled: true as const,
            status: req?.state ?? 'dispatching',
            runId: action.linkedRunId ?? null,
          }
        }
        const request = await findOneWithDecryption(tx, PrivacyRequest, { id: action.requestId, deletedAt: null }, undefined, {
          tenantId: action.tenantId,
          organizationId: action.organizationId ?? undefined,
        })
        if (!request) return null

        action.leaseId = leaseId
        action.leaseExpiresAt = leaseExpiresAt
        action.dispatchAttempts += 1
        action.updatedAt = now
        await tx.flush()
        return { alreadySettled: false as const, action, request }
      })

      if (!claimed) return { status: 'in_review', runId: null }
      if (claimed.alreadySettled) return { status: claimed.status, runId: claimed.runId }

      const { action, request } = claimed
      const originKey = action.dispatchOriginKey ?? `privacy:${request.id}:${action.attemptId}`
      const scope: DataExitSubjectScope = {
        tenantId: request.tenantId,
        organizationId: request.organizationId ?? null,
      }

      const failPreAdmission = async (
        newActionState: 'refused' | 'expired',
        errorCode: PrivacyErrorCode,
        errorMessage?: string,
      ): Promise<{
        status: PrivacyRequestState
        runId: null
        terminalErrorCode: PrivacyErrorCode
        terminalErrorMessage?: string | null
      }> => {
        await deps.em.transactional(async (tx) => {
          await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [`privacy_dispatch:${action.id}`])
          const storedAction = await tx.findOne(PrivacyRequestAction, { id: action.id })
          if (!storedAction || storedAction.leaseId !== leaseId) return
          const storedReq = await tx.findOne(PrivacyRequest, { id: request.id })
          storedAction.confirmationState = newActionState
          storedAction.lastErrorCode = errorCode
          storedAction.planReference = null
          storedAction.targetSubject = null
          storedAction.leaseId = null
          storedAction.leaseExpiresAt = null
          storedAction.updatedAt = new Date()
          if (storedReq && storedReq.state !== 'closed') {
            storedReq.state = 'in_review'
            storedReq.activeActionId = null
            storedReq.updatedAt = new Date()
            appendDecisionEvent(tx, {
              request: storedReq,
              actorKind: 'system',
              actorUserId: null,
              decisionCode: 'action_dispatch_failed',
              action: action.action,
              attemptId: action.attemptId,
            })
          }
          await tx.flush()
        })
        return {
          status: 'in_review',
          runId: null,
          terminalErrorCode: errorCode,
          terminalErrorMessage: errorMessage ?? null,
        }
      }

      const deferDispatch = async (errorCode: string): Promise<{ status: PrivacyRequestState; runId: null }> => {
        await deps.em.transactional(async (tx) => {
          await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [`privacy_dispatch:${action.id}`])
          const storedAction = await tx.findOne(PrivacyRequestAction, { id: action.id })
          if (!storedAction || storedAction.leaseId !== leaseId) return
          const storedReq = await tx.findOne(PrivacyRequest, { id: request.id })
          storedAction.lastErrorCode = errorCode
          storedAction.leaseId = null
          storedAction.leaseExpiresAt = null
          storedAction.updatedAt = new Date()
          if (storedReq && storedReq.state !== 'closed') {
            storedReq.state = 'attention_required'
            storedReq.updatedAt = new Date()
          }
          await tx.flush()
        })
        return { status: 'attention_required', runId: null }
      }

      const recordAdmitted = async (run: DataExitSubjectRunSummary): Promise<{ status: PrivacyRequestState; runId: string }> => {
        const nextReqState = mapRunStatusToRequestState(run)
        const nextActionState = mapRunStatusToActionState(run)
        const updatedReq = await deps.em.transactional(async (tx) => {
          await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [`privacy_dispatch:${action.id}`])
          const storedAction = await tx.findOne(PrivacyRequestAction, { id: action.id })
          if (!storedAction || storedAction.leaseId !== leaseId) return null
          const storedReq = await tx.findOne(PrivacyRequest, { id: request.id })
          storedAction.linkedRunId = run.runId
          storedAction.linkedRunStatus = run.status
          storedAction.confirmationState = nextActionState
          storedAction.appliedEffects = run.appliedEffects
          storedAction.planReference = null
          storedAction.lastErrorCode = null
          storedAction.leaseId = null
          storedAction.leaseExpiresAt = null
          storedAction.updatedAt = new Date()
          if (storedReq) {
            storedReq.linkedRunId = run.runId
            storedReq.linkedRunStatus = run.status
            storedReq.linkedRunAction = run.action
            if (storedReq.state !== 'closed') {
              storedReq.state = nextReqState
            }
            if (isDestructiveAction(run.action) && run.appliedEffects) {
              storedReq.appliedDestructiveEffect = true
            }
            if (nextActionState !== 'admitted') {
              storedReq.activeActionId = null
            }
            storedReq.updatedAt = new Date()
            appendDecisionEvent(tx, {
              request: storedReq,
              actorKind: 'system',
              actorUserId: null,
              decisionCode: 'action_admitted',
              action: run.action,
              attemptId: action.attemptId,
              linkedRunId: run.runId,
              transitionId: `admit:${action.attemptId}`,
            })
          }
          await tx.flush()
          return storedReq
        })
        if (updatedReq) {
          await emitSafePrivacyEvent('privacy.request.dispatched', updatedReq)
        }
        return { status: nextReqState, runId: run.runId }
      }

      const subjectService = getSubjectService()
      if (!subjectService) {
        return deferDispatch('data_exit_unavailable')
      }

      // Step 1 on retry: reconcile any already-admitted run for this origin key BEFORE checking expiry/revocation.
      // Always use a scoped service lookup actor so post-admission permission revocation never hides an admitted run.
      const reconcileActor: DataExitSubjectActor = {
        userId: null,
        tenantId: request.tenantId,
        organizationId: request.organizationId ?? null,
        isSuperAdmin: true,
        features: ['privacy.*', 'data_exit.*'],
        allowedOrganizationIds: null,
        isApiKey: false,
      }
      try {
        const existingRun = await subjectService.findRunByOriginKey(reconcileActor, scope, originKey)
        if (existingRun) {
          return recordAdmitted(existingRun)
        }
      } catch (error) {
        logger.warn('Origin-key reconciliation failed before admission', { err: error, actionId })
      }

      if (request.state === 'closed') {
        return failPreAdmission('refused', 'already_closed')
      }

      // Resolve current actor permissions/scope before first admission (worker never widens authority).
      const currentActor = await resolveActorCurrentAccess(deps.container, {
        userId: action.actorUserId ?? null,
        tenantId: request.tenantId,
        organizationId: request.organizationId ?? null,
        isApiKey: Boolean(action.actorIsApiKey),
        requiredFeatures: ['privacy.requests.execute', DATA_EXIT_ACTION_REQUIRED_FEATURE[action.action]],
      })

      // Step 2: check current actor authority before first admission.
      if (
        !currentActor ||
        !actorHasFeature(currentActor, 'privacy.requests.execute') ||
        !actorHasFeature(currentActor, DATA_EXIT_ACTION_REQUIRED_FEATURE[action.action])
      ) {
        return failPreAdmission('refused', 'forbidden')
      }
      try {
        assertActorScope(currentActor, scope)
      } catch {
        return failPreAdmission('refused', 'scope_forbidden')
      }

      // Step 3: check attempt expiry before first admission.
      if (action.expiresAt.getTime() <= Date.now()) {
        return failPreAdmission('expired', 'review_token_expired')
      }

      if (!action.targetSubject || !action.planReference) {
        return failPreAdmission('refused', 'plan_mismatch')
      }

      // Step 4: admit into Data Exit with idempotent originKey.
      try {
        const admitted = await subjectService.admitAction({
          actor: currentActor,
          scope,
          action: action.action,
          subjects: [action.targetSubject],
          planReference: action.planReference,
          planDigest: action.planDigest,
          originKey,
          originRef: {
            kind: 'privacy_request',
            requestId: request.id,
            attemptId: action.attemptId,
            receipt: request.receipt,
          },
        })
        return recordAdmitted(admitted.run)
      } catch (error) {
        if (error instanceof DataExitSubjectError) {
          if (error.code === 'run_limit') {
            return deferDispatch('run_limit')
          }
          if (error.code === 'plan_expired') {
            return failPreAdmission('expired', 'plan_expired', error.message)
          }
          if (
            error.code === 'plan_mismatch' ||
            error.code === 'invalid_plan' ||
            error.code === 'plan_blocked' ||
            error.code === 'forbidden' ||
            error.code === 'scope_forbidden' ||
            error.code === 'erasure_runner_unavailable'
          ) {
            return failPreAdmission('refused', mapDataExitErrorToPrivacyCode(error.code), error.message)
          }
        }
        logger.warn('Transient Data Exit dispatch error; will retry on sweep', { err: error, actionId })
        getTelemetryRuntime()?.reportError(error, { module: 'privacy', code: 'privacy.dispatch_transient_failed' })
        return deferDispatch('data_exit_unavailable')
      }
    },

    async recoverPendingDispatches() {
      const now = new Date()
      const pending = await deps.em.fork().find(
        PrivacyRequestAction,
        {
          confirmationState: { $in: ['confirmed', 'dispatching'] },
          $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
        },
        { orderBy: { createdAt: 'asc' }, limit: 50 },
      )
      let processed = 0
      for (const action of pending) {
        await service.dispatchActionById(action.id)
        processed += 1
      }
      return { processed }
    },

    async approveLinkedRun(input) {
      if (!actorHasFeature(input.actor, 'privacy.requests.view')) {
        throw new PrivacyRequestError('forbidden')
      }
      if (!actorHasFeature(input.actor, DATA_EXIT_ERASURE_APPROVE_FEATURE)) {
        throw new PrivacyRequestError('approval_forbidden')
      }
      const em = deps.em.fork()
      const request = await loadScopedRequest(input.actor, input.requestId, em)
      if (!request.linkedRunId || request.linkedRunId !== input.runId) {
        throw new PrivacyRequestError('approval_invalid', 'Referenced run does not belong to this privacy request.')
      }
      if (request.linkedRunAction && !actorHasFeature(input.actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[request.linkedRunAction])) {
        throw new PrivacyRequestError('approval_forbidden')
      }
      const subjectService = getSubjectService()
      if (!subjectService) {
        throw new PrivacyRequestError('data_exit_unavailable')
      }
      const approved = await subjectService.approveRun(input.actor, {
        scope: { tenantId: request.tenantId, organizationId: request.organizationId ?? null },
        runId: input.runId,
        approvalProof: input.approvalProof,
      })
      appendDecisionEvent(em, {
        request,
        actorKind: 'staff',
        actorUserId: input.actor.isApiKey ? null : input.actor.userId,
        decisionCode: 'action_approved',
        action: approved.action,
        linkedRunId: approved.runId,
      })
      await em.flush()
      return service.getStaffRequestDetail(input.actor, request.id)
    },

    async retryLinkedRun(input) {
      if (!actorHasFeature(input.actor, 'privacy.requests.execute')) {
        throw new PrivacyRequestError('forbidden')
      }
      const em = deps.em.fork()
      const request = await loadScopedRequest(input.actor, input.requestId, em)
      assertNotClosed(request)
      if (!request.linkedRunId) {
        throw new PrivacyRequestError('retry_unavailable', 'No incomplete run is linked to this request.')
      }
      if (input.runId && input.runId !== request.linkedRunId) {
        throw new PrivacyRequestError('retry_unavailable', 'Referenced run does not belong to this privacy request.')
      }
      if (request.linkedRunStatus !== 'incomplete') {
        throw new PrivacyRequestError('retry_unavailable', 'Only incomplete linked runs can be retried.')
      }
      if (request.linkedRunAction && !actorHasFeature(input.actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[request.linkedRunAction])) {
        throw new PrivacyRequestError('forbidden')
      }
      const subjectService = getSubjectService()
      if (!subjectService) {
        throw new PrivacyRequestError('data_exit_unavailable')
      }
      const retried = await subjectService.retryRun(input.actor, {
        scope: { tenantId: request.tenantId, organizationId: request.organizationId ?? null },
        runId: request.linkedRunId,
      })
      appendDecisionEvent(em, {
        request,
        actorKind: 'staff',
        actorUserId: input.actor.isApiKey ? null : input.actor.userId,
        decisionCode: 'action_retried',
        action: retried.action,
        linkedRunId: retried.runId,
      })
      await em.flush()
      return service.getStaffRequestDetail(input.actor, request.id)
    },

    async closeRequest(input) {
      if (!actorHasFeature(input.actor, 'privacy.requests.review')) {
        throw new PrivacyRequestError('forbidden')
      }
      const now = new Date()

      // Verify optimistic lock BEFORE any run projection read/write so status reconciliation cannot cause a spurious 409.
      const preCheckEm = deps.em.fork()
      const preRequest = await loadScopedRequest(input.actor, input.requestId, preCheckEm)
      assertNotClosed(preRequest)
      assertOptimisticLock(preRequest, input.expectedUpdatedAt)

      // Read live runner state without bumping request.updatedAt before our transaction commits.
      const subjectService = getSubjectService()
      let liveRunSummary: DataExitSubjectRunSummary | null = null
      if (subjectService && preRequest.linkedRunId) {
        try {
          liveRunSummary = await subjectService.getRunStatus(
            input.actor,
            { tenantId: preRequest.tenantId, organizationId: preRequest.organizationId ?? null },
            preRequest.linkedRunId,
          )
        } catch (error) {
          logger.warn('Failed to inspect live run status before closing request', { err: error, requestId: preRequest.id })
        }
      }

      const closed = await deps.em.transactional(async (tx) => {
        const request = await loadScopedRequest(input.actor, input.requestId, tx)
        assertNotClosed(request)
        assertOptimisticLock(request, input.expectedUpdatedAt)

        const actions = await tx.find(
          PrivacyRequestAction,
          { requestId: request.id, tenantId: request.tenantId },
          { orderBy: { createdAt: 'desc' } },
        )
        const latestLinkedAction = request.linkedRunId
          ? (actions.find((entry) => entry.linkedRunId === request.linkedRunId) ?? null)
          : null
        const effectiveRunStatus = liveRunSummary?.status ?? request.linkedRunStatus
        const effectiveAppliedEffects = Boolean(liveRunSummary?.appliedEffects) || Boolean(latestLinkedAction?.appliedEffects)
        const hasLiveAction = actions.some((entry) => PRIVACY_LIVE_ACTION_STATES.includes(entry.confirmationState))

        if (input.disposition === 'delivery_expired') {
          const isCompletedExport =
            request.linkedRunAction === 'export' &&
            (effectiveRunStatus === 'completed' || effectiveRunStatus === 'expired') &&
            !request.responseRecordedAt &&
            !latestLinkedAction?.deliveryExpiredAt
          const archiveExpired =
            Boolean(liveRunSummary?.archiveExpired) || effectiveRunStatus === 'expired'
          if (!isCompletedExport || !archiveExpired) {
            throw new PrivacyRequestError('delivery_not_expired')
          }
          if (latestLinkedAction) {
            if (PRIVACY_LIVE_ACTION_STATES.includes(latestLinkedAction.confirmationState)) {
              latestLinkedAction.confirmationState = effectiveRunStatus === 'expired' ? 'expired' : 'completed'
            }
            latestLinkedAction.deliveryExpiredAt = now
            latestLinkedAction.updatedAt = now
          }
          request.state = 'in_review'
          request.activeActionId = null
          request.updatedAt = now
          appendDecisionEvent(tx, {
            request,
            actorKind: 'staff',
            actorUserId: input.actor.isApiKey ? null : input.actor.userId,
            decisionCode: 'export_delivery_expired',
            action: 'export',
            attemptId: latestLinkedAction?.attemptId ?? null,
            linkedRunId: request.linkedRunId ?? null,
            disposition: 'delivery_expired',
          })
          await tx.flush()
          return { request, isClosed: false }
        }

        if (input.disposition === 'response_sent') {
          if (
            effectiveRunStatus !== 'completed' ||
            Boolean(latestLinkedAction?.deliveryExpiredAt) ||
            Boolean(liveRunSummary?.archiveExpired)
          ) {
            throw new PrivacyRequestError('response_requires_completed_run')
          }
          request.responseRecordedAt = now
        } else if (PRIVACY_NON_RUN_DISPOSITIONS.includes(input.disposition)) {
          const hasUnexpiredCompletedExport =
            request.linkedRunAction === 'export' &&
            effectiveRunStatus === 'completed' &&
            !latestLinkedAction?.deliveryExpiredAt
          const hasNonExportAppliedEffects =
            request.linkedRunAction !== 'export' && effectiveAppliedEffects
          const hasBlockingRun =
            PRIVACY_FROZEN_STATES.includes(request.state) ||
            hasLiveAction ||
            effectiveRunStatus === 'incomplete' ||
            effectiveRunStatus === 'running' ||
            effectiveRunStatus === 'queued' ||
            effectiveRunStatus === 'scheduled' ||
            effectiveRunStatus === 'pending_approval' ||
            request.appliedDestructiveEffect ||
            hasNonExportAppliedEffects ||
            hasUnexpiredCompletedExport
          if (hasBlockingRun) {
            throw new PrivacyRequestError('cannot_close_active_run')
          }
        }

        const caseRetentionDays = await resolveTenantDays(request.tenantId, 'case_retention_days', resolveCaseRetentionDays())
        request.state = 'closed'
        request.disposition = input.disposition
        request.closedByUserId = input.actor.isApiKey ? null : input.actor.userId
        request.closedAt = now
        request.activeActionId = null
        request.retentionExpiresAt = addDays(now, caseRetentionDays)

        // Invalidate & scrub any open unconsumed reviewed actions on closure.
        for (const action of actions) {
          if (action.confirmationState === 'reviewed') {
            action.confirmationState = 'expired'
            action.reviewTokenHash = null
            action.planReference = null
            action.confirmationPhrase = null
            action.targetSubject = null
            action.updatedAt = now
          }
        }

        // Scrub intake IP and unverified candidate evidence on closure; retain minimized accountability state.
        if (request.sourceIp) {
          request.sourceIp = null
          request.sourceIpAttribution = 'scrubbed'
          request.sourceIpScrubbedAt = now
        }
        request.candidateSubject = null
        request.evidenceScrubbedAt = now
        request.updatedAt = now

        appendDecisionEvent(tx, {
          request,
          actorKind: 'staff',
          actorUserId: input.actor.isApiKey ? null : input.actor.userId,
          decisionCode: 'request_closed',
          linkedRunId: request.linkedRunId ?? null,
          disposition: input.disposition,
        })
        await tx.flush()
        return { request, isClosed: true }
      })

      if (closed.isClosed) {
        await emitSafePrivacyEvent('privacy.request.closed', closed.request)
      }
      return service.getStaffRequestDetail(input.actor, closed.request.id)
    },

    async runRetentionSweep(now: Date = new Date()) {
      let scrubbedIps = 0
      let scrubbedActions = 0
      let scrubbedCases = 0

      await deps.em.transactional(async (tx) => {
        // 1. Scrub expired source IPs even on open cases.
        const expiredIpRows = await tx.find(
          PrivacyRequest,
          {
            sourceIpScrubbedAt: null,
            sourceIpExpiresAt: { $lte: now },
            deletedAt: null,
          },
          { limit: 200 },
        )
        for (const row of expiredIpRows) {
          row.sourceIp = null
          row.sourceIpAttribution = 'scrubbed'
          row.sourceIpScrubbedAt = now
          row.updatedAt = now
          appendDecisionEvent(tx, {
            request: row,
            actorKind: 'system',
            actorUserId: null,
            decisionCode: 'evidence_scrubbed',
          })
          scrubbedIps += 1
        }

        // 2. Scrub expired unconsumed reviewed action tokens, plan references, and target subjects.
        const expiredActions = await tx.find(
          PrivacyRequestAction,
          {
            confirmationState: 'reviewed',
            expiresAt: { $lte: now },
          },
          { limit: 200 },
        )
        for (const action of expiredActions) {
          action.confirmationState = 'expired'
          action.reviewTokenHash = null
          action.planReference = null
          action.confirmationPhrase = null
          action.targetSubject = null
          action.updatedAt = now
          scrubbedActions += 1
        }

        // 3. Scrub unneeded subject links on closed requests past retention window while keeping accountability record.
        const expiredClosed = await tx.find(
          PrivacyRequest,
          {
            state: 'closed',
            retentionExpiresAt: { $lte: now },
            deletedAt: null,
            $or: [
              { verifiedSubject: { $ne: null } },
              { controllerReference: { $ne: null } },
              { requesterActorId: { $ne: null } },
            ],
          },
          { limit: 200 },
        )
        for (const row of expiredClosed) {
          row.candidateSubject = null
          row.verifiedSubject = null
          row.controllerReference = null
          row.requesterActorId = null
          row.sourceIp = null
          row.sourceIpAttribution = 'scrubbed'
          row.sourceIpScrubbedAt = row.sourceIpScrubbedAt ?? now
          row.evidenceScrubbedAt = now
          row.updatedAt = now
          const linkedActions = await tx.find(PrivacyRequestAction, { requestId: row.id, tenantId: row.tenantId })
          for (const linkedAction of linkedActions) {
            if (linkedAction.targetSubject || linkedAction.planReference) {
              linkedAction.targetSubject = null
              linkedAction.planReference = null
              linkedAction.updatedAt = now
            }
          }
          appendDecisionEvent(tx, {
            request: row,
            actorKind: 'system',
            actorUserId: null,
            decisionCode: 'evidence_scrubbed',
          })
          scrubbedCases += 1
        }

        await tx.flush()
      })

      return { scrubbedIps, scrubbedActions, scrubbedCases }
    },
  }

  return service
}
