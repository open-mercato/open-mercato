import crypto from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyEraseBlocker,
  PrivacyEraseMode,
  PrivacyHardDeletePolicy,
  PrivacyIdentifier,
  PrivacyScope,
  PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  DataExitRun,
  type DataExitErasureReport,
  type DataExitSubjectRequest,
} from '../data/entities'
import type { DataExitSubjectOriginRef } from '../../../lib/data-exit-subject-contract'
import { emitDataExitEvent } from '../events'
import { isTwoPersonErasureApprovalRequired } from './erasureApprovalPolicy'
import { requiredFeaturesForErasureMode, requiredFeaturesForRun } from './erasureFeatures'
import {
  DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
  DATA_EXIT_ERASURE_APPROVAL_TTL_MS,
  DATA_EXIT_ERASURE_PLAN_TTL_MS,
  isErasureRunKind,
  type DataExitErasureReasonCode,
  type DataExitErasureRejectReason,
} from './constants'
import { enqueueDataExitRun } from './runService'
import {
  approveErasureRun,
  createErasureRunRecord,
  createOrFindErasureRunRecord,
  createRunRecord,
  rejectErasureRun,
  retryErasureRun,
} from './runStore'
import { recordSubjectDsrAction, recordSubjectErasureDsrAction } from './subjectAudit'
import {
  buildCoverageUnknownBlockers,
  canonicalJson,
  createPlanHashToken,
  previewBatchSubjectErasure,
  previewSubjectErasure,
  sha256Hex,
  subjectKeyOf,
  verifyPlanHashToken,
  type BatchSubjectErasurePreviewResult,
  type ErasureTargetInput,
  type SubjectErasurePreviewResult,
} from './subjectErasurePlanner'
import { estimateSubjects, type SubjectEstimateResult } from './subjectEstimator'
import { maskEmail, maskGeneric } from './subjectMasking'
import { assertKnownSubjectKinds, buildSubjectPrivacyRegistry, type SubjectPrivacyRegistry } from './subjectRegistry'
import { resolveSubjects, type ResolveSubjectsResult } from './subjectResolver'
import { assertOperatorCanEraseAuthUserTargets } from './subjectErasureUserGuard'
import { DataExitError } from './tableJsonExporter'

export type DataExitSubjectOperator = {
  actorUserId: string
  isApiKey?: boolean
  apiKeyOwnerUserId?: string | null
  actorTenantId?: string | null
  actorOrganizationId?: string | null
  allowedOrganizationIds?: readonly string[] | null
  tenantId: string
  organizationId: string | null
  via: 'ui' | 'api' | 'cli'
}

const API_KEY_SUBJECT_PREFIX = 'api_key:'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isApiKeySubject(value: string): boolean {
  return value.trim().toLowerCase().startsWith(API_KEY_SUBJECT_PREFIX)
}

function isApiKeyOperator(operator: Pick<DataExitSubjectOperator, 'actorUserId' | 'isApiKey'>): boolean {
  return operator.isApiKey === true || isApiKeySubject(operator.actorUserId)
}

async function resolveRequesterUserId(
  em: EntityManager,
  operator: Pick<DataExitSubjectOperator, 'actorUserId' | 'isApiKey' | 'apiKeyOwnerUserId' | 'tenantId'>,
): Promise<string | null> {
  if (!isApiKeyOperator(operator)) {
    const actorId = operator.actorUserId.trim()
    return actorId.length > 0 ? actorId : null
  }
  if (operator.apiKeyOwnerUserId !== undefined) {
    const owner = typeof operator.apiKeyOwnerUserId === 'string' ? operator.apiKeyOwnerUserId.trim() : ''
    return owner.length > 0 && !isApiKeySubject(owner) ? owner : null
  }
  const trimmedActor = operator.actorUserId.trim()
  const rawKeyId = isApiKeySubject(trimmedActor)
    ? trimmedActor.slice(API_KEY_SUBJECT_PREFIX.length).trim()
    : ''
  if (!UUID_RE.test(rawKeyId) || typeof em?.fork !== 'function') return null
  try {
    const forked = em.fork()
    const connection = typeof forked?.getConnection === 'function' ? forked.getConnection() : null
    if (!connection || typeof connection.execute !== 'function') return null
    const rows = (await connection.execute(
      'select session_user_id as "sessionUserId", session_token_hash as "sessionTokenHash", session_token as "sessionToken", session_secret_encrypted as "sessionSecretEncrypted", opencode_session_id as "opencodeSessionId", created_by as "createdBy", tenant_id as "tenantId" from api_keys where id = ? and deleted_at is null limit 1',
      [rawKeyId],
    )) as Array<{
      sessionUserId?: string | null
      sessionTokenHash?: string | null
      sessionToken?: string | null
      sessionSecretEncrypted?: string | null
      opencodeSessionId?: string | null
      createdBy?: string | null
      tenantId?: string | null
    }>
    const row = rows[0]
    if (!row || row.tenantId !== operator.tenantId) return null
    const isSessionBound =
      Boolean(row.sessionTokenHash) ||
      Boolean(row.sessionToken) ||
      Boolean(row.sessionSecretEncrypted) ||
      Boolean(row.opencodeSessionId)
    const rawOwner = isSessionBound ? row.sessionUserId : (row.sessionUserId ?? row.createdBy)
    const owner = typeof rawOwner === 'string' ? rawOwner.trim() : ''
    return owner.length > 0 && !isApiKeySubject(owner) ? owner : null
  } catch (error) {
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'data_exit',
        code: 'data_exit.api_key_owner_lookup_failed',
      })
    } catch {
      // Never let telemetry failures abort erasure submission
    }
    return null
  }
}

