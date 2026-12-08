import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../../data/entities'
import { backupCreateRunSchema, backupListRunsQuerySchema } from '../../data/validators'
import { backupRunDtoSchema, backupsErrorSchema } from '../../lib/apiSchemas'
import {
  authorizeBackupsRequest,
  backupsApiError,
  backupsJsonResponse,
  runBackupsMutationGuards,
} from '../../lib/authorization'
import { resolveBackupConfig } from '../../lib/config'
import {
  enqueueBackupRun,
  hasLocalWorkspaceForRun,
  reconcileStaleAndFindActiveRun,
  serializeBackupRun,
  withBackupSingleFlightLock,
  type ProgressServiceLike,
} from '../../lib/runService'

const logger = createLogger('backups').child({ component: 'api.runs' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['backups.view'] },
  POST: { requireAuth: true, requireFeatures: ['backups.manage'] },
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ createdAt: createdAt.toISOString(), id }), 'utf8').toString('base64url')
}

function decodeCursor(raw: string): { createdAt: Date; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      createdAt?: unknown
      id?: unknown
    }
    if (typeof parsed.createdAt !== 'string' || typeof parsed.id !== 'string') return null
    const date = new Date(parsed.createdAt)
    if (Number.isNaN(date.getTime())) return null
    if (!/^[a-f0-9-]{36}$/i.test(parsed.id)) return null
    return { createdAt: date, id: parsed.id }
  } catch {
    return null
  }
}

