import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../../../../data/entities'
import { backupRunIdParamSchema } from '../../../../data/validators'
import { backupsErrorSchema } from '../../../../lib/apiSchemas'
import {
  authorizeBackupsRequest,
  backupsApiError,
  backupsJsonResponse,
  runBackupsMutationGuards,
} from '../../../../lib/authorization'
import { resolveBackupConfig } from '../../../../lib/config'
import { enqueueBackupVerify, withBackupSingleFlightLock } from '../../../../lib/runService'
import { hasLiveBackupVerification, reserveBackupVerification } from '../../../../lib/verifyAttempt'

const logger = createLogger('backups').child({ component: 'api.runs.verify' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['backups.manage'] },
}

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> | { id: string } },
) {
  const authorized = await authorizeBackupsRequest(req, ['backups.manage'])
  if (!authorized.ok) return authorized.response
  const { ctx } = authorized

  const params = await context.params
  const parsedId = backupRunIdParamSchema.safeParse(params)
  if (!parsedId.success) {
    return backupsApiError('not_found', 404)
  }

  const guarded = await runBackupsMutationGuards(ctx, req, {
    resourceId: parsedId.data.id,
    operation: 'update',
    payload: { action: 'verify', id: parsedId.data.id },
  })
  if (!guarded.ok) return guarded.response

  const config = await resolveBackupConfig()
  if (!config.target) {
    return backupsApiError('backup_not_configured', 412, { missing: config.missing })
  }

  const claim = await withBackupSingleFlightLock(ctx.em, async (tx) => {
    const run = await tx.findOne(BackupRun, { id: parsedId.data.id })
    if (!run) {
      return { kind: 'not_found' as const }
    }
    if (run.status !== 'completed' || run.deletionClaim || !run.manifestSha256 || !run.storagePrefix) {
      return { kind: 'cannot_verify' as const }
    }
    const now = new Date()
    if (hasLiveBackupVerification(run, config.heartbeatStaleMs, now)) {
      return { kind: 'already_running' as const }
    }
    const previousVerifyStatus = run.verifyStatus === 'running' ? 'failed' : run.verifyStatus
    const attemptId = reserveBackupVerification(run, now)
    await tx.flush()
    return { kind: 'claimed' as const, runId: run.id, attemptId, previousVerifyStatus }
  })

  if (claim.kind === 'not_found') {
    return backupsApiError('not_found', 404)
  }
  if (claim.kind === 'cannot_verify') {
    return backupsApiError('cannot_verify', 409)
  }
  if (claim.kind === 'already_running') {
    return backupsApiError('verify_already_running', 409)
  }

  try {
    await enqueueBackupVerify({
      runId: claim.runId,
      attemptId: claim.attemptId,
      tenantId: ctx.tenantId,
      userId: ctx.auth.isApiKey ? null : ctx.auth.sub,
    })
  } catch (error) {
    logger.error('Failed to enqueue backup verification', { runId: claim.runId, err: error })
    reportTelemetryError(error, {
      module: 'backups',
      code: 'backups.enqueue_failed',
      attributes: { runId: claim.runId, verify: true },
    })
    await ctx.em.fork().nativeUpdate(
      BackupRun,
      {
        id: claim.runId,
        status: 'completed',
        deletionClaim: null,
        verifyStatus: 'running',
        verifyAttemptId: claim.attemptId,
        verifyStartedAt: null,
      },
      { verifyStatus: claim.previousVerifyStatus, verifyHeartbeatAt: null, updatedAt: new Date() },
    )
    return backupsApiError('enqueue_failed', 503)
  }

  await guarded.afterSuccess()

  return backupsJsonResponse({ runId: claim.runId }, { status: 202 })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Backups',
  summary: 'Queue offline verification for a completed backup run',
  methods: {
    POST: {
      summary: 'Enqueue offline archive verification',
      responses: [
        {
          status: 202,
          description: 'Verification queued',
          schema: z.object({ runId: z.string().uuid() }),
        },
        { status: 404, description: 'Run not found', schema: backupsErrorSchema },
        { status: 409, description: 'Run not verifiable or verification already running', schema: backupsErrorSchema },
        { status: 412, description: 'Backup target not configured', schema: backupsErrorSchema },
      ],
    },
  },
}