export class ErasureBlockedError extends DataExitError {
  readonly blockers: PrivacyEraseBlocker[]
  constructor(blockers: PrivacyEraseBlocker[], message?: string) {
    super('blocked', message ?? 'Erasure request is blocked')
    this.blockers = blockers
  }
}

export type SubmitErasureResult = {
  runId: string
  status: 'queued' | 'pending_approval'
  approvalExpiresAt: string | null
  progressJobId: string | null
  created?: boolean
}

export type BatchSubmitItemOutcome =
  | { subject: PrivacySubject; status: 'queued' | 'pending_approval'; runId: string; approvalExpiresAt: string | null }
  | { subject: PrivacySubject; status: 'skipped'; code: string; blockers?: PrivacyEraseBlocker[] }

export type BatchSubmitErasureResult = {
  queuedCount: number
  pendingApprovalCount: number
  skippedCount: number
  items: BatchSubmitItemOutcome[]
}

export type DataExitSubjectErasureServiceDeps = {
  container: AwilixContainer
  em: EntityManager
  registry?: SubjectPrivacyRegistry
  enqueue?: (runId: string) => Promise<void>
  now?: () => Date
  secret?: string
}

function sanitizeMaskedLabel(label?: string): string | undefined {
  if (!label) return undefined
  const redactedEmails = label.replace(
    /[^\s@()<>]+@[^\s@()<>]+\.[^\s@()<>]+/g,
    (match) => (match.includes('*') ? match : maskEmail(match)),
  )
  return redactedEmails.includes('*') ? redactedEmails : maskGeneric(redactedEmails)
}

function toStoredSubjectRequest(
  target: {
    subjects?: Array<PrivacySubject & { maskedLabel?: string }>
    verifiedIdentifiers?: PrivacyIdentifier[]
  },
  operator: Pick<DataExitSubjectOperator, 'actorUserId' | 'isApiKey'>,
): DataExitSubjectRequest {
  const actorId = operator.actorUserId.trim()
  return {
    subjects: (target.subjects ?? []).map((entry) => {
      const safeLabel = sanitizeMaskedLabel(entry.maskedLabel)
      return safeLabel ? { kind: entry.kind, id: entry.id, maskedLabel: safeLabel } : { kind: entry.kind, id: entry.id }
    }),
    ...(target.verifiedIdentifiers && target.verifiedIdentifiers.length > 0
      ? { identifiers: target.verifiedIdentifiers }
      : {}),
    submittedByActorId: actorId.length > 0 ? actorId : null,
    submittedByIsApiKey: isApiKeyOperator(operator),
  }
}

