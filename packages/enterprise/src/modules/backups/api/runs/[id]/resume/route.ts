import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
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
  hasLocalWorkspaceForRun,
  reconcileStaleAndFindActiveRun,
  type ProgressServiceLike,
} from '../../../../lib/runService'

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

  const activeRun = await reconcileStaleAndFindActiveRun(ctx.em, config.heartbeatStaleMs)
  if (activeRun) {
    return backupsApiError('backup_running', 409, { activeRunId: activeRun.id })
  }

  const fork = ctx.em.fork()
  const run = await fork.findOne(BackupRun, { id: parsedId.data.id })
  if (!run) {
    return backupsApiError('not_found', 404)
  }

  if (!run.resumable || (run.status !== 'failed' && run.status !== 'interrupted')) {
    return backupsApiError('not_resumable', 409)
  }

  const workspace = await hasLocalWorkspaceForRun(config, run)
  if (!workspace.available) {
    return backupsApiError('workspace_unavailable', 409)
  }

  let progressJobId: string | null = null
  const progressService = tryResolve<ProgressServiceLike>(ctx.container, 'progressService')
  if (progressService && ctx.tenantId) {
    try {
      const createdJob = await progressService.createJob(
        {
          jobType: 'backups.run.resume',
          name: run.label ? `Resume: ${run.label}` : 'Resume database backup',
          description: 'Resuming encrypted whole-database backup from local journal',
          cancellable: false,
          meta: { trigger: 'manual', resume: true, runId: run.id },
        },
        {
          tenantId: ctx.tenantId,
          organizationId: null,
          userId: ctx.auth.isApiKey ? null : ctx.auth.sub,
        },
      )
      progressJobId = createdJob.id
    } catch {
      progressJobId = null
    }
  }

  run.status = 'pending'
  run.errorCode = null
  run.progressJobId = progressJobId
  await fork.flush()

  await enqueueBackupRun({
    runId: run.id,
    trigger: 'manual',
    resume: true,
    progressJobId,
    tenantId: ctx.tenantId,
    userId: ctx.auth.isApiKey ? null : ctx.auth.sub,
  })

  await guarded.afterSuccess()

  return backupsJsonResponse(
    {
      runId: run.id,
      progressJobId,
      mode: workspace.mode,
    },
    { status: 202 },
  )
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Backups',
  summary: 'Resume an interrupted or failed resumable backup run',
  methods: {
    POST: {
      summary: 'Resume a resumable backup run when its local workspace is present',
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
