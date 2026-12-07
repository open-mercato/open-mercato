import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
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
import { enqueueBackupVerify } from '../../../../lib/runService'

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

  const fork = ctx.em.fork()
  const run = await fork.findOne(BackupRun, { id: parsedId.data.id })
  if (!run) {
    return backupsApiError('not_found', 404)
  }

  if (run.status !== 'completed' || !run.manifestSha256 || !run.storagePrefix) {
    return backupsApiError('cannot_verify', 409)
  }

  if (run.verifyStatus === 'running') {
    return backupsApiError('verify_already_running', 409)
  }

  run.verifyStatus = 'running'
  await fork.flush()

  await enqueueBackupVerify({
    runId: run.id,
    tenantId: ctx.tenantId,
    userId: ctx.auth.isApiKey ? null : ctx.auth.sub,
  })

  await guarded.afterSuccess()

  return backupsJsonResponse({ runId: run.id }, { status: 202 })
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
