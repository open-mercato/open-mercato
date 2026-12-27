import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import {
  DATA_EXIT_ACTION_REQUIRED_FEATURE,
  DATA_EXIT_ERASURE_APPROVE_FEATURE,
  DataExitSubjectError,
  type DataExitSubjectActor,
  type DataExitSubjectErasureDelegate,
  type DataExitSubjectRunSummary,
  type DataExitSubjectScope,
} from '../../../lib/data-exit-subject-contract'
import type { DataExitRun } from '../data/entities'
import { isTwoPersonErasureApprovalRequired } from './erasureApprovalPolicy'
import { findRun, findRunByOriginKey } from './runStore'
import { createDataExitSubjectErasureService, type DataExitSubjectErasureServiceDeps } from './subjectErasureService'
import { assertActorScope } from './subjectService'
import { decodePlanHashToken } from './subjectErasurePlanner'
import { DataExitError } from './tableJsonExporter'

function requireFeature(actor: DataExitSubjectActor, feature: string) {
  if (!authorizeFeatures([feature], {
    grantedFeatures: actor.features,
    unrestricted: actor.isSuperAdmin && !actor.isApiKey,
  })) {
    throw new DataExitSubjectError('forbidden')
  }
}

function operator(actor: DataExitSubjectActor, scope: DataExitSubjectScope) {
  assertActorScope(actor, scope)
  if (!actor.userId) throw new DataExitSubjectError('forbidden')
<<<<<<< HEAD
  return { ...scope, actorUserId: actor.userId, isApiKey: actor.isApiKey, via: 'api' as const }
=======
  return {
    ...scope,
    actorUserId: actor.userId,
    actorTenantId: actor.tenantId,
    actorOrganizationId: actor.organizationId,
    allowedOrganizationIds: actor.allowedOrganizationIds,
    isApiKey: Boolean(actor.isApiKey) || actor.userId.trim().toLowerCase().startsWith('api_key:'),
    via: 'api' as const,
  }
>>>>>>> c33f79f07e (fix(data_exit): enforce superadmin and user target guards in subject erasure (#13877) (#14408))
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

function summarize(run: DataExitRun): DataExitSubjectRunSummary {
  return {
    runId: run.id,
    kind: run.kind,
    action: run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize',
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
<<<<<<< HEAD
    requireFeature(actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[input.action])
    const result = await service.previewErasure(operator(actor, input.scope), {
      mode: input.action,
      target: { subjects: input.subjects },
    })
=======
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
>>>>>>> c33f79f07e (fix(data_exit): enforce superadmin and user target guards in subject erasure (#13877) (#14408))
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
      requireFeature(input.actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[input.action])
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
      requireFeature(actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[summary.action])
      return summary
    },

    async getRunStatus(actor, scope, runId) {
      assertActorScope(actor, scope)
      const run = scopedRun(await findRun(deps.em, runId), scope)
      if (!run) return null
      const summary = summarize(run)
      requireFeature(actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[summary.action])
      return summary
    },

    async approveRun(actor, { scope, runId, approvalProof }) {
      if (actor.isApiKey) throw new DataExitSubjectError('approval_forbidden')
      const caller = operator(actor, scope)
      requireFeature(actor, DATA_EXIT_ERASURE_APPROVE_FEATURE)
      const run = scopedRun(await findRun(deps.em, runId), scope)
      if (!run) throw new DataExitSubjectError('run_not_found')
      requireFeature(actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[summarize(run).action])
      try {
        const fresh = await service.approvalPreview(caller, run)
        await service.approveErasure(caller, run, {
          freshPlanHash: approvalProof,
          confirmationText: fresh.confirmationPhrase,
        })
      } catch (error) {
        if (error instanceof DataExitError) {
<<<<<<< HEAD
          throw new DataExitSubjectError(error.code === 'self_approval_forbidden' ? 'approval_forbidden' : 'approval_invalid')
=======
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
>>>>>>> c33f79f07e (fix(data_exit): enforce superadmin and user target guards in subject erasure (#13877) (#14408))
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
      requireFeature(actor, DATA_EXIT_ACTION_REQUIRED_FEATURE[summarize(run).action])
      if (!summarize(run).retryable) throw new DataExitSubjectError('retry_unavailable')
      try {
        await service.retryErasure(caller, run)
      } catch (error) {
<<<<<<< HEAD
=======
        if (error instanceof DataExitError && error.code === 'erasure_forbidden') {
          throw new DataExitSubjectError('forbidden', error.message, 403)
        }
        if (error instanceof DataExitError && error.code === 'not_found') {
          throw new DataExitSubjectError('run_not_found', error.message, 404)
        }
        if (error instanceof DataExitError && error.code === 'blocked') {
          throw new DataExitSubjectError('plan_blocked', error.message)
        }
>>>>>>> c33f79f07e (fix(data_exit): enforce superadmin and user target guards in subject erasure (#13877) (#14408))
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
