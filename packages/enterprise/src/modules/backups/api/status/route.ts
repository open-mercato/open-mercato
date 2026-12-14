import { basename } from 'node:path'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { BackupRun } from '../../data/entities'
import { backupStatusResponseSchema, backupsErrorSchema } from '../../lib/apiSchemas'
import { authorizeBackupsRequest, backupsJsonResponse } from '../../lib/authorization'
import { computeFreshnessState, resolveBackupConfig } from '../../lib/config'
import { reconcileStaleAndFindActiveRun } from '../../lib/runService'
import { backupTargetFingerprint, getBackupTargetMode, getBackupTargetProviderId } from '../../lib/storageTarget'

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

  const activeFingerprint = config.target ? backupTargetFingerprint(config.target) : null
  const completedFilter: Record<string, unknown> = activeFingerprint
    ? { status: 'completed', storageTargetFingerprint: activeFingerprint }
    : { status: 'completed' }
  const verifiedCompletedFilter: Record<string, unknown> = activeFingerprint
    ? { status: 'completed', verifyStatus: 'passed', storageTargetFingerprint: activeFingerprint }
    : { status: 'completed', verifyStatus: 'passed' }

  const [latestRuns, latestCompleted, latestVerifiedCompleted] = await Promise.all([
    fork.find(BackupRun, {}, { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], limit: 1 }),
    fork.findOne(
      BackupRun,
      completedFilter,
      { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
    ),
    fork.findOne(
      BackupRun,
      verifiedCompletedFilter,
      { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
    ),
  ])
  const latestRun = latestRuns[0] ?? null

  let archiveCount = 0
  let foreignArchiveCount = 0
  let totalBytes = 0n
  const aggregateFork = ctx.em.fork()
  if (typeof aggregateFork.execute === 'function') {
    const rows = (await aggregateFork.execute(
      `select count(*)::int as count, coalesce(sum(size_bytes), 0)::text as total from backup_runs where status = 'completed'`,
    )) as Array<{ count?: number | string; total?: string | number }>
    archiveCount = Number(rows[0]?.count ?? 0)
    const totalText = String(rows[0]?.total ?? '0')
    if (/^\d+$/.test(totalText)) {
      totalBytes = BigInt(totalText)
    }
    if (activeFingerprint) {
      const foreignRows = (await aggregateFork.execute(
        `select count(*)::int as count from backup_runs where status = 'completed' and (storage_target_fingerprint is null or storage_target_fingerprint <> ?)`,
        [activeFingerprint],
      )) as Array<{ count?: number | string }>
      foreignArchiveCount = Number(foreignRows[0]?.count ?? 0)
    }
  } else {
    const completedRuns = await aggregateFork.find(BackupRun, { status: 'completed' })
    archiveCount = completedRuns.length
    for (const row of completedRuns) {
      if (activeFingerprint && row.storageTargetFingerprint !== activeFingerprint) {
        foreignArchiveCount += 1
      }
      if (row.sizeBytes !== null && row.sizeBytes !== undefined) {
        const text = String(row.sizeBytes)
        if (/^\d+$/.test(text)) {
          totalBytes += BigInt(text)
        }
      }
    }
  }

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

  const lastCompletedDurationMs =
    latestCompleted?.startedAt && latestCompleted?.finishedAt
      ? Math.max(0, latestCompleted.finishedAt.getTime() - latestCompleted.startedAt.getTime())
      : null

  const schedulerAvailable = Boolean(tryResolve(ctx.container, 'schedulerService'))

  let endpointHost: string | null = null
  let bucket: string | null = null
  let container: string | null = null
  let host: string | null = null
  let region: string | null = null
  let prefix: string | null = null
  let directoryName: string | null = null

  if (config.target) {
    if ('driver' in config.target && config.target.destination) {
      bucket = config.target.destination.bucket ?? null
      container = config.target.destination.container ?? null
      host = config.target.destination.host ?? null
      region = config.target.destination.region ?? null
      prefix = config.target.destination.prefix ?? null
      endpointHost = config.target.destination.endpointHost ?? null
      directoryName = config.target.destination.directoryName ?? null
    } else if (config.target.kind === 's3' && 'bucket' in config.target) {
      bucket = config.target.bucket
      region = config.target.region
      prefix = config.target.prefix
      if (config.target.endpoint) {
        try {
          endpointHost = new URL(config.target.endpoint).host || null
        } catch {
          endpointHost = null
        }
      }
    } else if (config.target.kind === 'directory' && 'outputDir' in config.target) {
      directoryName = basename(config.target.outputDir) || 'directory'
    }
  }

  const destination = {
    kind: config.target?.kind ?? null,
    providerId: getBackupTargetProviderId(config.target),
    mode: getBackupTargetMode(config.target),
    label: config.target?.label ?? null,
    bucket,
    container,
    host,
    region,
    prefix,
    endpointHost,
    directoryName,
    encryptionAlgorithm: 'age-x25519' as const,
    recipientCount: config.recipientCount,
    recipientSetFingerprint: config.recipientSetFingerprint,
    verifyIdentityConfigured: Boolean(config.identityFile),
    sourceServiceConfigured: Boolean(config.sourceService),
  }

  return backupsJsonResponse({
    freshnessState,
    freshnessThresholdHours: config.freshnessHours,
    lastCompletedAt: latestCompleted?.finishedAt ? latestCompleted.finishedAt.toISOString() : null,
    lastVerifiedAt: latestVerifiedCompleted?.verifiedAt ? latestVerifiedCompleted.verifiedAt.toISOString() : null,
    lastStatus: latestRun?.status ?? null,
    lastCompletedDurationMs,
    activeRunId: activeRun?.id ?? null,
    archiveCount,
    foreignArchiveCount,
    totalSizeBytes: Number(totalBytes),
    retentionDays: config.retentionDays,
    recipientSetFingerprint: config.recipientSetFingerprint,
    recipientCount: config.recipientCount,
    target: config.targetSummary,
    destination,
    configured: config.configured,
    missing: config.missing,
    ...(config.missingHints && config.missingHints.length > 0 ? { missingHints: config.missingHints } : {}),
    schedulerAvailable,
    requireVerifiedForFreshness: config.requireVerifiedForFreshness,
    permissions: ctx.permissions,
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
