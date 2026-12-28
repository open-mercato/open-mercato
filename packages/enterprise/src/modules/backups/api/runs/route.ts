import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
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
import {
  closeBackupConfigDrivers,
  DEFAULT_BACKUP_DESTINATION_ID,
  FOREIGN_DESTINATION_FILTER_ID,
  resolveBackupConfig,
  type ResolvedBackupDestination,
} from '../../lib/config'
import {
  findDestinationById,
  getEffectiveDestinations,
} from '../../lib/storageTarget'
import {
  allocateBackupEnqueueSequences,
  enqueueBackupRun,
  findActiveRunForDestination,
  getResumeWorkspaceHint,
  reconcileAndInspectQueueState,
  reconcileStaleAndFindActiveRun,
  serializeBackupRun,
  withBackupSingleFlightLock,
} from '../../lib/runService'

const logger = createLogger('backups').child({ component: 'api.runs' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['backups.view'] },
  POST: { requireAuth: true, requireFeatures: ['backups.manage'] },
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ createdAt: createdAt.toISOString(), id }), 'utf8').toString('base64url')
}

const backupCursorSchema = z.object({ createdAt: z.string(), id: z.string().uuid() })

function decodeCursor(raw: string): { createdAt: Date; id: string } | null {
  try {
    const parsed = backupCursorSchema.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')))
    if (!parsed.success) return null
    const createdAt = new Date(parsed.data.createdAt)
    if (Number.isNaN(createdAt.getTime())) return null
    return { createdAt, id: parsed.data.id }
  } catch {
    return null
  }
}

