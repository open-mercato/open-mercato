import { NextResponse } from 'next/server'
import { dataExitRunIdSchema } from '../data/validators'
import type { DataExitRun } from '../data/entities'
import {
  apiError,
  authorizeRunAction,
  loadAccessibleRun,
  resolveDataExitRequest,
  runDataExitGuards,
  type DataExitRequestContext,
} from './apiContext'
import { runProfile } from './gdprReturn'
import type { RunTransition } from './runStore'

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
        : action === 'resume' && (run.mode === 'plain' || runProfile(run) === 'gdpr_return')
          ? 'plain_forbidden'
          : 'forbidden'
    return apiError(code, 403)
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
