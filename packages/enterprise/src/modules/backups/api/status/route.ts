import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { BackupRun } from '../../data/entities'
import { backupStatusResponseSchema, backupsErrorSchema } from '../../lib/apiSchemas'
import { authorizeBackupsRequest, backupsJsonResponse } from '../../lib/authorization'
import {
  closeBackupConfigDrivers,
  computeAggregateFreshnessState,
  computeFreshnessState,
  DEFAULT_BACKUP_DESTINATION_ID,
  extractTargetLocationDetails,
  resolveBackupConfig,
  type BackupFreshnessState,
} from '../../lib/config'
import {
  findActiveRunForDestination,
  reconcileAndInspectQueueState,
  runMatchesDestination,
} from '../../lib/runService'
import { readBackupScheduleBindings } from '../../lib/scheduleService'
import {
  backupTargetFingerprint,
  findDestinationByFingerprint,
  findDestinationById,
  getBackupTargetMode,
  getBackupTargetProviderId,
  getEffectiveDestinations,
} from '../../lib/storageTarget'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['backups.view'] },
}

export async function GET(req: Request) {
  const authorized = await authorizeBackupsRequest(req, ['backups.view'])
  if (!authorized.ok) return authorized.response
  const { ctx } = authorized

  // Read enabled backup schedule bindings BEFORE resolving config so removed/broken targets remain monitored
  const { schedulerAvailable, bindings: scheduleBindings } = await readBackupScheduleBindings(ctx.container)

  const config = await resolveBackupConfig(process.env, { describeOnly: true })
  try {
    const queueState = await reconcileAndInspectQueueState(ctx.em, config.heartbeatStaleMs)
    const activeRun = queueState.liveRunning ?? queueState.pendingQueue[0] ?? null
    const destinations = getEffectiveDestinations(config)
    const configuredFingerprints = destinations
      .map((d) => (d.configured && d.fingerprint ? d.fingerprint : null))
      .filter((fp): fp is string => Boolean(fp))

    const defaultDestId = config.defaultDestinationId ?? destinations[0]?.id ?? DEFAULT_BACKUP_DESTINATION_ID
    const enabledBindings = scheduleBindings.filter((b) => b.enabled)
    const scheduleCountByDestId = new Map<string, number>()
    const enabledScheduleDestIdsSet = new Set<string>()
    let hasExplicitMultiDestSchedule = false

    for (const binding of enabledBindings) {
      if (binding.explicitDestinationId && binding.explicitDestinationId !== DEFAULT_BACKUP_DESTINATION_ID) {
        hasExplicitMultiDestSchedule = true
      }
      const targetId = binding.explicitDestinationId ?? defaultDestId
      enabledScheduleDestIdsSet.add(targetId)
      scheduleCountByDestId.set(targetId, (scheduleCountByDestId.get(targetId) ?? 0) + 1)
    }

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

    // Per-destination and aggregate archive stats
    let archiveCount = 0
    let foreignArchiveCount = 0
    let totalBytes = 0n
    const destArchiveStats = new Map<string, { count: number; bytes: bigint }>()
    const aggregateFork = ctx.em.fork()

    if (typeof aggregateFork.execute === 'function') {
      const rows = (await aggregateFork.execute(
        `select storage_target_fingerprint as fp, count(*)::int as count, coalesce(sum(size_bytes), 0)::text as total from backup_runs where status = 'completed' group by storage_target_fingerprint`,
      )) as Array<{ fp?: string | null; count?: number | string; total?: string | number }>
      const configuredSet = new Set(configuredFingerprints)
      for (const row of rows) {
        const cnt = Number(row.count ?? 0)
        const totalText = String(row.total ?? '0')
        const bytes = /^\d+$/.test(totalText) ? BigInt(totalText) : 0n
        archiveCount += cnt
        totalBytes += bytes
        if (row.fp && configuredSet.has(row.fp)) {
          destArchiveStats.set(row.fp, { count: cnt, bytes })
        } else if (configuredSet.size > 0) {
          foreignArchiveCount += cnt
        }
      }
    } else {
      const completedRuns = await aggregateFork.find(BackupRun, { status: 'completed' })
      archiveCount = completedRuns.length
      const configuredSet = new Set(configuredFingerprints)
      for (const row of completedRuns) {
        let rowBytes = 0n
        if (row.sizeBytes !== null && row.sizeBytes !== undefined) {
          const text = String(row.sizeBytes)
          if (/^\d+$/.test(text)) {
            rowBytes = BigInt(text)
            totalBytes += rowBytes
          }
        }
        if (row.storageTargetFingerprint && configuredSet.has(row.storageTargetFingerprint)) {
          const prev = destArchiveStats.get(row.storageTargetFingerprint) ?? { count: 0, bytes: 0n }
          destArchiveStats.set(row.storageTargetFingerprint, {
            count: prev.count + 1,
            bytes: prev.bytes + rowBytes,
          })
        } else if (configuredSet.size > 0) {
          foreignArchiveCount += 1
        }
      }
    }

    // Per-destination status summaries
    const destinationStatuses = await Promise.all(
      destinations.map(async (dest) => {
        const destFork = ctx.em.fork()
        let destLatestCompleted: BackupRun | null = null
        let destLatestVerified: BackupRun | null = null
        let destLatestAny: BackupRun | null = null

        if (dest.fingerprint) {
          const [dLatest, dCompleted, dVerified] = await Promise.all([
            destFork.find(
              BackupRun,
              {
                $or: [
                  { storageTargetFingerprint: dest.fingerprint },
                  { storageDestinationId: dest.id },
                ],
              },
              { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], limit: 1 },
            ),
            destFork.findOne(
              BackupRun,
              { status: 'completed', storageTargetFingerprint: dest.fingerprint },
              { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
            ),
            destFork.findOne(
              BackupRun,
              { status: 'completed', verifyStatus: 'passed', storageTargetFingerprint: dest.fingerprint },
              { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
            ),
          ])
          destLatestAny = dLatest[0] ?? null
          destLatestCompleted = dCompleted
          destLatestVerified = dVerified
        } else if (!config.multiDestination) {
          destLatestAny = latestRun
          destLatestCompleted = latestCompleted
          destLatestVerified = latestVerifiedCompleted
        } else {
          const dLatest = await destFork.find(
            BackupRun,
            { storageDestinationId: dest.id },
            { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], limit: 1 },
          )
          destLatestAny = dLatest[0] ?? null
        }

        const destFreshness: BackupFreshnessState = dest.configured
          ? computeFreshnessState({
              latestCompleted: destLatestCompleted
                ? {
                    status: destLatestCompleted.status,
                    verifyStatus: destLatestCompleted.verifyStatus,
                    finishedAt: destLatestCompleted.finishedAt,
                    verifiedAt: destLatestCompleted.verifiedAt,
                  }
                : null,
              latestVerifiedCompleted: destLatestVerified
                ? {
                    status: destLatestVerified.status,
                    verifyStatus: destLatestVerified.verifyStatus,
                    finishedAt: destLatestVerified.finishedAt,
                    verifiedAt: destLatestVerified.verifiedAt,
                  }
                : null,
              freshnessHours: dest.freshnessHours,
              requireVerifiedForFreshness: config.requireVerifiedForFreshness,
            })
          : 'stale'

        const destStats = dest.fingerprint ? destArchiveStats.get(dest.fingerprint) : undefined
        const destActiveRunId =
          queueState.liveRunning && runMatchesDestination(queueState.liveRunning, dest)
            ? queueState.liveRunning.id
            : null
        const destPendingRun = findActiveRunForDestination(queueState.pendingQueue, dest)
        const destLastCompletedDurationMs =
          destLatestCompleted?.startedAt && destLatestCompleted?.finishedAt
            ? Math.max(0, destLatestCompleted.finishedAt.getTime() - destLatestCompleted.startedAt.getTime())
            : null

        return {
          id: dest.id,
          label: dest.label,
          isDefault: dest.isDefault,
          configured: dest.configured,
          missing: dest.missing,
          missingHints: dest.missingHints,
          errorCode: dest.errorCode,
          providerId: dest.providerId,
          kind: dest.kind,
          mode: dest.mode,
          ...(dest.capabilities ? { capabilities: dest.capabilities } : {}),
          locationSummary: dest.locationSummary,
          bucket: dest.bucket,
          container: dest.container,
          host: dest.host,
          region: dest.region,
          prefix: dest.prefix,
          endpointHost: dest.endpointHost,
          directoryName: dest.directoryName,
          retentionDays: dest.retentionDays,
          freshnessHours: dest.freshnessHours,
          freshnessState: destFreshness,
          lastCompletedAt: destLatestCompleted?.finishedAt ? destLatestCompleted.finishedAt.toISOString() : null,
          lastVerifiedAt: destLatestVerified?.verifiedAt ? destLatestVerified.verifiedAt.toISOString() : null,
          lastStatus: destLatestAny?.status ?? null,
          lastCompletedDurationMs: destLastCompletedDurationMs,
          activeRunId: destActiveRunId,
          pendingRunId: destPendingRun?.id ?? null,
          archiveCount: destStats?.count ?? 0,
          totalSizeBytes: Number(destStats?.bytes ?? 0n),
          scheduleCount: scheduleCountByDestId.get(dest.id) ?? 0,
        }
      }),
    )

    // Aggregate freshnessState per spec precedence rules
    let freshnessState: BackupFreshnessState
    if (config.multiDestination || hasExplicitMultiDestSchedule) {
      const monitoredDestinationIds =
        enabledScheduleDestIdsSet.size > 0
          ? Array.from(enabledScheduleDestIdsSet)
          : destinationStatuses.map((d) => d.id)
      const destById = new Map(
        destinationStatuses.map((d) => [
          d.id,
          {
            configured: d.configured && config.configured,
            freshnessState: d.freshnessState,
            hasCompleted: d.lastCompletedAt !== null,
          },
        ]),
      )
      freshnessState = computeAggregateFreshnessState({
        multiDestination: true,
        monitoredDestinationIds,
        destinationsById: destById,
      })
    } else {
      freshnessState = computeFreshnessState({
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
    }

    const lastCompletedDurationMs =
      latestCompleted?.startedAt && latestCompleted?.finishedAt
        ? Math.max(0, latestCompleted.finishedAt.getTime() - latestCompleted.startedAt.getTime())
        : null

    const targetLoc = extractTargetLocationDetails(config.target)
    const destination = {
      kind: config.target?.kind ?? null,
      providerId: getBackupTargetProviderId(config.target),
      mode: getBackupTargetMode(config.target),
      label: config.target?.label ?? null,
      bucket: targetLoc.bucket,
      container: targetLoc.container,
      host: targetLoc.host,
      region: targetLoc.region,
      prefix: targetLoc.prefix,
      endpointHost: targetLoc.endpointHost,
      directoryName: targetLoc.directoryName,
      encryptionAlgorithm: 'age-x25519' as const,
      recipientCount: config.recipientCount,
      recipientSetFingerprint: config.recipientSetFingerprint,
      verifyIdentityConfigured: Boolean(config.identityFile),
      sourceServiceConfigured: Boolean(config.sourceService),
    }

    const queuedRuns = queueState.pendingQueue.map((run) => {
      const matched =
        (run.storageTargetFingerprint ? findDestinationByFingerprint(config, run.storageTargetFingerprint) : null) ??
        (run.storageDestinationId ? findDestinationById(config, run.storageDestinationId) : null)
      return {
        id: run.id,
        destinationId: run.storageDestinationId ?? matched?.id ?? null,
        destinationLabel: matched?.label ?? run.storageDestinationId ?? null,
        providerId: run.storageProviderId ?? matched?.providerId ?? null,
        trigger: run.trigger,
        label: run.label ?? null,
        createdAt: run.createdAt.toISOString(),
      }
    })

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
      multiDestination: config.multiDestination,
      defaultDestinationId: config.defaultDestinationId,
      queuedRunCount: queuedRuns.length,
      queuedRuns,
      destinations: destinationStatuses,
      providerWarnings: config.providerWarnings ?? [],
      configured: config.configured,
      missing: config.missing,
      ...(config.missingHints && config.missingHints.length > 0 ? { missingHints: config.missingHints } : {}),
      schedulerAvailable,
      requireVerifiedForFreshness: config.requireVerifiedForFreshness,
      permissions: ctx.permissions,
    })
  } finally {
    await closeBackupConfigDrivers(config)
  }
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