async function resolveNewestCompletedRunIdsPerDestination(em: EntityManager): Promise<Set<string>> {
  // Fork to isolate read-only newest-per-destination query from the caller's identity map.
  const fork = em.fork()
  if (typeof fork.execute === 'function') {
    const rows = (await fork.execute(
      `select distinct on (coalesce(storage_target_fingerprint, '__null__')) id
       from backup_runs
       where status = 'completed'
       order by coalesce(storage_target_fingerprint, '__null__'), finished_at desc nulls last, created_at desc, id desc`,
    )) as Array<{ id?: string }>
    return new Set(rows.map((r) => r.id).filter((id): id is string => Boolean(id)))
  }
  // Fallback for unit-test mocked EntityManagers
  const completed = await fork.find(
    BackupRun,
    { status: 'completed' },
    { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }] },
  )
  const byFp = new Map<string, BackupRun>()
  for (const row of completed) {
    const key = row.storageTargetFingerprint ?? '__null__'
    const current = byFp.get(key)
    if (!current) {
      byFp.set(key, row)
    } else {
      const curTime = (current.finishedAt ?? current.createdAt).getTime()
      const rowTime = (row.finishedAt ?? row.createdAt).getTime()
      if (rowTime > curTime) byFp.set(key, row)
    }
  }
  if (byFp.size === 0) {
    const single = await fork.findOne(
      BackupRun,
      { status: 'completed' },
      { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
    )
    if (single?.id) return new Set([single.id])
  }
  return new Set(Array.from(byFp.values()).map((r) => r.id))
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

  const { pageSize, cursor, status, destinationId } = parsed.data
  const decodedCursor = cursor ? decodeCursor(cursor) : null
  if (cursor && !decodedCursor) {
    const { translate } = await resolveTranslations()
    return backupsApiError('validation_failed', 400, {
      fieldErrors: { cursor: [translate('backups.errors.invalid_cursor', 'Invalid cursor')] },
    })
  }

  const config = await resolveBackupConfig(process.env, { describeOnly: true })
  try {
    await reconcileStaleAndFindActiveRun(ctx.em, config.heartbeatStaleMs)

    const fork = ctx.em.fork()
    const conditions: Record<string, unknown>[] = []
    if (status) {
      conditions.push({ status })
    }
    if (destinationId) {
      const configuredDests = getEffectiveDestinations(config).filter((d) => d.configured && d.fingerprint)
      const configuredFingerprints = configuredDests.map((d) => d.fingerprint!)
      const configuredDestIds = configuredDests.map((d) => d.id)

      if (destinationId === FOREIGN_DESTINATION_FILTER_ID) {
        if (configuredFingerprints.length > 0) {
          conditions.push({
            $or: [
              { storageTargetFingerprint: null },
              { storageTargetFingerprint: { $nin: configuredFingerprints } },
            ],
          })
          // Exclude pending runs explicitly bound to a currently configured destination
          if (configuredDestIds.length > 0) {
            conditions.push({
              $not: {
                status: 'pending',
                storageDestinationId: { $in: configuredDestIds },
              },
            })
          }
        }
      } else {
        const matchedDest = findDestinationById(config, destinationId)
        if (matchedDest?.fingerprint) {
          conditions.push({
            $or: [
              { storageTargetFingerprint: matchedDest.fingerprint },
              { storageDestinationId: matchedDest.id },
            ],
          })
        } else {
          conditions.push({ storageDestinationId: destinationId })
        }
      }
    }
    if (decodedCursor) {
      conditions.push({
        $or: [
          { createdAt: { $lt: decodedCursor.createdAt } },
          { createdAt: decodedCursor.createdAt, id: { $lt: decodedCursor.id } },
        ],
      })
    }

    const where: Record<string, unknown> =
      conditions.length === 0
        ? {}
        : conditions.length === 1
          ? conditions[0]
          : { $and: conditions }

    const [rows, newestCompletedIds] = await Promise.all([
      fork.find(BackupRun, where, {
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        limit: pageSize + 1,
      }),
      resolveNewestCompletedRunIdsPerDestination(ctx.em),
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
          ? await getResumeWorkspaceHint(config, row)
          : { available: false, mode: 'none' as const }
        return serializeBackupRun(row, {
          canResume: workspace.available,
          isNewestCompleted: newestCompletedIds.has(row.id),
          config,
        })
      }),
    )

    return backupsJsonResponse({
      items: serialized,
      nextCursor,
      hasMore,
    })
  } finally {
    await closeBackupConfigDrivers(config)
  }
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

  const guardedParsed = backupCreateRunSchema.safeParse(guarded.payload)
  if (!guardedParsed.success) {
    return backupsApiError('validation_failed', 400, {
      fieldErrors: guardedParsed.error.flatten().fieldErrors,
    })
  }
  const effectiveInput = guardedParsed.data

  const config = await resolveBackupConfig(process.env, { describeOnly: true })
  try {
    const rawDestIds: string[] = effectiveInput.destinationIds
      ? Array.from(new Set(effectiveInput.destinationIds))
      : effectiveInput.destinationId
        ? [effectiveInput.destinationId]
        : [config.defaultDestinationId ?? DEFAULT_BACKUP_DESTINATION_ID]

    const resolvedDestinations: ResolvedBackupDestination[] = []
    for (const destId of rawDestIds) {
      const dest = findDestinationById(config, destId)
      if (!dest) {
        if (!config.multiDestination && !effectiveInput.destinationId && !effectiveInput.destinationIds) {
          return backupsApiError('backup_not_configured', 412, { missing: config.missing })
        }
        return backupsApiError('unknown_destination', 400, { destinationId: destId })
      }
      if (!config.configured || !dest.configured || !dest.target || !dest.fingerprint) {
        const missing = Array.from(new Set([...(config.missing ?? []), ...(dest.missing ?? [])]))
        return backupsApiError('backup_not_configured', 412, {
          missing,
          destinationId: dest.id,
        })
      }
      resolvedDestinations.push(dest)
    }

    const label = effectiveInput.label ?? null

    // Atomically validate all selected destinations and create pending BackupRun rows with FIFO enqueue sequences
    const claim = await withBackupSingleFlightLock(ctx.em, async (tx) => {
      const queueState = await reconcileAndInspectQueueState(tx, config.heartbeatStaleMs, new Date(), {
        useExistingManager: true,
      })
      const allLiveRuns = [
        ...(queueState.liveRunning ? [queueState.liveRunning] : []),
        ...queueState.pendingQueue,
      ]

      // Check every requested destination BEFORE inserting any row (atomic all-or-nothing batch)
      for (const dest of resolvedDestinations) {
        const existingForDest = findActiveRunForDestination(allLiveRuns, dest)
        if (existingForDest) {
          return {
            ok: false as const,
            activeRunId: existingForDest.id,
            destinationId: dest.id,
          }
        }
      }

      const sequences = await allocateBackupEnqueueSequences(tx, resolvedDestinations.length)
      const createdRuns: Array<{ runId: string; destinationId: string; progressJobId: null }> = []
      for (let i = 0; i < resolvedDestinations.length; i += 1) {
        const dest = resolvedDestinations[i]
        const created = tx.create(BackupRun, {
          status: 'pending',
          trigger: 'manual',
          triggeredByUserId: ctx.auth.isApiKey ? null : ctx.auth.sub,
          executionContext: { tenantId: ctx.tenantId, verifyAfter: false },
          label,
          progressJobId: null,
          recipientSetFingerprint: config.recipientSetFingerprint,
          storageDestinationId: dest.id,
          storageTargetFingerprint: dest.fingerprint,
          storageProviderId: dest.providerId,
          enqueueSequence: sequences[i],
          resumable: false,
          verifyStatus: 'none',
        })
        tx.persist(created)
        createdRuns.push({
          runId: created.id,
          destinationId: dest.id,
          progressJobId: null,
        })
      }
      await tx.flush()
      return { ok: true as const, runs: createdRuns }
    })

    if (!claim.ok) {
      return backupsApiError('backup_running', 409, {
        activeRunId: claim.activeRunId,
        destinationId: claim.destinationId,
      })
    }

    const queuedRunIds: string[] = []
    const failedRuns: Array<{ runId: string; destinationId: string }> = []

    for (let i = 0; i < claim.runs.length; i += 1) {
      const entry = claim.runs[i]
      try {
        await enqueueBackupRun({
          runId: entry.runId,
          trigger: 'manual',
          destinationId: entry.destinationId,
          tenantId: ctx.tenantId,
          userId: ctx.auth.isApiKey ? null : ctx.auth.sub,
          verifyAfter: false,
        })
        queuedRunIds.push(entry.runId)
      } catch (error) {
        logger.error('Failed to enqueue manual backup run', {
          runId: entry.runId,
          destinationId: entry.destinationId,
          err: error,
        })
        reportTelemetryError(error, {
          module: 'backups',
          code: 'backups.enqueue_failed',
          attributes: { runId: entry.runId, destinationId: entry.destinationId },
        })
        // Mark this and all remaining un-enqueued rows in the batch as failed
        for (let j = i; j < claim.runs.length; j += 1) {
          failedRuns.push({ runId: claim.runs[j].runId, destinationId: claim.runs[j].destinationId })
        }
        break
      }
    }

    if (failedRuns.length > 0) {
      const failedRunIds = failedRuns.map((entry) => entry.runId)
      const finishedAt = new Date()
      await withBackupSingleFlightLock(ctx.em, async (tx) => {
        const rows = await tx.find(BackupRun, { id: { $in: failedRunIds } })
        for (const row of rows) {
          if (row.status === 'pending') {
            row.status = 'failed'
            row.finishedAt = finishedAt
            row.errorCode = 'enqueue_failed'
          }
        }
        await tx.flush()
      })
      return backupsApiError('enqueue_failed', 503, {
        queuedRunIds,
        failedDestinationIds: failedRuns.map((f) => f.destinationId),
      })
    }

    await guarded.afterSuccess()

    return backupsJsonResponse(
      {
        runId: claim.runs[0].runId,
        progressJobId: null,
        runIds: claim.runs.map((r) => r.runId),
        runs: claim.runs,
      },
      { status: 202 },
    )
  } finally {
    await closeBackupConfigDrivers(config)
  }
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
      summary: 'Trigger a manual encrypted backup for one or more destinations',
      requestBody: { contentType: 'application/json', schema: backupCreateRunSchema },
      responses: [
        {
          status: 202,
          description: 'Backup(s) queued',
          schema: z.object({
            runId: z.string().uuid(),
            progressJobId: z.string().uuid().nullable(),
            runIds: z.array(z.string().uuid()).optional(),
            runs: z
              .array(
                z.object({
                  runId: z.string().uuid(),
                  destinationId: z.string(),
                  progressJobId: z.string().uuid().nullable(),
                }),
              )
              .optional(),
          }),
        },
        { status: 400, description: 'Validation failed or unknown destination', schema: backupsErrorSchema },
        { status: 401, description: 'Unauthenticated', schema: backupsErrorSchema },
        { status: 403, description: 'Forbidden', schema: backupsErrorSchema },
        { status: 409, description: 'Backup already running or queued for destination', schema: backupsErrorSchema },
        { status: 412, description: 'Backup destination not configured', schema: backupsErrorSchema },
        { status: 503, description: 'Failed to enqueue one or more backup runs', schema: backupsErrorSchema },
      ],
    },
  },
}
