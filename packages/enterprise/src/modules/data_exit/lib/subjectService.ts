import crypto from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import {
  DATA_EXIT_ACTION_REQUIRED_FEATURE,
  DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY,
  DataExitSubjectError,
  type DataExitSubjectAction,
  type DataExitSubjectActor,
  type DataExitSubjectAdmitInput,
  type DataExitSubjectCapabilities,
  type DataExitSubjectErasureDelegate,
  type DataExitSubjectPreviewResult,
  type DataExitSubjectResolveResult,
  type DataExitSubjectRunState,
  type DataExitSubjectRunSummary,
  type DataExitSubjectScope,
  type DataExitSubjectService,
  type DataExitSubjectTarget,
} from '../../../lib/data-exit-subject-contract'
import { DataExitRun } from '../data/entities'
import { DATA_EXIT_DEFAULT_PART_SIZE_BYTES } from './constants'
import { emitRunEvent } from './runHooks'
import { enqueueDataExitRun } from './runService'
import { createOrFindRunByOriginKey, findRun, findRunByOriginKey, isResumable, requestResume } from './runStore'
import { recordSubjectDsrAction } from './subjectAudit'
import { estimateSubjects } from './subjectEstimator'
import { maskEmail, maskGeneric } from './subjectMasking'
import { assertKnownSubjectKinds, buildSubjectPrivacyRegistry } from './subjectRegistry'
import { resolveSubjects } from './subjectResolver'
import { DataExitError } from './tableJsonExporter'

const DEFAULT_PREVIEW_TTL_SECONDS = 15 * 60
const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex')

type PreviewTokenPayload = {
  v: 1
  action: DataExitSubjectAction
  tenantId: string
  organizationId: string | null
  subjects: Array<{ kind: string; id: string }>
  planDigest: string
  exp: number
}

function getPreviewSigningSecret(): string {
  return (
    process.env.OM_DATA_EXIT_PREVIEW_SECRET ||
    process.env.AUTH_SECRET ||
    process.env.JWT_SECRET ||
    EPHEMERAL_FALLBACK_SECRET
  )
}

function resolvePreviewTtlMs(): number {
  const raw = Number.parseInt(process.env.OM_DATA_EXIT_PREVIEW_TTL_SECONDS ?? '', 10)
  const seconds = Number.isFinite(raw) && raw >= 60 && raw <= 86_400 ? raw : DEFAULT_PREVIEW_TTL_SECONDS
  return seconds * 1000
}

function canonicalSubjects(subjects: ReadonlyArray<DataExitSubjectTarget>): Array<{ kind: string; id: string }> {
  return [...subjects]
    .map((entry) => ({ kind: entry.kind, id: entry.id }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
}

function computePlanDigest(input: {
  action: DataExitSubjectAction
  scope: DataExitSubjectScope
  subjects: ReadonlyArray<{ kind: string; id: string }>
  modules: ReadonlyArray<{ moduleId: string; classId: string; records: number; files: number; blocked?: boolean }>
  blockers: ReadonlyArray<{ moduleId: string; code: string }>
}): string {
  const canonical = JSON.stringify({
    action: input.action,
    tenantId: input.scope.tenantId,
    organizationId: input.scope.organizationId ?? null,
    subjects: input.subjects,
    modules: [...input.modules]
      .map((row) => ({
        moduleId: row.moduleId,
        classId: row.classId,
        records: row.records,
        files: row.files,
        blocked: Boolean(row.blocked),
      }))
      .sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.classId.localeCompare(b.classId)),
    blockers: [...input.blockers]
      .map((entry) => ({ moduleId: entry.moduleId, code: entry.code }))
      .sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.code.localeCompare(b.code)),
  })
  return crypto.createHash('sha256').update(canonical).digest('hex')
}

export function signSubjectPreviewToken(payload: PreviewTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = crypto.createHmac('sha256', getPreviewSigningSecret()).update(body).digest('base64url')
  return `${body}.${sig}`
}

