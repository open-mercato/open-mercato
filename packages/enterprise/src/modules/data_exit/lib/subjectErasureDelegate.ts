import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import {
  DATA_EXIT_ACTION_REQUIRED_FEATURE,
  DATA_EXIT_ERASURE_APPROVE_FEATURE,
  DataExitSubjectError,
  type DataExitSubjectActor,
  type DataExitSubjectErasureDelegate,
  type DataExitSubjectErrorCode,
  type DataExitSubjectRunSummary,
  type DataExitSubjectScope,
} from '../../../lib/data-exit-subject-contract'
import type { DataExitRun } from '../data/entities'
import { isTwoPersonErasureApprovalRequired } from './erasureApprovalPolicy'
import { requiredFeaturesForErasureMode } from './erasureFeatures'
import { findRun, findRunByOriginKey } from './runStore'
import { createDataExitSubjectErasureService, type DataExitSubjectErasureServiceDeps } from './subjectErasureService'
import { assertActorScope } from './subjectService'
import { decodePlanHashToken } from './subjectErasurePlanner'
import { DataExitError } from './tableJsonExporter'

type RbacLike = {
  loadAcl?(
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null; tenantWide?: boolean },
  ): Promise<{
    isSuperAdmin: boolean
    features: string[]
    organizations: string[] | null
  }>
  resolveFeatureOrganizationAccess?(
    userId: string,
    required: readonly string[],
    scope: { tenantId: string },
  ): Promise<{
    unrestricted: boolean
    filterOrganizationIds?: (organizations: readonly { id: string; ancestorIds?: string[] | null }[]) => string[]
    allowedOrganizationIds?: readonly string[] | null
    organizationIds?: readonly string[] | null
  }>
}

function requireActorFeatures(
  actor: DataExitSubjectActor,
  features: readonly string[],
  errorCode: DataExitSubjectErrorCode = 'forbidden',
) {
  if (!authorizeFeatures([...features], {
    grantedFeatures: actor.features,
    unrestricted: actor.isSuperAdmin && !actor.isApiKey,
  })) {
    throw new DataExitSubjectError(errorCode)
  }
}

function operator(actor: DataExitSubjectActor, scope: DataExitSubjectScope) {
  assertActorScope(actor, scope)
  if (!actor.userId) throw new DataExitSubjectError('forbidden')
  return {
    ...scope,
    actorUserId: actor.userId,
    actorTenantId: actor.tenantId,
    actorOrganizationId: actor.organizationId,
    allowedOrganizationIds: actor.allowedOrganizationIds,
    isApiKey: Boolean(actor.isApiKey) || actor.userId.trim().toLowerCase().startsWith('api_key:'),
    via: 'api' as const,
  }
}

function mapErasureTargetAuthError(
  error: unknown,
  forbiddenCode: 'forbidden' | 'approval_forbidden' = 'forbidden',
): never {
  if (error instanceof DataExitError) {
    if (error.code === 'erasure_forbidden') {
      throw new DataExitSubjectError(forbiddenCode, error.message, 403)
    }
    if (error.code === 'not_found') {
      throw new DataExitSubjectError('run_not_found', error.message, 404)
    }
  }
  throw error
}

function scopedRun(run: DataExitRun | null, scope: DataExitSubjectScope) {
  if (!run || run.tenantId !== scope.tenantId || (run.organizationId ?? null) !== scope.organizationId) return null
  return run.kind === 'subject_anonymize' || run.kind === 'subject_delete' ? run : null
}

function erasureModeForRun(run: DataExitRun): 'hard_delete' | 'anonymize' {
  return run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
}

function summarize(run: DataExitRun): DataExitSubjectRunSummary {
  return {
    runId: run.id,
    kind: run.kind,
    action: erasureModeForRun(run),
    status: run.status,
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    originKey: run.originKey ?? null,
    progressJobId: run.progressJobId ?? null,
    requiresIndependentApproval: run.status === 'pending_approval',
    appliedEffects: run.status === 'completed' || Boolean(run.erasureCheckpoint?.effectsStarted || run.erasureCheckpoint?.domainEffectsCommitted),
    archiveExpired: false,
    retentionExpiresAt: null,
    createdAt: run.createdAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    errorCode: run.errorCode ?? null,
    retryable: run.status === 'incomplete' || run.status === 'failed',
  }
}