export async function GET(req: Request) {
  const authorized = await authorizeBackupsRequest(req, ['backups.view'])
  if (!authorized.ok) return authorized.response
  const { ctx } = authorized

  const parsed = backupListRunsQuerySchema.safeParse(
    Object.fromEntries(new URL(req.url).searchParams),
  )
  if (!parsed.success) {
    return backupsApiError('validation_failed', 400, {
      fieldErrors: parsed.error.flatten().fieldErrors,
    })
  }

  const config = await resolveBackupConfig()
  await reconcileStaleAndFindActiveRun(ctx.em, config.heartbeatStaleMs)

  const { pageSize, cursor, status } = parsed.data
  const decodedCursor = cursor ? decodeCursor(cursor) : null
  if (cursor && !decodedCursor) {
    return backupsApiError('validation_failed', 400, {
      fieldErrors: { cursor: ['Invalid cursor'] },
    })
  }

  const fork = ctx.em.fork()
  const where: Record<string, unknown> = {}
  if (status) {
    where.status = status
  }
  if (decodedCursor) {
    where.$or = [
      { createdAt: { $lt: decodedCursor.createdAt } },
      { createdAt: decodedCursor.createdAt, id: { $lt: decodedCursor.id } },
    ]
  }

  const [rows, newestCompleted] = await Promise.all([
    fork.find(BackupRun, where, {
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      limit: pageSize + 1,
    }),
    ctx.em.fork().findOne(
      BackupRun,
      { status: 'completed' },
      { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
    ),
  ])

  const hasMore = rows.length > pageSize
  const pageItems = hasMore ? rows.slice(0, pageSize) : rows
  const nextCursor =
    hasMore && pageItems.length > 0
      ? encodeCursor(pageItems[pageItems.length - 1].createdAt, pageItems[pageItems.length - 1].id)
      : null

  const serialized = await Promise.all(
    pageItems.map(async (row) => {
      const workspace = row.resumable
        ? await hasLocalWorkspaceForRun(config, row)
        : { available: false, mode: 'none' as const }
      return serializeBackupRun(row, {
        canResume: workspace.available,
        isNewestCompleted: newestCompleted?.id === row.id,
      })
    }),
  )

  return backupsJsonResponse({
    items: serialized,
    nextCursor,
    hasMore,
  })
}

export async function POST(req: Request) {
  const authorized = await authorizeBackupsRequest(req, ['backups.manage'])
  if (!authorized.ok) return authorized.response
  const { ctx } = authorized

  const parsed = backupCreateRunSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return backupsApiError('validation_failed', 400, {
      fieldErrors: parsed.error.flatten().fieldErrors,
    })
  }

  const guarded = await runBackupsMutationGuards(ctx, req, {
    resourceId: 'new',
    operation: 'create',
    payload: { ...parsed.data } as Record<string, unknown>,
  })
  if (!guarded.ok) return guarded.response

  const config = await resolveBackupConfig()
  if (!config.configured) {
    return backupsApiError('backup_not_configured', 412, { missing: config.missing })
  }

  const label = typeof guarded.payload.label === 'string' ? guarded.payload.label : parsed.data.label ?? null

  // Atomically check single-flight and create the pending BackupRun under an advisory transaction lock
  const claim = await withBackupSingleFlightLock(ctx.em, async (tx) => {
    const activeRun = await reconcileStaleAndFindActiveRun(
      tx,
      config.heartbeatStaleMs,
      new Date(),
      undefined,
      { useExistingManager: true },
    )
    if (activeRun) {
      return { ok: false as const, activeRunId: activeRun.id }
    }
    const created = tx.create(BackupRun, {
      status: 'pending',
      trigger: 'manual',
      triggeredByUserId: ctx.auth.isApiKey ? null : ctx.auth.sub,
      label,
      progressJobId: null,
      recipientSetFingerprint: config.recipientSetFingerprint,
      resumable: false,
      verifyStatus: 'none',
    })
    tx.persist(created)
    await tx.flush()
    return { ok: true as const, runId: created.id }
  })

  if (!claim.ok) {
    return backupsApiError('backup_running', 409, { activeRunId: claim.activeRunId })
  }

  let progressJobId: string | null = null
  const progressService = tryResolve<ProgressServiceLike>(ctx.container, 'progressService')
  if (progressService && ctx.tenantId) {
    try {
      const createdJob = await progressService.createJob(
        {
          jobType: 'backups.run.create',
          name: label || 'Database backup',
          description: 'Whole-database encrypted backup',
          cancellable: false,
          meta: { trigger: 'manual', runId: claim.runId },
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
    } catch (error) {
      reportTelemetryError(error, {
        module: 'backups',
        code: 'backups.progress_create_failed',
        attributes: { runId: claim.runId },
      })
      progressJobId = null
    }
  }

  try {
    await enqueueBackupRun({
      runId: claim.runId,
      trigger: 'manual',
      progressJobId,
      tenantId: ctx.tenantId,
      userId: ctx.auth.isApiKey ? null : ctx.auth.sub,
      verifyAfter: false,
    })
  } catch (error) {
    logger.error('Failed to enqueue manual backup run', { runId: claim.runId, err: error })
    reportTelemetryError(error, {
      module: 'backups',
      code: 'backups.enqueue_failed',
      attributes: { runId: claim.runId },
    })
    const rollbackFork = ctx.em.fork()
    const failedRow = await rollbackFork.findOne(BackupRun, { id: claim.runId })
    if (failedRow && failedRow.status === 'pending') {
      failedRow.status = 'failed'
      failedRow.finishedAt = new Date()
      failedRow.errorCode = 'enqueue_failed'
      await rollbackFork.flush()
    }
    if (progressJobId && progressService?.failJob && ctx.tenantId) {
      await progressService
        .failJob(
          progressJobId,
          { errorMessage: 'enqueue_failed' },
          { tenantId: ctx.tenantId, organizationId: null, userId: ctx.auth.isApiKey ? null : ctx.auth.sub },
        )
        .catch((error: unknown) => reportTelemetryError(error, {
          module: 'backups',
          code: 'backups.progress_enqueue_rollback_failed',
          attributes: { runId: claim.runId },
        }))
    }
    return backupsApiError('enqueue_failed', 503)
  }

  await guarded.afterSuccess()

  return backupsJsonResponse(
    {
      runId: claim.runId,
      progressJobId,
    },
    { status: 202 },
  )
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Backups',
  summary: 'List backup runs and trigger manual backups',
  methods: {
    GET: {
      summary: 'Keyset-paginated list of backup runs',
      query: backupListRunsQuerySchema,
      responses: [
        {
          status: 200,
          description: 'List of backup runs',
          schema: z.object({
            items: z.array(backupRunDtoSchema),
            nextCursor: z.string().nullable(),
            hasMore: z.boolean(),
          }),
        },
        { status: 400, description: 'Invalid query', schema: backupsErrorSchema },
        { status: 401, description: 'Unauthenticated', schema: backupsErrorSchema },
        { status: 403, description: 'Forbidden', schema: backupsErrorSchema },
      ],
    },
    POST: {
      summary: 'Trigger a manual encrypted backup',
      requestBody: { contentType: 'application/json', schema: backupCreateRunSchema },
      responses: [
        {
          status: 202,
          description: 'Backup queued',
          schema: z.object({
            runId: z.string().uuid(),
            progressJobId: z.string().uuid().nullable(),
          }),
        },
        { status: 409, description: 'Backup already running', schema: backupsErrorSchema },
        { status: 412, description: 'Backup not configured', schema: backupsErrorSchema },
      ],
    },
  },
}