export function verifySubjectPreviewToken(token: string, nowMs: number = Date.now()): PreviewTokenPayload {
  const parts = token.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new DataExitSubjectError('invalid_plan', 'Preview plan reference is malformed.')
  }
  const [body, sig] = parts
  const expected = crypto.createHmac('sha256', getPreviewSigningSecret()).update(body).digest('base64url')
  const sigBuf = Buffer.from(sig)
  const expectedBuf = Buffer.from(expected)
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new DataExitSubjectError('invalid_plan', 'Preview plan reference signature is invalid.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    throw new DataExitSubjectError('invalid_plan', 'Preview plan reference payload is invalid.')
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new DataExitSubjectError('invalid_plan', 'Preview plan reference payload is invalid.')
  }
  const payload = parsed as PreviewTokenPayload
  if (payload.v !== 1 || !payload.action || !payload.tenantId || !payload.planDigest || !Array.isArray(payload.subjects)) {
    throw new DataExitSubjectError('invalid_plan', 'Preview plan reference payload is incomplete.')
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowMs) {
    throw new DataExitSubjectError('plan_expired', 'Preview plan has expired. Re-run preview before confirming.')
  }
  return payload
}

export function assertActorScope(actor: DataExitSubjectActor, scope: DataExitSubjectScope): void {
  if (actor.isSuperAdmin && !actor.isApiKey) return
  if (!actor.tenantId || actor.tenantId !== scope.tenantId) {
    throw new DataExitSubjectError('scope_forbidden', 'Caller is not authorized for the target tenant.')
  }
  if (scope.organizationId) {
    if (actor.allowedOrganizationIds !== null && !actor.allowedOrganizationIds.includes(scope.organizationId)) {
      throw new DataExitSubjectError('scope_forbidden', 'Caller is not authorized for the target organization.')
    }
    return
  }
  if (
    actor.allowedOrganizationIds !== null ||
    !authorizeFeatures(['data_exit.export_tenant'], { grantedFeatures: actor.features, unrestricted: false })
  ) {
    throw new DataExitSubjectError(
      'scope_forbidden',
      'Tenant-wide subject operations require full tenant organization access and data_exit.export_tenant.',
    )
  }
}

function assertActorFeature(actor: DataExitSubjectActor, feature: string): void {
  if (!authorizeFeatures([feature], { grantedFeatures: actor.features, unrestricted: actor.isSuperAdmin && !actor.isApiKey })) {
    throw new DataExitSubjectError('forbidden', `Missing required permission: ${feature}.`)
  }
}

function sanitizeMaskedLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const redactedEmails = raw.replace(
    /[^\s@()<>]+@[^\s@()<>]+\.[^\s@()<>]+/g,
    (match) => (match.includes('*') ? match : maskEmail(match)),
  )
  return redactedEmails.includes('*') ? redactedEmails : maskGeneric(redactedEmails)
}

export function subjectRunState(
  run: Pick<DataExitRun, 'id' | 'tenantId' | 'organizationId' | 'kind' | 'status' | 'resumable'>,
): DataExitSubjectRunState {
  return {
    runId: run.id,
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    action: run.kind === 'subject' ? 'export' : run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize',
    status: run.status,
    retryable: run.kind === 'subject'
      ? run.status === 'incomplete' && Boolean(run.resumable)
      : run.status === 'incomplete' || run.status === 'failed',
  }
}

function summarizeRun(run: DataExitRun, now: Date = new Date()): DataExitSubjectRunSummary {
  const { status } = run
  const retentionExpiresAt = run.retentionExpiresAt ?? null
  const archiveExpired =
    status === 'expired' ||
    (status === 'completed' && retentionExpiresAt !== null && retentionExpiresAt.getTime() <= now.getTime())
  const appliedEffects = status === 'completed' || status === 'incomplete'
  return {
    ...subjectRunState(run),
    kind: run.kind,
    originKey: run.originKey ?? null,
    progressJobId: run.progressJobId ?? null,
    requiresIndependentApproval: false,
    appliedEffects,
    archiveExpired,
    retentionExpiresAt: retentionExpiresAt ? retentionExpiresAt.toISOString() : null,
    createdAt: run.createdAt.toISOString(),
    finishedAt: run.finishedAt ? run.finishedAt.toISOString() : null,
    errorCode: run.errorCode ?? null,
  }
}

