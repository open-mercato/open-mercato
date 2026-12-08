import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../../../data/entities'
import { backupRunIdParamSchema } from '../../../data/validators'
import { backupRunDtoSchema, backupsErrorSchema } from '../../../lib/apiSchemas'
import {
  authorizeBackupsRequest,
  backupsApiError,
  backupsJsonResponse,
  runBackupsMutationGuards,
} from '../../../lib/authorization'
import { resolveBackupConfig } from '../../../lib/config'
import {
  hasLocalWorkspaceForRun,
  reconcileStaleAndFindActiveRun,
  serializeBackupRun,
} from '../../../lib/runService'
import { createBackupArtifactStorage } from '../../../lib/storage'

const logger = createLogger('backups').child({ component: 'api.runs.detail' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['backups.view'] },
  DELETE: { requireAuth: true, requireFeatures: ['backups.manage'] },
}

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> | { id: string } },
) {
  const authorized = await authorizeBackupsRequest(req, ['backups.view'])
  if (!authorized.ok) return authorized.response
  const { ctx } = authorized

  const params = await context.params
  const parsedId = backupRunIdParamSchema.safeParse(params)
  if (!parsedId.success) {
    return backupsApiError('not_found', 404)
  }

  const config = await resolveBackupConfig()
  await reconcileStaleAndFindActiveRun(ctx.em, config.heartbeatStaleMs)

  const fork = ctx.em.fork()
  const [run, newestCompleted] = await Promise.all([
    fork.findOne(BackupRun, { id: parsedId.data.id }),
    ctx.em.fork().findOne(
      BackupRun,
      { status: 'completed' },
      { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
    ),
  ])

  if (!run) {
    return backupsApiError('not_found', 404)
  }

  const workspace = run.resumable
    ? await hasLocalWorkspaceForRun(config, run)
    : { available: false, mode: 'none' as const }

  return backupsJsonResponse({
    run: serializeBackupRun(run, {
      canResume: workspace.available,
      isNewestCompleted: newestCompleted?.id === run.id,
    }),
  })
}

export async function DELETE(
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
    operation: 'delete',
    payload: { id: parsedId.data.id },
  })
  if (!guarded.ok) return guarded.response

  const config = await resolveBackupConfig()
  await reconcileStaleAndFindActiveRun(ctx.em, config.heartbeatStaleMs)

  const fork = ctx.em.fork()
  const run = await fork.findOne(BackupRun, { id: parsedId.data.id })
  if (!run) {
    return backupsApiError('not_found', 404)
  }

  if (run.status === 'pending' || run.status === 'running') {
    return backupsApiError('backup_running', 409, { activeRunId: run.id })
  }

  if (run.status === 'completed') {
    const newestCompleted = await ctx.em.fork().findOne(
      BackupRun,
      { status: 'completed' },
      { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
    )
    if (newestCompleted?.id === run.id) {
      return backupsApiError('cannot_delete_newest_completed', 409)
    }
  }

  if (run.storagePrefix) {
    if (!config.target) {
      return backupsApiError('backup_not_configured', 412)
    }
    try {
      const storage = createBackupArtifactStorage(config.target)
      await storage.deleteArtifact(run.storagePrefix)
    } catch (error) {
      logger.error('Failed to delete backup artifact from target storage', {
        runId: run.id,
        err: error,
      })
      reportTelemetryError(error, {
        module: 'backups',
        code: 'backups.delete_artifact_failed',
        attributes: { runId: run.id },
      })
      return backupsApiError('artifact_delete_failed', 502)
    }
  }

  run.status = 'deleted'
  run.resumable = false
  await fork.flush()
  await guarded.afterSuccess()

  return backupsJsonResponse({ id: run.id, status: run.status })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Backups',
  summary: 'Inspect or delete a backup run',
  methods: {
    GET: {
      summary: 'Get a backup run with per-entity progress',
      responses: [
        {
          status: 200,
          description: 'Backup run details',
          schema: z.object({ run: backupRunDtoSchema }),
        },
        { status: 404, description: 'Run not found', schema: backupsErrorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete a backup artifact and mark run deleted',
      responses: [
        {
          status: 200,
          description: 'Backup deleted',
          schema: z.object({ id: z.string().uuid(), status: z.literal('deleted') }),
        },
        { status: 404, description: 'Run not found', schema: backupsErrorSchema },
        { status: 409, description: 'Refused for running or newest completed backup', schema: backupsErrorSchema },
        { status: 412, description: 'Backup target not configured', schema: backupsErrorSchema },
      ],
    },
  },
}
