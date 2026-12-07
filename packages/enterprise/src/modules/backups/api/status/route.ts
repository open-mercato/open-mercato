import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { BackupRun } from '../../data/entities'
import { backupStatusResponseSchema, backupsErrorSchema } from '../../lib/apiSchemas'
import { authorizeBackupsRequest, backupsJsonResponse } from '../../lib/authorization'
import { computeFreshnessState, resolveBackupConfig } from '../../lib/config'
import { reconcileStaleAndFindActiveRun } from '../../lib/runService'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['backups.view'] },
}

export async function GET(req: Request) {
  const authorized = await authorizeBackupsRequest(req, ['backups.view'])
  if (!authorized.ok) return authorized.response
  const { ctx } = authorized

  const config = await resolveBackupConfig()
  const activeRun = await reconcileStaleAndFindActiveRun(ctx.em, config.heartbeatStaleMs)
  const fork = ctx.em.fork()

  const [latestRuns, latestCompleted, latestVerifiedCompleted, completedRuns] = await Promise.all([
    fork.find(BackupRun, {}, { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], limit: 1 }),
    fork.findOne(
      BackupRun,
      { status: 'completed' },
      { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
    ),
    fork.findOne(
      BackupRun,
      { status: 'completed', verifyStatus: 'passed' },
      { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
    ),
    ctx.em.fork().find(BackupRun, { status: 'completed' }),
  ])
  const latestRun = latestRuns[0] ?? null

  const freshnessState = computeFreshnessState({
    latestCompleted: latestCompleted
      ? {
          status: latestCompleted.status,
          verifyStatus: latestCompleted.verifyStatus,
          finishedAt: latestCompleted.finishedAt,
          verifiedAt: latestCompleted.verifiedAt,
        }
      : null,
    latestVerifiedCompleted: latestVerifiedCompleted
      ? {
          status: latestVerifiedCompleted.status,
          verifyStatus: latestVerifiedCompleted.verifyStatus,
          finishedAt: latestVerifiedCompleted.finishedAt,
          verifiedAt: latestVerifiedCompleted.verifiedAt,
        }
      : null,
    freshnessHours: config.freshnessHours,
    requireVerifiedForFreshness: config.requireVerifiedForFreshness,
  })

  let totalBytes = 0n
  for (const row of completedRuns) {
    if (row.sizeBytes !== null && row.sizeBytes !== undefined) {
      const text = String(row.sizeBytes)
      if (/^\d+$/.test(text)) {
        totalBytes += BigInt(text)
      }
    }
  }

  const lastCompletedDurationMs =
    latestCompleted?.startedAt && latestCompleted?.finishedAt
      ? Math.max(0, latestCompleted.finishedAt.getTime() - latestCompleted.startedAt.getTime())
      : null

  const schedulerAvailable = Boolean(tryResolve(ctx.container, 'schedulerService'))

  return backupsJsonResponse({
    freshnessState,
    freshnessThresholdHours: config.freshnessHours,
    lastCompletedAt: latestCompleted?.finishedAt ? latestCompleted.finishedAt.toISOString() : null,
    lastVerifiedAt: latestVerifiedCompleted?.verifiedAt ? latestVerifiedCompleted.verifiedAt.toISOString() : null,
    lastStatus: latestRun?.status ?? null,
    lastCompletedDurationMs,
    activeRunId: activeRun?.id ?? null,
    archiveCount: completedRuns.length,
    totalSizeBytes: Number(totalBytes),
    retentionDays: config.retentionDays,
    recipientSetFingerprint: config.recipientSetFingerprint,
    recipientCount: config.recipientCount,
    target: config.targetSummary,
    configured: config.configured,
    missing: config.missing,
    schedulerAvailable,
    requireVerifiedForFreshness: config.requireVerifiedForFreshness,
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Backups',
  summary: 'Instance backup status and freshness summary',
  methods: {
    GET: {
      summary: 'Get instance backup status and freshness',
      responses: [
        { status: 200, description: 'Backup status summary', schema: backupStatusResponseSchema },
        { status: 401, description: 'Unauthenticated', schema: backupsErrorSchema },
        { status: 403, description: 'Forbidden', schema: backupsErrorSchema },
      ],
    },
  },
}
