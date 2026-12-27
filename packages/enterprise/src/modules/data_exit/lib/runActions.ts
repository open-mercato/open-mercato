import { NextResponse } from 'next/server'
import { dataExitRunIdSchema } from '../data/validators'
import type { DataExitRun } from '../data/entities'
import {
  apiError,
  authorizeRunAction,
  handleErasureTargetAuthError,
  isApiKeyAuth,
  loadAccessibleRun,
  requiredFeaturesForErasureMode,
  resolveDataExitRequest,
  runDataExitGuards,
  type DataExitRequestContext,
} from './apiContext'
<<<<<<< HEAD
=======
import { isErasureRunKind } from './constants'
import { runProfile } from './gdprReturn'
>>>>>>> c33f79f07e (fix(data_exit): enforce superadmin and user target guards in subject erasure (#13877) (#14408))
import type { RunTransition } from './runStore'
import { assertOperatorCanEraseAuthUserTargets } from './subjectErasureUserGuard'

export async function handleRunAction(
  req: Request,
  id: string,
  action: 'cancel' | 'resume',
  transition: (ctx: DataExitRequestContext, run: DataExitRun) => Promise<RunTransition>,
  afterTransition: (ctx: DataExitRequestContext, before: DataExitRun['status'], run: DataExitRun, enqueue: boolean) => Promise<void>,
) {
  if (!dataExitRunIdSchema.safeParse(id).success) return apiError('not_found', 404)
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const run = await loadAccessibleRun(ctx, id)
  if (!run) return apiError('not_found', 404)
  if (!(await authorizeRunAction(ctx, run, action))) {
    const code =
      run.kind === 'subject'
        ? 'subject_forbidden'
        : action === 'resume' && run.mode === 'plain'
          ? 'plain_forbidden'
          : 'forbidden'
    return apiError(code, 403)
  }
  if (isErasureRunKind(run.kind)) {
    const mode = run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
    try {
      await assertOperatorCanEraseAuthUserTargets({
        container: ctx.container,
        em: ctx.em,
        operator: {
          actorUserId: ctx.auth.sub,
          isApiKey: isApiKeyAuth(ctx.auth),
          actorTenantId: ctx.auth.tenantId ?? null,
          actorOrganizationId: ctx.auth.orgId ?? null,
          allowedOrganizationIds: ctx.access.allowedOrganizationIds,
          tenantId: run.tenantId,
          organizationId: run.organizationId ?? null,
        },
        subjects: run.subjectRequest?.subjects,
        subjectKeys: Array.isArray(run.subjectKeys) ? run.subjectKeys : undefined,
        identifiers: run.subjectRequest?.identifiers,
        requiredFeatures: requiredFeaturesForErasureMode(mode, run.erasurePolicy ?? 'strict'),
      })
    } catch (error) {
      const authResponse = await handleErasureTargetAuthError(error)
      if (authResponse) return authResponse
      throw error
    }
  }
  const guarded = await runDataExitGuards(ctx, req, {
    resourceId: run.id,
    operation: 'update',
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    payload: { action },
  })
  if (!guarded.ok) return guarded.response
  const before = run.status
  const result = await transition(ctx, run)
  if (!result.ok) return apiError(result.code, 409)
  await afterTransition(ctx, before, result.run, result.enqueue)
  await guarded.afterSuccess()
  return NextResponse.json({ id: result.run.id, status: result.run.status, cancelRequested: result.run.cancelRequested })
}