export function createDataExitSubjectErasureDelegate(deps: DataExitSubjectErasureServiceDeps): DataExitSubjectErasureDelegate {
  const service = createDataExitSubjectErasureService(deps)

  const loadOrganizationCandidates = async (
    scope: DataExitSubjectScope,
  ): Promise<Array<{ id: string; ancestorIds: string[] | null }> | null> => {
    const forked = typeof deps.em?.fork === 'function' ? deps.em.fork() : deps.em
    const connection = typeof forked?.getConnection === 'function' ? forked.getConnection() : null
    if (!connection || typeof connection.execute !== 'function') return null
    const query = scope.organizationId
      ? 'select id, ancestor_ids as "ancestorIds" from organizations where tenant_id = ? and id = ?'
      : 'select id, ancestor_ids as "ancestorIds" from organizations where tenant_id = ?'
    const params = scope.organizationId ? [scope.tenantId, scope.organizationId] : [scope.tenantId]
    const rows = (await connection.execute(query, params)) as Array<{ id: string; ancestorIds?: string[] | null }>
    return rows.map((row) => ({
      id: String(row.id),
      ancestorIds: Array.isArray(row.ancestorIds) ? row.ancestorIds.map(String) : null,
    }))
  }

  const requireScopeFeatures = async (
    actor: DataExitSubjectActor,
    scope: DataExitSubjectScope,
    features: readonly string[],
    errorCode: DataExitSubjectErrorCode = 'forbidden',
  ): Promise<void> => {
    if (actor.isSuperAdmin && !actor.isApiKey) {
      requireActorFeatures(actor, features, errorCode)
      return
    }
    const sameOrganization = (actor.organizationId ?? null) === (scope.organizationId ?? null)
    if (sameOrganization) {
      requireActorFeatures(actor, features, errorCode)
    }

    const rbac = tryResolve<RbacLike>(deps.container, 'rbacService')
    if (rbac && actor.userId) {
      if (typeof rbac.resolveFeatureOrganizationAccess === 'function') {
        const featureAccess = await rbac.resolveFeatureOrganizationAccess(actor.userId, features, {
          tenantId: scope.tenantId,
        })
        if (featureAccess.unrestricted) return
        if (typeof featureAccess.filterOrganizationIds === 'function') {
          const organizations = await loadOrganizationCandidates(scope)
          if (organizations !== null) {
            const visible = new Set(featureAccess.filterOrganizationIds(organizations))
            const allowed = scope.organizationId
              ? visible.has(scope.organizationId)
              : organizations.length > 0 && organizations.every((org) => visible.has(org.id))
            if (!allowed) throw new DataExitSubjectError(errorCode)
            return
          }
          if (typeof rbac.loadAcl !== 'function') {
            throw new DataExitSubjectError(errorCode)
          }
        } else if (Array.isArray(featureAccess.allowedOrganizationIds)) {
          if (!scope.organizationId || !featureAccess.allowedOrganizationIds.includes(scope.organizationId)) {
            throw new DataExitSubjectError(errorCode)
          }
          return
        } else if (Array.isArray(featureAccess.organizationIds)) {
          if (!scope.organizationId || !featureAccess.organizationIds.includes(scope.organizationId)) {
            throw new DataExitSubjectError(errorCode)
          }
          return
        } else {
          throw new DataExitSubjectError(errorCode)
        }
      }

      if (typeof rbac.loadAcl === 'function') {
        const acl = await rbac.loadAcl(actor.userId, {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          ...(scope.organizationId === null ? { tenantWide: true } : {}),
        })
        const aclSuperAdmin = acl.isSuperAdmin && !actor.isApiKey
        if (!authorizeFeatures([...features], {
          grantedFeatures: acl.features,
          unrestricted: aclSuperAdmin,
        })) {
          throw new DataExitSubjectError(errorCode)
        }
        if (!aclSuperAdmin && acl.organizations !== null && !acl.organizations.includes('__all__')) {
          if (!scope.organizationId || !acl.organizations.includes(scope.organizationId)) {
            throw new DataExitSubjectError(errorCode)
          }
        }
        return
      }
    }

    if (actor.organizationId !== null && !sameOrganization) {
      throw new DataExitSubjectError(errorCode)
    }
    requireActorFeatures(actor, features, errorCode)
  }

  const policyRequired = async ({ tenantId }: DataExitSubjectScope) => {
    try {
      return await isTwoPersonErasureApprovalRequired(deps.container, tenantId)
    } catch (error) {
      if (error instanceof DataExitError && error.code === 'erasure_policy_unavailable') {
        throw new DataExitSubjectError('erasure_runner_unavailable')
      }
      throw error
    }
  }

  const preview: DataExitSubjectErasureDelegate['previewErasure'] = async (actor, input) => {
    const caller = operator(actor, input.scope)
    await requireScopeFeatures(actor, input.scope, [DATA_EXIT_ACTION_REQUIRED_FEATURE[input.action]])
    let result: Awaited<ReturnType<typeof service.previewErasure>>
    try {
      result = await service.previewErasure(caller, {
        mode: input.action,
        target: { subjects: input.subjects },
      })
    } catch (error) {
      mapErasureTargetAuthError(error, 'forbidden')
    }
    return {
      planReference: result.planHash,
      planDigest: result.planDigest,
      action: input.action,
      scope: input.scope,
      subjects: input.subjects.map(({ kind, id }) => ({ kind, id })),
      modules: result.classes.map((entry) => ({
        moduleId: entry.moduleId,
        classId: entry.classId,
        records: entry.deleted + entry.anonymized,
        files: entry.filesToDelete,
        bytes: null,
        retained: entry.retained.length > 0,
        blocked: entry.blockers.length > 0,
      })),
      retainedCategories: result.classes.flatMap((entry) => entry.retained.map((retained) => ({
        moduleId: entry.moduleId,
        category: retained.table,
        reason: retained.reason,
      }))),
      blockers: result.blockers.map((blocker) => ({
        moduleId: blocker.moduleId,
        code: blocker.reason,
        reason: blocker.reason,
      })),
      totals: { records: result.totals.deleted + result.totals.anonymized, files: result.totals.filesToDelete, bytes: 0 },
      requiresIndependentApproval: await policyRequired(input.scope),
      expiresAt: result.expiresAt,
    }
  }

  return {
    isTwoPersonApprovalRequired: policyRequired,
    previewErasure: preview,

    async verifyPlanReference(actor, input) {
      const token = decodePlanHashToken(input.planReference, deps.secret)
      if (!token || token.purpose !== 'submit' || (token.mode !== 'anonymize' && token.mode !== 'hard_delete')) {
        throw new DataExitSubjectError('invalid_plan')
      }
      if (token.exp <= (deps.now?.() ?? new Date()).getTime()) throw new DataExitSubjectError('plan_expired')
      if (token.tenantId !== input.scope.tenantId || token.organizationId !== input.scope.organizationId ||
        token.actorUserId !== actor.userId || token.hardDeletePolicy !== 'strict' ||
        (input.expectedAction && token.mode !== input.expectedAction)) {
        throw new DataExitSubjectError('plan_mismatch')
      }
      const fresh = await preview(actor, { ...input, action: token.mode })
      if (fresh.planDigest !== token.digest) throw new DataExitSubjectError('plan_mismatch')
      return { ...fresh, planReference: input.planReference, expiresAt: new Date(token.exp).toISOString() }
    },

    async admitErasure(input) {
      const caller = operator(input.actor, input.scope)
      await requireScopeFeatures(input.actor, input.scope, [DATA_EXIT_ACTION_REQUIRED_FEATURE[input.action]])
      const existing = scopedRun(await findRunByOriginKey(deps.em, input.scope.tenantId, input.originKey), input.scope)
      if (existing && summarize(existing).action === input.action) {
        return { run: summarize(existing), created: false }
      }
      const target = { subjects: input.subjects }
      let fresh: Awaited<ReturnType<typeof service.previewErasure>>
      try {
        fresh = await service.previewErasure(caller, { mode: input.action, target })
      } catch (error) {
        mapErasureTargetAuthError(error, 'forbidden')
      }
      if (fresh.planDigest !== input.planDigest) throw new DataExitSubjectError('plan_mismatch')
      if (!fresh.canApply) throw new DataExitSubjectError('plan_blocked')
      try {
        const admitted = await service.submitErasure(caller, {
          mode: input.action,
          target,
          planHash: input.planReference,
          confirmationText: fresh.confirmationPhrase,
        }, { key: input.originKey, ref: input.originRef })
        const run = scopedRun(await findRun(deps.em, admitted.runId), input.scope)
        if (!run) throw new DataExitSubjectError('run_not_found')
        return { run: summarize(run), created: admitted.created === true }
      } catch (error) {
        if (error instanceof DataExitError && error.code === 'erasure_forbidden') {
          throw new DataExitSubjectError('forbidden', error.message, 403)
        }
        if (error instanceof DataExitError && error.code === 'not_found') {
          throw new DataExitSubjectError('run_not_found', error.message, 404)
        }
        if (error instanceof DataExitError && error.code === 'plan_stale') {
          throw new DataExitSubjectError('plan_mismatch')
        }
        if (error instanceof DataExitError && error.code === 'already_in_progress') {
          throw new DataExitSubjectError('run_limit')
        }
        if (error instanceof DataExitError && error.code === 'blocked') {
          throw new DataExitSubjectError('plan_blocked')
        }
        throw error
      }
    },

    async findRunByOriginKey(actor, scope, originKey) {
      assertActorScope(actor, scope)
      const run = scopedRun(await findRunByOriginKey(deps.em, scope.tenantId, originKey), scope)
      if (!run) return null
      const summary = summarize(run)
      await requireScopeFeatures(
        actor,
        scope,
        requiredFeaturesForErasureMode(erasureModeForRun(run), run.erasurePolicy ?? 'strict'),
      )
      return summary
    },

    async getRunStatus(actor, scope, runId) {
      assertActorScope(actor, scope)
      const run = scopedRun(await findRun(deps.em, runId), scope)
      if (!run) return null
      const summary = summarize(run)
      await requireScopeFeatures(
        actor,
        scope,
        requiredFeaturesForErasureMode(erasureModeForRun(run), run.erasurePolicy ?? 'strict'),
      )
      return summary
    },

    async approveRun(actor, { scope, runId, approvalProof }) {
      if (actor.isApiKey || (typeof actor.userId === 'string' && actor.userId.trim().toLowerCase().startsWith('api_key:'))) {
        throw new DataExitSubjectError('approval_forbidden')
      }
      const caller = operator(actor, scope)
      await requireScopeFeatures(actor, scope, [DATA_EXIT_ERASURE_APPROVE_FEATURE], 'approval_forbidden')
      const run = scopedRun(await findRun(deps.em, runId), scope)
      if (!run) throw new DataExitSubjectError('run_not_found')
      await requireScopeFeatures(
        actor,
        scope,
        [DATA_EXIT_ERASURE_APPROVE_FEATURE, ...requiredFeaturesForErasureMode(erasureModeForRun(run), run.erasurePolicy ?? 'strict')],
        'approval_forbidden',
      )
      try {
        const fresh = await service.approvalPreview(caller, run)
        await service.approveErasure(caller, run, {
          freshPlanHash: approvalProof,
          confirmationText: fresh.confirmationPhrase,
        })
      } catch (error) {
        if (error instanceof DataExitError) {
          if (error.code === 'erasure_forbidden') {
            throw new DataExitSubjectError('approval_forbidden', error.message, 403)
          }
          if (error.code === 'not_found') {
            throw new DataExitSubjectError('run_not_found', error.message, 404)
          }
          if (
            error.code === 'self_approval_forbidden' ||
            error.code === 'approval_requester_unknown' ||
            error.code === 'api_key_approval_forbidden'
          ) {
            throw new DataExitSubjectError('approval_forbidden')
          }
          if (error.code === 'blocked') {
            throw new DataExitSubjectError('plan_blocked', error.message)
          }
          throw new DataExitSubjectError('approval_invalid')
        }
        throw error
      }
      const updated = scopedRun(await findRun(deps.em, runId), scope)
      if (!updated) throw new DataExitSubjectError('run_not_found')
      return summarize(updated)
    },

    async retryRun(actor, { scope, runId }) {
      const caller = operator(actor, scope)
      const run = scopedRun(await findRun(deps.em, runId), scope)
      if (!run) throw new DataExitSubjectError('run_not_found')
      const summary = summarize(run)
      await requireScopeFeatures(
        actor,
        scope,
        requiredFeaturesForErasureMode(erasureModeForRun(run), run.erasurePolicy ?? 'strict'),
      )
      if (!summary.retryable) throw new DataExitSubjectError('retry_unavailable')
      try {
        await service.retryErasure(caller, run)
      } catch (error) {
        if (error instanceof DataExitError && error.code === 'erasure_forbidden') {
          throw new DataExitSubjectError('forbidden', error.message, 403)
        }
        if (error instanceof DataExitError && error.code === 'not_found') {
          throw new DataExitSubjectError('run_not_found', error.message, 404)
        }
        if (error instanceof DataExitError && error.code === 'blocked') {
          throw new DataExitSubjectError('plan_blocked', error.message)
        }
        if (error instanceof DataExitError && error.code === 'not_retryable') {
          throw new DataExitSubjectError('retry_unavailable')
        }
        throw error
      }
      const updated = scopedRun(await findRun(deps.em, runId), scope)
      if (!updated) throw new DataExitSubjectError('run_not_found')
      return summarize(updated)
    },
  }
}
