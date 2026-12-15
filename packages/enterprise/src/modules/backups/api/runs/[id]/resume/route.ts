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
import { closeBackupConfigDrivers, resolveBackupConfig } from '../../../../lib/config'
import {
  enqueueBackupRun,
  claimBackupResume,
  withBackupSingleFlightLock,
} from '../../../../lib/runService'

const logger = createLogger('backups').child({ component: 'api.runs.resume' })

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
    payload: { action: 'resume', id: parsedId.data.id },
  })
  if (!guarded.ok) return guarded.response

  const config = await resolveBackupConfig(process.env, { describeOnly: true })
  try {
    if (!config.configured) {
      return backupsApiError('backup_not_configured', 412, { missing: config.missing })
    }

    const claim = await claimBackupResume(ctx.em, parsedId.data.id, config)

    if (claim.kind === 'running') {
      return backupsApiError('backup_running', 409, {
        activeRunId: claim.activeRunId,
        destinationId: claim.destinationId,
      })
    }
    if (claim.kind === 'not_found') {
      return backupsApiError('not_found', 404)
    }
    if (claim.kind === 'not_resumable') {
      return backupsApiError('not_resumable', 409)
    }
    if (claim.kind === 'workspace_unavailable') {
      return backupsApiError('workspace_unavailable', 409)
    }

    try {
      await enqueueBackupRun({
        runId: claim.runId,
        destinationId: claim.destinationId,
        trigger: 'manual',
        resume: true,
        resumeRequestedAt: claim.resumeRequestedAt,
        tenantId: ctx.tenantId,
        userId: ctx.auth.isApiKey ? null : ctx.auth.sub,
      })
    } catch (error) {
      logger.error('Failed to enqueue backup resume run', { runId: claim.runId, err: error })
      reportTelemetryError(error, {
        module: 'backups',
        code: 'backups.enqueue_failed',
        attributes: { runId: claim.runId, resume: true },
      })
      await withBackupSingleFlightLock(ctx.em, async (tx) => {
        const row = await tx.findOne(BackupRun, { id: claim.runId })
        if (row?.status === 'pending' && row.lastHeartbeatAt?.toISOString() === claim.resumeRequestedAt) {
          row.status = claim.previousStatus
          row.errorCode = claim.previousErrorCode
          row.enqueueSequence = claim.previousEnqueueSequence
          row.resumable = true
          await tx.flush()
        }
      })
      return backupsApiError('enqueue_failed', 503)
    }

    await guarded.afterSuccess()

    return backupsJsonResponse(
      {
        runId: claim.runId,
        progressJobId: null,
        mode: claim.mode,
      },
      { status: 202 },
    )
  } finally {
    await closeBackupConfigDrivers(config)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Backups',
  summary: 'Resume an interrupted or failed resumable backup run',
  methods: {
    POST: {
      summary: 'Queue resume on the worker recovery volume',
      responses: [
        {
          status: 202,
          description: 'Backup resume queued',
          schema: z.object({
            runId: z.string().uuid(),
            progressJobId: z.string().uuid().nullable(),
            mode: z.enum(['partial', 'upload-only']),
          }),
        },
        { status: 404, description: 'Run not found', schema: backupsErrorSchema },
        { status: 409, description: 'Not resumable, workspace missing, or destination busy', schema: backupsErrorSchema },
        { status: 412, description: 'Backups not configured', schema: backupsErrorSchema },
      ],
    },
  },
}