export function createDataExitSubjectErasureService(deps: DataExitSubjectErasureServiceDeps) {
  const nowFn = deps.now ?? (() => new Date())
  const enqueue = deps.enqueue ?? ((runId: string) => enqueueDataExitRun(runId))
  const getRegistry = () =>
    deps.registry ??
    buildSubjectPrivacyRegistry(undefined, undefined, {
      orm: deps.em,
      container: deps.container,
      requireOrmMetadata: true,
    })

  const scopeOf = (operator: DataExitSubjectOperator): PrivacyScope => ({
    tenantId: operator.tenantId,
    ...(operator.organizationId ? { organizationId: operator.organizationId } : {}),
  })

  const loadDecryptedRunSubjectRequest = async (run: DataExitRun): Promise<DataExitSubjectRequest | null | undefined> => {
    const forked = typeof deps.em?.fork === 'function' ? deps.em.fork() : null
    if (!forked || typeof forked.findOne !== 'function') return run.subjectRequest
    const decrypted = await findOneWithDecryption(
      forked,
      DataExitRun,
      { id: run.id },
      undefined,
      { tenantId: run.tenantId, organizationId: run.organizationId ?? undefined },
    )
    return decrypted?.subjectRequest ?? run.subjectRequest
  }

  return {
    async resolve(
      operator: DataExitSubjectOperator,
      input: { identifiers: PrivacyIdentifier[] },
    ): Promise<ResolveSubjectsResult> {
      const registry = getRegistry()
      const result = await resolveSubjects(
        { container: deps.container, registry },
        { scope: scopeOf(operator), identifiers: input.identifiers },
      )
      await recordSubjectDsrAction(deps.container, {
        action: 'resolve',
        tenantId: operator.tenantId,
        organizationId: operator.organizationId,
        actorUserId: operator.isApiKey ? null : operator.actorUserId,
        identifierKinds: input.identifiers.map((e) => e.kind),
        subjectCount: result.subjects.length,
        scanIncomplete: result.scanIncomplete,
      })
      return result
    },

    async previewErasure(
      operator: DataExitSubjectOperator,
      input: {
        mode: PrivacyEraseMode
        hardDeletePolicy?: PrivacyHardDeletePolicy
        target: ErasureTargetInput
      },
    ): Promise<SubjectErasurePreviewResult> {
      const registry = getRegistry()
      const policy: PrivacyHardDeletePolicy = input.hardDeletePolicy ?? 'strict'
      await assertOperatorCanEraseAuthUserTargets({
        container: deps.container,
        em: deps.em,
        operator,
        subjects: input.target.subjects,
        identifiers: input.target.verifiedIdentifiers,
        requiredFeatures: requiredFeaturesForErasureMode(input.mode, policy),
      })
      const preview = await previewSubjectErasure(
        { container: deps.container, registry, now: nowFn, secret: deps.secret },
        {
          scope: scopeOf(operator),
          actorUserId: operator.actorUserId,
          mode: input.mode,
          hardDeletePolicy: policy,
          target: input.target,
          purpose: 'submit',
        },
      )
      await recordSubjectErasureDsrAction(deps.container, {
        action: 'preview',
        tenantId: operator.tenantId,
        organizationId: operator.organizationId,
        actorUserId: operator.isApiKey ? null : operator.actorUserId,
        mode: input.mode,
        policy,
        via: operator.via,
        identifierKinds: (input.target.verifiedIdentifiers ?? []).map((e) => e.kind),
        subjectCount: input.target.subjects?.length ?? 0,
        deleted: preview.totals.deleted,
        anonymized: preview.totals.anonymized,
        retained: preview.totals.retained,
        blockerCount: preview.blockers.length,
      })
      return preview
    },

    async submitErasure(
      operator: DataExitSubjectOperator,
      input: {
        mode: PrivacyEraseMode
        hardDeletePolicy?: PrivacyHardDeletePolicy
        target: {
          subjects?: Array<PrivacySubject & { maskedLabel?: string }>
          verifiedIdentifiers?: PrivacyIdentifier[]
        }
        planHash: string
        confirmationText: string
        reasonCode?: DataExitErasureReasonCode | null
        ticketRef?: string | null
      },
      origin?: { key: string; ref: DataExitSubjectOriginRef },
    ): Promise<SubmitErasureResult> {
      const now = nowFn()
      const registry = getRegistry()
      const policy: PrivacyHardDeletePolicy = input.hardDeletePolicy ?? 'strict'

      await assertOperatorCanEraseAuthUserTargets({
        container: deps.container,
        em: deps.em,
        operator,
        subjects: input.target.subjects,
        identifiers: input.target.verifiedIdentifiers,
        requiredFeatures: requiredFeaturesForErasureMode(input.mode, policy),
      })

      const freshPreview = await previewSubjectErasure(
        { container: deps.container, registry, now: () => now, secret: deps.secret },
        {
          scope: scopeOf(operator),
          actorUserId: operator.actorUserId,
          mode: input.mode,
          hardDeletePolicy: policy,
          target: input.target,
          purpose: 'submit',
        },
      )

      const verified = verifyPlanHashToken(
        input.planHash,
        {
          purpose: 'submit',
          tenantId: operator.tenantId,
          organizationId: operator.organizationId,
          actorUserId: operator.actorUserId,
          mode: input.mode,
          hardDeletePolicy: policy,
          digest: freshPreview.planDigest,
          subjectKeys: freshPreview.subjectKeys,
        },
        { now, secret: deps.secret },
      )
      if (!verified.ok) {
        throw new DataExitError('plan_stale', 'Erasure preview expired or changed; run a fresh preview.')
      }

      if (!freshPreview.canApply) {
        throw new ErasureBlockedError(freshPreview.blockers)
      }

      if (input.confirmationText.trim() !== freshPreview.confirmationPhrase) {
        throw new DataExitError('confirmation_mismatch', 'Confirmation phrase does not match.')
      }

      const requiresApproval = await isTwoPersonErasureApprovalRequired(deps.container, operator.tenantId)
      const approvalExpiresAt = requiresApproval
        ? new Date(now.getTime() + DATA_EXIT_ERASURE_APPROVAL_TTL_MS)
        : null
      const requestedByUserId = await resolveRequesterUserId(deps.em, operator)

      const runInput = {
        tenantId: operator.tenantId,
        organizationId: operator.organizationId,
        mode: input.mode,
        erasurePolicy: policy,
        subjectRequest: toStoredSubjectRequest(input.target, operator),
        subjectKeys: freshPreview.subjectKeys,
        planHash: freshPreview.planDigest,
        reasonCode: input.reasonCode ?? 'dsr_art17_request',
        ticketRef: input.ticketRef ?? null,
        requestedByUserId,
        requiresApproval,
        approvalExpiresAt,
        now,
      }
      const { run, created } = origin
        ? await createOrFindErasureRunRecord(deps.em, { ...runInput, originKey: origin.key, originRef: origin.ref })
        : { run: await createErasureRunRecord(deps.em, runInput), created: true }

      if (created) {
        await recordSubjectErasureDsrAction(deps.container, {
          action: 'requested',
          tenantId: operator.tenantId,
          organizationId: operator.organizationId,
          actorUserId: requestedByUserId,
          resourceId: run.id,
          mode: input.mode,
          policy,
          via: operator.via,
          identifierKinds: (input.target.verifiedIdentifiers ?? []).map((e) => e.kind),
          subjectCount: input.target.subjects?.length ?? 0,
          deleted: freshPreview.totals.deleted,
          anonymized: freshPreview.totals.anonymized,
          retained: freshPreview.totals.retained,
          blockerCount: 0,
        })

        await emitDataExitEvent(
          'data_exit.subject_erasure.requested',
          {
            runId: run.id,
            tenantId: run.tenantId,
            organizationId: run.organizationId ?? null,
            mode: input.mode,
            policy,
            subjectCount: input.target.subjects?.length ?? 0,
            requiresApproval,
          },
          { persistent: true, tenantId: run.tenantId, organizationId: run.organizationId ?? null },
        ).catch((error: unknown) => {
          getTelemetryRuntime()?.reportError(error, {
            module: 'data_exit',
            code: 'data_exit.erasure_requested_event_failed',
          })
        })

      }
      if (run.status === 'queued') {
        await enqueue(run.id)
      }

      return {
        runId: run.id,
        status: requiresApproval ? 'pending_approval' : 'queued',
        approvalExpiresAt: approvalExpiresAt ? approvalExpiresAt.toISOString() : null,
        progressJobId: run.progressJobId ?? null,
        ...(origin ? { created } : {}),
      }
    },

    async previewBatchErasure(
      operator: DataExitSubjectOperator,
      input: {
        mode: PrivacyEraseMode
        hardDeletePolicy?: PrivacyHardDeletePolicy
        subjects: PrivacySubject[]
      },
    ): Promise<BatchSubjectErasurePreviewResult> {
      const registry = getRegistry()
      const policy: PrivacyHardDeletePolicy = input.hardDeletePolicy ?? 'strict'
      await assertOperatorCanEraseAuthUserTargets({
        container: deps.container,
        em: deps.em,
        operator,
        subjects: input.subjects,
        requiredFeatures: requiredFeaturesForErasureMode(input.mode, policy),
      })
      return previewBatchSubjectErasure(
        { container: deps.container, registry, now: nowFn, secret: deps.secret },
        {
          scope: scopeOf(operator),
          actorUserId: operator.actorUserId,
          mode: input.mode,
          hardDeletePolicy: policy,
          subjects: input.subjects,
        },
      )
    },

    async submitBatchErasure(
      operator: DataExitSubjectOperator,
      input: {
        mode: PrivacyEraseMode
        hardDeletePolicy?: PrivacyHardDeletePolicy
        subjects: Array<PrivacySubject & { maskedLabel?: string }>
        planHash: string
        confirmationText: string
        reasonCode?: DataExitErasureReasonCode | null
        ticketRef?: string | null
      },
    ): Promise<BatchSubmitErasureResult> {
      const now = nowFn()
      const registry = getRegistry()
      assertKnownSubjectKinds(registry, input.subjects)
      const policy: PrivacyHardDeletePolicy = input.hardDeletePolicy ?? 'strict'

      await assertOperatorCanEraseAuthUserTargets({
        container: deps.container,
        em: deps.em,
        operator,
        subjects: input.subjects,
        requiredFeatures: requiredFeaturesForErasureMode(input.mode, policy),
      })

      const verified = verifyPlanHashToken(
        input.planHash,
        {
          purpose: 'batch',
          tenantId: operator.tenantId,
          organizationId: operator.organizationId,
          actorUserId: operator.actorUserId,
          mode: input.mode,
          hardDeletePolicy: policy,
        },
        { now, secret: deps.secret },
      )
      if (!verified.ok || !verified.payload.batchItems) {
        throw new DataExitError('plan_stale', 'Batch erasure preview expired or changed.')
      }

      const confirmedByKey = new Map(
        verified.payload.batchItems.map((entry) => [entry.subjectKey, entry]),
      )
      const eligibleConfirmedCount = verified.payload.batchItems.filter((e) => e.canApply).length
      const expectedVerb = input.mode === 'hard_delete' ? 'PERMANENTLY DELETE' : 'ANONYMIZE'
      const countForPhrase = eligibleConfirmedCount > 0 ? eligibleConfirmedCount : verified.payload.batchItems.length
      const expectedPhrase = `${expectedVerb} ${countForPhrase} ${countForPhrase === 1 ? 'SUBJECT' : 'SUBJECTS'}`
      if (input.confirmationText.trim() !== expectedPhrase) {
        throw new DataExitError('confirmation_mismatch', 'Confirmation phrase does not match.')
      }

      const coverageBlockers = buildCoverageUnknownBlockers(registry)
      if (coverageBlockers.length > 0) {
        if (eligibleConfirmedCount > 0) {
          throw new DataExitError('plan_stale', 'Erasure coverage changed since preview; run a fresh preview.')
        }
        throw new ErasureBlockedError(
          coverageBlockers,
          'Batch erasure is blocked while privacy coverage is unknown.',
        )
      }

      const requiresApproval = await isTwoPersonErasureApprovalRequired(deps.container, operator.tenantId)
      const requestedByUserId = await resolveRequesterUserId(deps.em, operator)
      const items: BatchSubmitItemOutcome[] = []
      let queuedCount = 0
      let pendingApprovalCount = 0
      let skippedCount = 0

      for (const subject of input.subjects) {
        const key = subjectKeyOf(subject)
        const confirmed = confirmedByKey.get(key)
        if (!confirmed || !confirmed.canApply) {
          skippedCount += 1
          items.push({ subject: { kind: subject.kind, id: subject.id }, status: 'skipped', code: 'blocked' })
          continue
        }

        const fresh = await previewSubjectErasure(
          { container: deps.container, registry, now: () => now, secret: deps.secret },
          {
            scope: scopeOf(operator),
            actorUserId: operator.actorUserId,
            mode: input.mode,
            hardDeletePolicy: policy,
            target: { subjects: [{ kind: subject.kind, id: subject.id }] },
            purpose: 'submit',
          },
        )
        if (fresh.planDigest !== confirmed.digest) {
          skippedCount += 1
          items.push({ subject: { kind: subject.kind, id: subject.id }, status: 'skipped', code: 'plan_stale' })
          continue
        }
        if (!fresh.canApply) {
          skippedCount += 1
          items.push({
            subject: { kind: subject.kind, id: subject.id },
            status: 'skipped',
            code: 'blocked',
            blockers: fresh.blockers,
          })
          continue
        }

        try {
          const approvalExpiresAt = requiresApproval
            ? new Date(now.getTime() + DATA_EXIT_ERASURE_APPROVAL_TTL_MS)
            : null
          const run = await createErasureRunRecord(deps.em, {
            tenantId: operator.tenantId,
            organizationId: operator.organizationId,
            mode: input.mode,
            erasurePolicy: policy,
            subjectRequest: toStoredSubjectRequest({ subjects: [subject] }, operator),
            subjectKeys: fresh.subjectKeys,
            planHash: fresh.planDigest,
            reasonCode: input.reasonCode ?? 'dsr_art17_request',
            ticketRef: input.ticketRef ?? null,
            requestedByUserId,
            requiresApproval,
            approvalExpiresAt,
            now,
          })
          if (!requiresApproval) {
            await enqueue(run.id)
            queuedCount += 1
          } else {
            pendingApprovalCount += 1
          }
          items.push({
            subject: { kind: subject.kind, id: subject.id },
            status: requiresApproval ? 'pending_approval' : 'queued',
            runId: run.id,
            approvalExpiresAt: approvalExpiresAt ? approvalExpiresAt.toISOString() : null,
          })
        } catch (error) {
          skippedCount += 1
          const code = error instanceof DataExitError ? error.code : 'internal_error'
          items.push({ subject: { kind: subject.kind, id: subject.id }, status: 'skipped', code })
        }
      }

      return { queuedCount, pendingApprovalCount, skippedCount, items }
    },

    async approvalPreview(
      operator: DataExitSubjectOperator,
      run: DataExitRun,
    ): Promise<SubjectErasurePreviewResult> {
      const now = nowFn()
      if (isApiKeyOperator(operator) || !operator.actorUserId.trim()) {
        throw new DataExitError('api_key_approval_forbidden', 'API keys cannot approve erasure requests.')
      }
      if (!isErasureRunKind(run.kind)) throw new DataExitError('not_found')
      if (run.status !== 'pending_approval') throw new DataExitError('not_pending_approval')
      if (run.approvalExpiresAt && run.approvalExpiresAt.getTime() <= now.getTime()) {
        throw new DataExitError('approval_expired')
      }
      const requesterUserId = typeof run.requestedByUserId === 'string' ? run.requestedByUserId.trim() : ''
      if (!requesterUserId) {
        throw new DataExitError(
          'approval_requester_unknown',
          'Erasure request has no recorded requester and cannot be approved.',
        )
      }
      if (requesterUserId.toLowerCase() === operator.actorUserId.trim().toLowerCase()) {
        throw new DataExitError('self_approval_forbidden')
      }

      const subjectRequest = await loadDecryptedRunSubjectRequest(run)
      const mode: PrivacyEraseMode = run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
      const policy: PrivacyHardDeletePolicy = run.erasurePolicy ?? 'strict'

      await assertOperatorCanEraseAuthUserTargets({
        container: deps.container,
        em: deps.em,
        operator,
        subjects: subjectRequest?.subjects,
        subjectKeys: Array.isArray(run.subjectKeys) ? run.subjectKeys : undefined,
        identifiers: subjectRequest?.identifiers,
        requiredFeatures: [
          'data_exit.subject_erasure_approve',
          ...requiredFeaturesForErasureMode(mode, policy),
        ],
      })

      return previewSubjectErasure(
        { container: deps.container, registry: getRegistry(), now: () => now, secret: deps.secret },
        {
          scope: {
            tenantId: run.tenantId,
            ...(run.organizationId ? { organizationId: run.organizationId } : {}),
          },
          actorUserId: operator.actorUserId,
          mode,
          hardDeletePolicy: policy,
          target: {
            subjects: (subjectRequest?.subjects ?? []).map((s) => ({ kind: s.kind, id: s.id })),
            verifiedIdentifiers: subjectRequest?.identifiers ?? [],
          },
          purpose: 'approve',
          runId: run.id,
        },
      )
    },

    async approveErasure(
      operator: DataExitSubjectOperator,
      run: DataExitRun,
      input: { freshPlanHash: string; confirmationText: string },
    ): Promise<{ runId: string; status: 'queued'; progressJobId: string | null }> {
      if (isApiKeyOperator(operator) || !operator.actorUserId.trim()) {
        throw new DataExitError('api_key_approval_forbidden', 'API keys cannot approve erasure requests.')
      }
      const now = nowFn()
      const freshPreview = await this.approvalPreview(operator, run)

      const mode: PrivacyEraseMode = run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
      const policy: PrivacyHardDeletePolicy = run.erasurePolicy ?? 'strict'

      const verified = verifyPlanHashToken(
        input.freshPlanHash,
        {
          purpose: 'approve',
          tenantId: run.tenantId,
          organizationId: run.organizationId ?? null,
          actorUserId: operator.actorUserId,
          runId: run.id,
          mode,
          hardDeletePolicy: policy,
          digest: freshPreview.planDigest,
        },
        { now, secret: deps.secret },
      )
      if (!verified.ok) {
        throw new DataExitError('plan_stale', 'Approval preview expired or changed.')
      }
      if (!freshPreview.canApply) {
        throw new ErasureBlockedError(freshPreview.blockers)
      }
      if (input.confirmationText.trim() !== freshPreview.confirmationPhrase) {
        throw new DataExitError('confirmation_mismatch', 'Confirmation phrase does not match.')
      }

      const updated = await approveErasureRun(deps.em, run.id, {
        approverUserId: operator.actorUserId,
        freshPlanDigest: freshPreview.planDigest,
        now,
      })

      await recordSubjectErasureDsrAction(deps.container, {
        action: 'approved',
        tenantId: run.tenantId,
        organizationId: run.organizationId ?? null,
        actorUserId: operator.isApiKey ? null : operator.actorUserId,
        resourceId: run.id,
        mode,
        policy,
        via: operator.via,
        identifierKinds: [],
        subjectCount: freshPreview.subjectKeys.length,
      })

      await enqueue(updated.id)

      return {
        runId: updated.id,
        status: 'queued',
        progressJobId: updated.progressJobId ?? null,
      }
    },

    async rejectErasure(
      operator: DataExitSubjectOperator,
      run: DataExitRun,
      input: { reasonCode?: DataExitErasureRejectReason },
    ): Promise<{ runId: string; status: 'cancelled' }> {
      if (isApiKeyOperator(operator) || !operator.actorUserId.trim()) {
        throw new DataExitError('api_key_approval_forbidden', 'API keys cannot reject erasure requests.')
      }
      const subjectRequest = await loadDecryptedRunSubjectRequest(run)
      const mode: PrivacyEraseMode = run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
      const policy: PrivacyHardDeletePolicy = run.erasurePolicy ?? 'strict'
      await assertOperatorCanEraseAuthUserTargets({
        container: deps.container,
        em: deps.em,
        operator,
        subjects: subjectRequest?.subjects,
        subjectKeys: Array.isArray(run.subjectKeys) ? run.subjectKeys : undefined,
        identifiers: subjectRequest?.identifiers,
        requiredFeatures: [
          'data_exit.subject_erasure_approve',
          ...requiredFeaturesForErasureMode(mode, policy),
        ],
      })
      const now = nowFn()
      const updated = await rejectErasureRun(deps.em, run.id, {
        rejectorUserId: operator.actorUserId,
        reasonCode: input.reasonCode ?? 'other',
        now,
      })

      await recordSubjectErasureDsrAction(deps.container, {
        action: 'rejected',
        tenantId: run.tenantId,
        organizationId: run.organizationId ?? null,
        actorUserId: operator.isApiKey ? null : operator.actorUserId,
        resourceId: run.id,
        mode: run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize',
        policy: run.erasurePolicy ?? 'strict',
        via: operator.via,
        identifierKinds: [],
        subjectCount: Array.isArray(run.subjectKeys) ? run.subjectKeys.length : 0,
      })

      return { runId: updated.id, status: 'cancelled' }
    },

    async retryErasure(
      operator: DataExitSubjectOperator,
      run: DataExitRun,
    ): Promise<{ runId: string; status: 'queued'; progressJobId: string | null }> {
      const subjectRequest = await loadDecryptedRunSubjectRequest(run)
      await assertOperatorCanEraseAuthUserTargets({
        container: deps.container,
        em: deps.em,
        operator,
        subjects: subjectRequest?.subjects,
        subjectKeys: Array.isArray(run.subjectKeys) ? run.subjectKeys : undefined,
        identifiers: subjectRequest?.identifiers,
        requiredFeatures: requiredFeaturesForRun(run),
      })
      const coverageBlockers = buildCoverageUnknownBlockers(getRegistry())
      if (coverageBlockers.length > 0) {
        throw new ErasureBlockedError(
          coverageBlockers,
          'Erasure retry is blocked while privacy coverage is unknown.',
        )
      }
      const updated = await retryErasureRun(deps.em, run.id, nowFn())
      await enqueue(updated.id)
      return {
        runId: updated.id,
        status: 'queued',
        progressJobId: updated.progressJobId ?? null,
      }
    },

    getCertificate(
      run: DataExitRun,
      now: Date = nowFn(),
    ):
      | { ok: true; report: DataExitErasureReport; sha256: string }
      | { ok: false; status: 404 | 409 | 410; code: string } {
      if (!isErasureRunKind(run.kind)) {
        return { ok: false, status: 404, code: 'not_found' }
      }
      if (run.status !== 'completed') {
        return { ok: false, status: 409, code: 'certificate_incomplete' }
      }
      if (
        !run.erasureReport ||
        (run.reportExpiresAt && run.reportExpiresAt.getTime() <= now.getTime())
      ) {
        return { ok: false, status: 410, code: 'certificate_expired' }
      }
      return {
        ok: true,
        report: run.erasureReport,
        sha256: run.erasureReport.certificateSha256,
      }
    },

    async previewSubjectExport(
      operator: DataExitSubjectOperator,
      input: {
        subjects?: PrivacySubject[]
        identifiers?: PrivacyIdentifier[]
        includeFiles?: boolean
      },
    ): Promise<{
      previewId: string
      planHash: string
      planDigest: string
      expiresAt: string
      includeFiles: boolean
      resolved: ResolveSubjectsResult | null
      subjects: PrivacySubject[]
      estimate: SubjectEstimateResult
    }> {
      const registry = getRegistry()
      const scope: PrivacyScope = {
        tenantId: operator.tenantId,
        ...(operator.organizationId ? { organizationId: operator.organizationId } : {}),
      }
      const includeFiles = input.includeFiles !== false
      let resolved: ResolveSubjectsResult | null = null
      const subjectMap = new Map<string, PrivacySubject>()
      for (const entry of input.subjects ?? []) {
        subjectMap.set(subjectKeyOf(entry), { kind: entry.kind, id: entry.id })
      }
      if (input.identifiers && input.identifiers.length > 0) {
        resolved = await resolveSubjects(
          { container: deps.container, registry },
          { scope, identifiers: input.identifiers },
        )
        await recordSubjectDsrAction(deps.container, {
          action: 'resolve',
          tenantId: scope.tenantId,
          organizationId: operator.organizationId,
          actorUserId: operator.isApiKey ? null : operator.actorUserId,
          identifierKinds: input.identifiers.map((id) => id.kind),
          subjectCount: resolved.subjects.length,
        })
        if (subjectMap.size === 0) {
          for (const candidate of resolved.subjects) {
            subjectMap.set(subjectKeyOf(candidate), { kind: candidate.kind, id: candidate.id })
          }
        }
      }

      const subjects = Array.from(subjectMap.values())
      assertKnownSubjectKinds(registry, subjects)
      const estimate = await estimateSubjects(
        { container: deps.container, registry },
        { scope, subjects, identifiers: input.identifiers },
      )
      await recordSubjectDsrAction(deps.container, {
        action: 'estimate',
        tenantId: scope.tenantId,
        organizationId: operator.organizationId,
        actorUserId: operator.isApiKey ? null : operator.actorUserId,
        identifierKinds: (input.identifiers ?? []).map((id) => id.kind),
        subjectCount: subjects.length,
      })

      const subjectKeys = subjects.map(subjectKeyOf).sort((a, b) => a.localeCompare(b))
      const planDigest = sha256Hex(
        canonicalJson({
          tenantId: scope.tenantId,
          organizationId: operator.organizationId,
          includeFiles,
          subjectKeys,
          classes: estimate.classes
            .map((entry) => ({
              classId: entry.classId,
              records: entry.sections.reduce((acc, s) => acc + s.records, 0),
              files: entry.files,
            }))
            .sort((a, b) => a.classId.localeCompare(b.classId)),
        }),
      )
      const now = nowFn()
      const exp = now.getTime() + DATA_EXIT_ERASURE_PLAN_TTL_MS
      const planHash = createPlanHashToken(
        {
          purpose: 'export',
          digest: planDigest,
          tenantId: scope.tenantId,
          organizationId: operator.organizationId,
          actorUserId: operator.actorUserId,
          mode: 'anonymize',
          hardDeletePolicy: 'strict',
          subjectKeys,
          exp,
        },
        deps.secret,
      )

      return {
        previewId: crypto.randomUUID(),
        planHash,
        planDigest,
        expiresAt: new Date(exp).toISOString(),
        includeFiles,
        resolved,
        subjects,
        estimate,
      }
    },

    async submitSubjectExport(
      operator: DataExitSubjectOperator,
      input: {
        subjects: PrivacySubject[]
        identifiers?: PrivacyIdentifier[]
        planHash: string
        includeFiles?: boolean
        archivePassword?: string | null
        partSizeBytes?: number
      },
    ): Promise<{ runId: string; status: 'queued'; progressJobId: string | null }> {
      if (!input.subjects || input.subjects.length === 0) {
        throw new DataExitError('validation_failed', 'Provide at least one reviewed subject to export.')
      }
      const includeFiles = input.includeFiles !== false
      const subjectKeys = input.subjects.map(subjectKeyOf).sort((a, b) => a.localeCompare(b))
      const verified = verifyPlanHashToken(
        input.planHash,
        {
          purpose: 'export',
          tenantId: operator.tenantId,
          organizationId: operator.organizationId,
          actorUserId: operator.actorUserId,
          mode: 'anonymize',
          hardDeletePolicy: 'strict',
          subjectKeys,
        },
        { now: nowFn(), secret: deps.secret },
      )
      if (!verified.ok) {
        throw new DataExitError('plan_stale', `Export planHash ${verified.reason}`)
      }

      const fresh = await this.previewSubjectExport(operator, {
        subjects: input.subjects,
        identifiers: input.identifiers,
        includeFiles,
      })
      if (fresh.planDigest !== verified.payload.digest) {
        throw new DataExitError('plan_stale', 'Export plan changed since preview; re-run preview.')
      }

      const run = await createRunRecord(deps.em, {
        tenantId: operator.tenantId,
        organizationId: operator.organizationId,
        kind: 'subject',
        subjectRequest: toStoredSubjectRequest(
          {
            subjects: input.subjects,
            verifiedIdentifiers: input.identifiers,
          },
          operator,
        ),
        mode: 'plain',
        includeFiles,
        archivePassword: input.archivePassword ?? null,
        partSizeBytes: input.partSizeBytes ?? DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
        moduleIds: null,
        scheduledFor: null,
        requestedByUserId: operator.isApiKey ? null : operator.actorUserId,
      })

      await recordSubjectDsrAction(deps.container, {
        action: 'export',
        tenantId: operator.tenantId,
        organizationId: operator.organizationId,
        actorUserId: operator.isApiKey ? null : operator.actorUserId,
        resourceId: run.id,
        identifierKinds: (input.identifiers ?? []).map((id) => id.kind),
        subjectCount: input.subjects.length,
      })

      await enqueue(run.id)

      return {
        runId: run.id,
        status: 'queued',
        progressJobId: run.progressJobId ?? null,
      }
    },
  }
}

export type DataExitSubjectErasureService = ReturnType<typeof createDataExitSubjectErasureService>
