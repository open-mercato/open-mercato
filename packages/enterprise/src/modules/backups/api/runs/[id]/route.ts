import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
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
import { backupTargetFingerprint, getBackupTargetProviderId } from '../../../lib/storageTarget'
import { claimBackupDeletion, executeBackupDeletion, reportBackupDeletionError } from '../../../lib/deletionService'
import {
  enqueueBackupRun,
  getResumeWorkspaceHint,
  reconcileStaleAndFindActiveRun,
  serializeBackupRun,
} from '../../../lib/runService'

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
    ? await getResumeWorkspaceHint(config, run)
    : { available: false, mode: 'none' as const }

  return backupsJsonResponse({
    run: serializeBackupRun(run, {
      canResume: workspace.available,
      isNewestCompleted: newestCompleted?.id === run.id,
      activeTargetFingerprint: config.target ? backupTargetFingerprint(config.target) : null,
      activeProviderId: getBackupTargetProviderId(config.target),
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
  const runId = parsedId.data.id
  const deletion = await claimBackupDeletion(ctx.em, runId, config)
  if (deletion.kind === 'not_found') {
    return backupsApiError('not_found', 404)
  }
  if (deletion.kind === 'running') {
    return backupsApiError('backup_running', 409, { activeRunId: runId })
  }
  if (deletion.kind === 'newest') {
    return backupsApiError('cannot_delete_newest_completed', 409)
  }
  if (deletion.kind === 'verifying') {
    return backupsApiError('verify_already_running', 409)
  }
  if (deletion.kind === 'target_unavailable') {
    return backupsApiError('backup_not_configured', 412)
  }
  if (deletion.kind !== 'claimed') {
    return backupsJsonResponse({ id: runId, status: 'deleted' })
  }
  const job = {
    runId,
    deletionId: deletion.claim.id,
    tenantId: ctx.tenantId,
    userId: ctx.auth.isApiKey ? null : ctx.auth.sub,
  }
  if (deletion.claim.workerOwned) {
    try {
      await enqueueBackupRun(job)
    } catch (error) {
      reportBackupDeletionError(error, runId, 'backups.delete_enqueue_failed')
      return backupsApiError('enqueue_failed', 503)
    }
    await guarded.afterSuccess()
    return backupsJsonResponse({ id: runId, status: 'deletion_queued' }, { status: 202 })
  }
  try {
    await executeBackupDeletion(ctx.em, job, config, { workerOwned: false })
  } catch {
    return backupsApiError('artifact_delete_failed', 502)
  }
  await guarded.afterSuccess()
  return backupsJsonResponse({ id: runId, status: 'deleted' })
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
        {
          status: 202,
          description: 'Deletion queued on the backup worker volume',
          schema: z.object({ id: z.string().uuid(), status: z.literal('deletion_queued') }),
        },
        { status: 404, description: 'Run not found', schema: backupsErrorSchema },
        { status: 409, description: 'Refused for running or newest completed backup', schema: backupsErrorSchema },
        { status: 412, description: 'Backup target not configured', schema: backupsErrorSchema },
      ],
    },
  },
}
