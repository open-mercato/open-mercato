import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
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
import {
  enqueueBackupRun,
  getResumeWorkspaceHint,
  reconcileStaleAndFindActiveRun,
  withBackupSingleFlightLock,
  type ProgressServiceLike,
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

  const config = await resolveBackupConfig()
  if (!config.configured) {
    return backupsApiError('backup_not_configured', 412, { missing: config.missing })
  }

  const claim = await withBackupSingleFlightLock(ctx.em, async (tx) => {
    const activeRun = await reconcileStaleAndFindActiveRun(
      tx,
      config.heartbeatStaleMs,
      new Date(),
      undefined,
      { useExistingManager: true },
    )
    if (activeRun) {
      return { kind: 'running' as const, activeRunId: activeRun.id }
    }
    const run = await tx.findOne(BackupRun, { id: parsedId.data.id })
    if (!run) {
      return { kind: 'not_found' as const }
    }
    if (!run.resumable || (run.status !== 'failed' && run.status !== 'interrupted')) {
      return { kind: 'not_resumable' as const }
    }
    const workspace = await getResumeWorkspaceHint(config, run)
    if (!workspace.available) {
      return { kind: 'workspace_unavailable' as const }
    }
    const previousStatus = run.status
    const previousErrorCode = run.errorCode
    run.status = 'pending'
    run.errorCode = null
    run.lastHeartbeatAt = new Date()
    await tx.flush()
    return {
      kind: 'claimed' as const,
      runId: run.id,
      label: run.label,
      mode: workspace.mode,
      previousStatus,
      previousErrorCode,
      resumeRequestedAt: run.lastHeartbeatAt.toISOString(),
    }
  })

  if (claim.kind === 'running') {
    return backupsApiError('backup_running', 409, { activeRunId: claim.activeRunId })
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

  let progressJobId: string | null = null
  const progressService = tryResolve<ProgressServiceLike>(ctx.container, 'progressService')
  if (progressService && ctx.tenantId) {
    try {
      const createdJob = await progressService.createJob(
        {
          jobType: 'backups.run.resume',
          name: claim.label ? `Resume: ${claim.label}` : 'Resume database backup',
          description: 'Resuming encrypted whole-database backup from local journal',
          cancellable: false,
          meta: { trigger: 'manual', resume: true, runId: claim.runId },
        },
        {
          tenantId: ctx.tenantId,
          organizationId: null,
          userId: ctx.auth.isApiKey ? null : ctx.auth.sub,
        },
      )
      progressJobId = createdJob.id
      const jobFork = ctx.em.fork()
      const row = await jobFork.findOne(BackupRun, { id: claim.runId })
      if (row) {
        row.progressJobId = progressJobId
        await jobFork.flush()
      }
    } catch {
      progressJobId = null
    }
  }

  try {
    await enqueueBackupRun({
      runId: claim.runId,
      trigger: 'manual',
      resume: true,
      resumeRequestedAt: claim.resumeRequestedAt,
      progressJobId,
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
      progressJobId,
      mode: claim.mode,
    },
    { status: 202 },
  )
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
        { status: 409, description: 'Not resumable, workspace missing, or another run active', schema: backupsErrorSchema },
        { status: 412, description: 'Backups not configured', schema: backupsErrorSchema },
      ],
    },
  },
}