export function createDataExitSubjectService(deps: {
  container: AwilixContainer
  em: EntityManager
}): DataExitSubjectService {
  const getErasureDelegate = (): DataExitSubjectErasureDelegate | null =>
    tryResolve<DataExitSubjectErasureDelegate>(deps.container, DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY) ?? null

  return {
    async getCapabilities(scope: DataExitSubjectScope): Promise<DataExitSubjectCapabilities> {
      const delegate = getErasureDelegate()
      const requireTwoPersonErasureApproval = delegate
        ? await delegate.isTwoPersonApprovalRequired(scope)
        : false
      return {
        available: true,
        actions: {
          export: true,
          anonymize: Boolean(delegate),
          hard_delete: Boolean(delegate),
        },
        requireTwoPersonErasureApproval,
      }
    },

    async resolveSubjects(actor, input): Promise<DataExitSubjectResolveResult> {
      assertActorScope(actor, input.scope)
      const hasAnySubjectFeature = [
        DATA_EXIT_ACTION_REQUIRED_FEATURE.export,
        DATA_EXIT_ACTION_REQUIRED_FEATURE.anonymize,
        DATA_EXIT_ACTION_REQUIRED_FEATURE.hard_delete,
        'privacy.requests.review',
      ].some((feature) => authorizeFeatures([feature], {
        grantedFeatures: actor.features,
        unrestricted: actor.isSuperAdmin && !actor.isApiKey,
      }))
      if (!hasAnySubjectFeature) {
        throw new DataExitSubjectError('forbidden', 'Missing permission to resolve data subjects.')
      }

      const registry = buildSubjectPrivacyRegistry(undefined, undefined, {
        orm: deps.em,
        container: deps.container,
        requireOrmMetadata: true,
      })
      try {
        const result = await resolveSubjects(
          { container: deps.container, registry },
          {
            scope: {
              tenantId: input.scope.tenantId,
              ...(input.scope.organizationId ? { organizationId: input.scope.organizationId } : {}),
            },
            identifiers: input.identifiers,
          },
        )
        await recordSubjectDsrAction(deps.container, {
          action: 'resolve',
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId,
          actorUserId: actor.isApiKey ? null : actor.userId,
          identifierKinds: input.identifiers.map((entry) => entry.kind),
          subjectCount: result.subjects.length,
          scanIncomplete: result.scanIncomplete,
        })
        return result
      } catch (error) {
        if (error instanceof DataExitError && error.code === 'unknown_identifier_kind') {
          throw new DataExitSubjectError('unknown_identifier_kind', error.message)
        }
        throw error
      }
    },

    async previewAction(actor, input): Promise<DataExitSubjectPreviewResult> {
      assertActorScope(actor, input.scope)
      assertActorFeature(actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[input.action])
      if (!Array.isArray(input.subjects) || input.subjects.length === 0) {
        throw new DataExitSubjectError('validation_failed', 'At least one verified subject is required.')
      }

      if (input.action === 'anonymize' || input.action === 'hard_delete') {
        const delegate = getErasureDelegate()
        if (!delegate) {
          throw new DataExitSubjectError(
            'erasure_runner_unavailable',
            'Data Exit subject anonymization and erasure runner is not installed in this deployment.',
          )
        }
        try {
          return await delegate.previewErasure(actor, {
            scope: input.scope,
            action: input.action,
            subjects: input.subjects,
          })
        } catch (error) {
          if (error instanceof DataExitError && error.code === 'unknown_subject_kind') {
            throw new DataExitSubjectError('validation_failed', error.message)
          }
          throw error
        }
      }

      const registry = buildSubjectPrivacyRegistry(undefined, undefined, {
        orm: deps.em,
        container: deps.container,
        requireOrmMetadata: true,
      })
      const subjects = canonicalSubjects(input.subjects)
      try {
        assertKnownSubjectKinds(registry, subjects)
      } catch (error) {
        if (error instanceof DataExitError && error.code === 'unknown_subject_kind') {
          throw new DataExitSubjectError('validation_failed', error.message)
        }
        throw error
      }
      const estimate = await estimateSubjects(
        { container: deps.container, registry },
        {
          scope: {
            tenantId: input.scope.tenantId,
            ...(input.scope.organizationId ? { organizationId: input.scope.organizationId } : {}),
          },
          subjects,
        },
      )

      const modules = estimate.classes.map((row) => ({
        moduleId: row.moduleId,
        classId: row.classId,
        records: row.records,
        files: row.files,
        bytes: row.bytes,
      }))
      const planDigest = computePlanDigest({
        action: 'export',
        scope: input.scope,
        subjects,
        modules,
        blockers: [],
      })
      const expiresAtMs = Date.now() + resolvePreviewTtlMs()
      const planReference = signSubjectPreviewToken({
        v: 1,
        action: 'export',
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId,
        subjects,
        planDigest,
        exp: expiresAtMs,
      })

      await recordSubjectDsrAction(deps.container, {
        action: 'estimate',
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId,
        actorUserId: actor.isApiKey ? null : actor.userId,
        identifierKinds: [],
        subjectCount: subjects.length,
        totalRecords: estimate.totals.records,
        totalFiles: estimate.totals.files,
      })

      return {
        planReference,
        planDigest,
        action: 'export',
        scope: input.scope,
        subjects: input.subjects.map((entry) => ({
          kind: entry.kind,
          id: entry.id,
          ...(entry.maskedLabel ? { maskedLabel: sanitizeMaskedLabel(entry.maskedLabel) } : {}),
        })),
        modules,
        retainedCategories: [],
        blockers: [],
        totals: estimate.totals,
        requiresIndependentApproval: false,
        expiresAt: new Date(expiresAtMs).toISOString(),
      }
    },

    async verifyPlanReference(actor, input): Promise<DataExitSubjectPreviewResult> {
      assertActorScope(actor, input.scope)
      if (!Array.isArray(input.subjects) || input.subjects.length === 0) {
        throw new DataExitSubjectError('validation_failed', 'At least one verified subject is required.')
      }

      const delegate = getErasureDelegate()
      // If the caller explicitly targets an erasure mode and the erasure delegate provides its own verifier, delegate first.
      if (
        (input.expectedAction === 'anonymize' || input.expectedAction === 'hard_delete') &&
        delegate?.verifyPlanReference
      ) {
        assertActorFeature(actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[input.expectedAction])
        return delegate.verifyPlanReference(actor, {
          scope: input.scope,
          planReference: input.planReference,
          expectedAction: input.expectedAction,
          subjects: input.subjects,
        })
      }

      // Attempt to verify our signed preview token (covers export and signed delegate tokens).
      let token: PreviewTokenPayload
      try {
        token = verifySubjectPreviewToken(input.planReference)
      } catch (error) {
        // If no expectedAction was supplied and an erasure delegate has its own token format, delegate.
        if (!input.expectedAction && delegate?.verifyPlanReference) {
          const delegated = await delegate.verifyPlanReference(actor, {
            scope: input.scope,
            planReference: input.planReference,
            subjects: input.subjects,
          })
          assertActorFeature(actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[delegated.action])
          return delegated
        }
        throw error
      }

      if (input.expectedAction && token.action !== input.expectedAction) {
        throw new DataExitSubjectError('plan_mismatch', 'Preview plan action does not match the selected action.')
      }
      assertActorFeature(actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[token.action])
      const subjects = canonicalSubjects(input.subjects)
      if (
        token.tenantId !== input.scope.tenantId ||
        (token.organizationId ?? null) !== (input.scope.organizationId ?? null) ||
        JSON.stringify(token.subjects) !== JSON.stringify(subjects)
      ) {
        throw new DataExitSubjectError('plan_mismatch', 'Preview plan does not match the verified target or scope.')
      }

      if (token.action === 'anonymize' || token.action === 'hard_delete') {
        if (!delegate) {
          throw new DataExitSubjectError(
            'erasure_runner_unavailable',
            'Data Exit subject anonymization and erasure runner is not installed in this deployment.',
          )
        }
        let freshErasure: DataExitSubjectPreviewResult
        try {
          freshErasure = delegate.verifyPlanReference
            ? await delegate.verifyPlanReference(actor, {
                scope: input.scope,
                planReference: input.planReference,
                expectedAction: token.action,
                subjects: input.subjects,
              })
            : await delegate.previewErasure(actor, {
                scope: input.scope,
                action: token.action,
                subjects: input.subjects,
              })
        } catch (error) {
          if (error instanceof DataExitError && error.code === 'unknown_subject_kind') {
            throw new DataExitSubjectError('validation_failed', error.message)
          }
          throw error
        }
        if (freshErasure.planDigest !== token.planDigest) {
          throw new DataExitSubjectError('plan_mismatch', 'Subject data changed since preview. Run preview again.')
        }
        return {
          ...freshErasure,
          planReference: input.planReference,
          expiresAt: new Date(token.exp).toISOString(),
        }
      }

      const registry = buildSubjectPrivacyRegistry(undefined, undefined, {
        orm: deps.em,
        container: deps.container,
        requireOrmMetadata: true,
      })
      try {
        assertKnownSubjectKinds(registry, subjects)
      } catch (error) {
        if (error instanceof DataExitError && error.code === 'unknown_subject_kind') {
          throw new DataExitSubjectError('validation_failed', error.message)
        }
        throw error
      }
      const freshEstimate = await estimateSubjects(
        { container: deps.container, registry },
        {
          scope: {
            tenantId: input.scope.tenantId,
            ...(input.scope.organizationId ? { organizationId: input.scope.organizationId } : {}),
          },
          subjects,
        },
      )
      const modules = freshEstimate.classes.map((row) => ({
        moduleId: row.moduleId,
        classId: row.classId,
        records: row.records,
        files: row.files,
        bytes: row.bytes,
      }))
      const freshDigest = computePlanDigest({
        action: 'export',
        scope: input.scope,
        subjects,
        modules,
        blockers: [],
      })
      if (freshDigest !== token.planDigest) {
        throw new DataExitSubjectError('plan_mismatch', 'Subject data changed since preview. Run preview again.')
      }

      return {
        planReference: input.planReference,
        planDigest: token.planDigest,
        action: 'export',
        scope: input.scope,
        subjects: input.subjects.map((entry) => ({
          kind: entry.kind,
          id: entry.id,
          ...(entry.maskedLabel ? { maskedLabel: sanitizeMaskedLabel(entry.maskedLabel) } : {}),
        })),
        modules,
        retainedCategories: [],
        blockers: [],
        totals: freshEstimate.totals,
        requiresIndependentApproval: false,
        expiresAt: new Date(token.exp).toISOString(),
      }
    },

    async admitAction(input: DataExitSubjectAdmitInput): Promise<{ run: DataExitSubjectRunSummary; created: boolean }> {
      assertActorScope(input.actor, input.scope)
      assertActorFeature(input.actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[input.action])

      if (input.action === 'anonymize' || input.action === 'hard_delete') {
        const delegate = getErasureDelegate()
        if (!delegate) {
          throw new DataExitSubjectError(
            'erasure_runner_unavailable',
            'Data Exit subject anonymization and erasure runner is not installed in this deployment.',
          )
        }
        try {
          return await delegate.admitErasure({ ...input, action: input.action })
        } catch (error) {
          if (error instanceof DataExitError && error.code === 'unknown_subject_kind') {
            throw new DataExitSubjectError('validation_failed', error.message)
          }
          throw error
        }
      }

      // First check idempotent replay by originKey before re-validating plan expiry so retries settle cleanly.
      const existing = await findRunByOriginKey(deps.em, input.scope.tenantId, input.originKey)
      if (existing) {
        if ((existing.organizationId ?? null) !== (input.scope.organizationId ?? null)) {
          throw new DataExitSubjectError('scope_forbidden', 'Existing run scope does not match request scope.')
        }
        return { run: summarizeRun(existing), created: false }
      }

      const token = verifySubjectPreviewToken(input.planReference)
      const subjects = canonicalSubjects(input.subjects)
      if (
        token.action !== input.action ||
        token.tenantId !== input.scope.tenantId ||
        (token.organizationId ?? null) !== (input.scope.organizationId ?? null) ||
        token.planDigest !== input.planDigest ||
        JSON.stringify(token.subjects) !== JSON.stringify(subjects)
      ) {
        throw new DataExitSubjectError('plan_mismatch', 'Confirmed plan does not match the current target or scope.')
      }

      // Revalidate the export estimate against live state before creating the run.
      const registry = buildSubjectPrivacyRegistry(undefined, undefined, {
        orm: deps.em,
        container: deps.container,
        requireOrmMetadata: true,
      })
      try {
        assertKnownSubjectKinds(registry, subjects)
      } catch (error) {
        if (error instanceof DataExitError && error.code === 'unknown_subject_kind') {
          throw new DataExitSubjectError('validation_failed', error.message)
        }
        throw error
      }
      const freshEstimate = await estimateSubjects(
        { container: deps.container, registry },
        {
          scope: {
            tenantId: input.scope.tenantId,
            ...(input.scope.organizationId ? { organizationId: input.scope.organizationId } : {}),
          },
          subjects,
        },
      )
      const freshModules = freshEstimate.classes.map((row) => ({
        moduleId: row.moduleId,
        classId: row.classId,
        records: row.records,
        files: row.files,
        bytes: row.bytes,
      }))
      const freshDigest = computePlanDigest({
        action: 'export',
        scope: input.scope,
        subjects,
        modules: freshModules,
        blockers: [],
      })
      if (freshDigest !== input.planDigest) {
        throw new DataExitSubjectError(
          'plan_mismatch',
          'Subject data changed since preview. Run preview again before confirming.',
        )
      }

      let createdRun: { run: DataExitRun; created: boolean }
      try {
        createdRun = await createOrFindRunByOriginKey(deps.em, {
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId,
          kind: 'subject',
          subjectRequest: {
            subjects: input.subjects.map((entry) => ({
              kind: entry.kind,
              id: entry.id,
              ...(entry.maskedLabel ? { maskedLabel: sanitizeMaskedLabel(entry.maskedLabel) } : {}),
            })),
          },
          originKey: input.originKey,
          originRef: input.originRef,
          mode: 'plain',
          includeFiles: true,
          partSizeBytes: DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
          moduleIds: null,
          scheduledFor: null,
          requestedByUserId: input.actor.isApiKey ? null : input.actor.userId,
        })
      } catch (error) {
        if (error instanceof DataExitError && error.code === 'run_limit') {
          throw new DataExitSubjectError('run_limit', 'A Data Exit subject run is already active for this scope.')
        }
        throw error
      }

      if (!createdRun.created && (createdRun.run.organizationId ?? null) !== (input.scope.organizationId ?? null)) {
        throw new DataExitSubjectError('scope_forbidden', 'Existing run scope does not match request scope.')
      }

      if (createdRun.created) {
        await recordSubjectDsrAction(deps.container, {
          action: 'export',
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId,
          actorUserId: input.actor.isApiKey ? null : input.actor.userId,
          resourceId: createdRun.run.id,
          identifierKinds: [],
          subjectCount: input.subjects.length,
          archiveEncrypted: false,
        })
        if (createdRun.run.status === 'queued') {
          await enqueueDataExitRun(createdRun.run.id)
          await emitRunEvent('data_exit.run.queued', {
            runId: createdRun.run.id,
            tenantId: createdRun.run.tenantId,
            organizationId: createdRun.run.organizationId ?? null,
            status: createdRun.run.status,
            requestedByUserId: createdRun.run.requestedByUserId ?? null,
          })
        }
      }

      return { run: summarizeRun(createdRun.run), created: createdRun.created }
    },

    async findRunByOriginKey(actor, scope, originKey): Promise<DataExitSubjectRunSummary | null> {
      assertActorScope(actor, scope)
      const delegate = getErasureDelegate()
      if (delegate?.findRunByOriginKey) {
        const delegated = await delegate.findRunByOriginKey(actor, scope, originKey)
        if (delegated) return delegated
      }
      const run = await findRunByOriginKey(deps.em, scope.tenantId, originKey)
      if (!run || run.kind !== 'subject') return null
      if ((run.organizationId ?? null) !== (scope.organizationId ?? null)) return null
      return summarizeRun(run)
    },

    async getRunStates(actor, runs) {
      if (!runs.length) return []
      const tenantId = runs[0].tenantId
      if (runs.length > 100 || runs.some((run) => run.tenantId !== tenantId)) {
        throw new DataExitSubjectError('scope_forbidden')
      }
      for (const run of runs) assertActorScope(actor, run)
      const rows = await findWithDecryption<DataExitRun>(
        deps.em.fork(),
        DataExitRun,
        {
          tenantId,
          deletedAt: null,
          kind: { $in: ['subject', 'subject_anonymize', 'subject_delete'] },
          $or: runs.map(({ runId, organizationId }) => ({ id: runId, organizationId })),
        },
        { fields: ['id', 'tenantId', 'organizationId', 'kind', 'status', 'resumable'] },
        { tenantId },
      )
      const erasureAvailable = Boolean(getErasureDelegate())
      return rows.map(subjectRunState).filter(({ action }) =>
        (action === 'export' || erasureAvailable) &&
        authorizeFeatures([DATA_EXIT_ACTION_REQUIRED_FEATURE[action]], {
          grantedFeatures: actor.features, unrestricted: actor.isSuperAdmin && !actor.isApiKey,
        }),
      )
    },

    async getRunStatus(actor, scope, runId): Promise<DataExitSubjectRunSummary | null> {
      assertActorScope(actor, scope)
      const delegate = getErasureDelegate()
      if (delegate?.getRunStatus) {
        const delegated = await delegate.getRunStatus(actor, scope, runId)
        if (delegated) return delegated
      }
      const run = await findRun(deps.em, runId)
      if (!run || run.kind !== 'subject') return null
      if (run.tenantId !== scope.tenantId || (run.organizationId ?? null) !== (scope.organizationId ?? null)) {
        return null
      }
      return summarizeRun(run)
    },

    async approveRun(actor, input): Promise<DataExitSubjectRunSummary> {
      assertActorScope(actor, input.scope)
      const delegate = getErasureDelegate()
      if (!delegate) {
        throw new DataExitSubjectError(
          'erasure_runner_unavailable',
          'Data Exit subject approval requires the erasure runner.',
        )
      }
      return delegate.approveRun(actor, input)
    },

    async retryRun(actor, input): Promise<DataExitSubjectRunSummary> {
      assertActorScope(actor, input.scope)
      const run = await findRun(deps.em, input.runId)
      if (run && run.kind === 'subject') {
        if (run.tenantId !== input.scope.tenantId || (run.organizationId ?? null) !== (input.scope.organizationId ?? null)) {
          throw new DataExitSubjectError('run_not_found', 'Data Exit run not found in scope.')
        }
        assertActorFeature(actor, DATA_EXIT_ACTION_REQUIRED_FEATURE.export)
        if (!isResumable(run) && !(run.status === 'incomplete' && run.resumable)) {
          throw new DataExitSubjectError('retry_unavailable', 'Export run is not resumable.')
        }
        const transition = await requestResume(deps.em, run, undefined, { allowIncompleteSubject: true })
        if (!transition.ok) {
          throw new DataExitSubjectError(
            transition.code === 'run_limit' ? 'run_limit' : 'retry_unavailable',
            transition.code === 'run_limit'
              ? 'Another Data Exit subject run is already active for this scope.'
              : 'Run retry is not available for this run.',
          )
        }
        if (transition.enqueue) {
          await enqueueDataExitRun(transition.run.id)
          await emitRunEvent('data_exit.run.queued', {
            runId: transition.run.id,
            tenantId: transition.run.tenantId,
            organizationId: transition.run.organizationId ?? null,
            status: transition.run.status,
            requestedByUserId: transition.run.requestedByUserId ?? null,
          })
        }
        return summarizeRun(transition.run)
      }
      const delegate = getErasureDelegate()
      if (delegate) {
        return delegate.retryRun(actor, input)
      }
      throw new DataExitSubjectError('retry_unavailable', 'Run retry is not available for this run.')
    },
  }
}
