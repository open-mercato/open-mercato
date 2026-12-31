import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { defaultLocale } from '@open-mercato/shared/lib/i18n/config'
import { ReportSnapshot, ReportSnapshotRow } from '../data/entities'
import { emitReportsEvent } from '../events'
import { resolveAccessForUser } from '../lib/access'
import { loadDataset } from '../lib/datasets-registry'
import { executeReport, readBackgroundAggregateTimeoutMs } from '../lib/execute'
import { FieldAclDeniedError } from '../lib/field-redact'
import { notifyReportsUser } from '../lib/notify'
import { canRunReport, loadScopedReport } from '../lib/report-access'
import { computeNextRunAt, parseCadence, nextRunAtClaimMatch } from '../lib/schedule-cadence'
import { captureRowsFromResult, isSnapshotableDefinition, isSnapshotDatasetId, readSnapshotMaxRows, snapshotColumns } from '../lib/snapshots'
import { isAggregateUserError } from '../lib/sql/errors'
import { REPORTS_SNAPSHOT_CAPTURE_QUEUE, type SnapshotCaptureJob } from '../lib/queues'
import { computeRetryAt, MAX_SCHEDULE_FAILURES } from './reports-schedule-execute'

const logger = createLogger('reports').child({ component: 'workers/snapshot-capture' })

export const metadata = {
  queue: REPORTS_SNAPSHOT_CAPTURE_QUEUE,
  id: 'reports:snapshot-capture',
  concurrency: 2,
}

type HandlerContext = {
  resolve: <T = unknown>(name: string) => T
}

export class SnapshotCaptureError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

async function translateFailureReason(code: string): Promise<string> {
  try {
    const translate = createFallbackTranslator(await loadDictionary(defaultLocale))
    return translate(`reports.notifications.snapshot_failed.reasons.${code}`, code)
  } catch {
    return code
  }
}

/**
 * Capture one due reporting snapshot (spec 8): run the report as the
 * snapshot owner (live ACL, background statement timeout) and append one row
 * per result group to `reports_snapshot_rows` (at most
 * `OM_REPORTS_SNAPSHOT_MAX_ROWS`, flagged `truncated` beyond).
 *
 * Exactly-once per occurrence via the same atomic `next_run_at` claim as
 * schedule deliveries; failures retry with exponential backoff and disable
 * the snapshot after `MAX_SCHEDULE_FAILURES` (owner notified).
 */
export default async function handle(job: { payload: SnapshotCaptureJob }, ctx: HandlerContext): Promise<void> {
  const { snapshotId, tenantId, organizationId } = job.payload
  const scope = { tenantId, organizationId }
  const em = (ctx.resolve('em') as EntityManager).fork()
  const snapshot = await em.findOne(ReportSnapshot, { id: snapshotId, tenantId, organizationId, deletedAt: null } as Record<string, unknown>)
  if (!snapshot || !snapshot.enabled) return
  if (job.payload.runAt && snapshot.nextRunAt && snapshot.nextRunAt.getTime() > new Date(job.payload.runAt).getTime()) return

  const now = new Date()
  const claimedFrom = snapshot.nextRunAt ?? null
  const cadence = parseCadence(snapshot.cadence)
  const nextRegularRun = cadence ? computeNextRunAt(cadence, now, snapshot.timezone || 'UTC') : null
  const claimed = await em.nativeUpdate(
    ReportSnapshot,
    { id: snapshot.id, tenantId, organizationId, nextRunAt: nextRunAtClaimMatch(claimedFrom) } as Record<string, unknown>,
    { nextRunAt: nextRegularRun } as Record<string, unknown>,
  )
  if (claimed === 0) return
  snapshot.nextRunAt = nextRegularRun

  try {
    const report = await loadScopedReport(em, snapshot.reportId, scope)
    if (!report) throw new SnapshotCaptureError('report_not_found')
    const access = await resolveAccessForUser(ctx, em, snapshot.ownerUserId, scope)
    if (!(await canRunReport(em, report, access))) throw new SnapshotCaptureError('report_access_denied')
    const definition = report.definitionJson as ReportDefinition
    if (!definition || !isSnapshotableDefinition(definition) || isSnapshotDatasetId(report.datasetId)) {
      throw new SnapshotCaptureError('report_not_snapshotable')
    }
    const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
    if (!dataset) throw new SnapshotCaptureError('dataset_not_visible')
    const result = await executeReport(ctx.resolve('queryEngine') as QueryEngine, {
      dataset,
      definition,
      userFeatures: access.userFeatures,
      userId: access.userId,
      tenantId,
      organizationId,
      params: (snapshot.paramsJson as Record<string, unknown> | undefined) ?? {},
      parameterDefs: (report.parametersJson as ParameterDef[] | undefined) ?? undefined,
      now,
      timezone: snapshot.timezone || 'UTC',
      readAllPages: true,
      aggregateDeps: { em, container: ctx },
      timeoutMs: readBackgroundAggregateTimeoutMs(),
    })
    const columns = snapshotColumns(definition, dataset)
    const captured = captureRowsFromResult(result, columns, readSnapshotMaxRows())
    for (const row of captured.rows) {
      em.persist(em.create(ReportSnapshotRow, { tenantId, organizationId, snapshotId: snapshot.id, snapshotAt: now, rowJson: row, createdAt: now }))
    }
    snapshot.lastRunAt = now
    snapshot.lastRowCount = captured.rows.length
    snapshot.lastError = captured.truncated ? 'truncated' : null
    snapshot.failureCount = 0
    await em.flush()
    await emitReportsEvent('reports.snapshot.captured', {
      id: snapshot.id,
      snapshotId: snapshot.id,
      reportId: report.id,
      rowCount: captured.rows.length,
      truncated: captured.truncated,
      snapshotAt: now.toISOString(),
      tenantId,
      organizationId,
    }, { persistent: true }).catch((err: unknown) => logger.warn('Failed to emit snapshot captured event', { err }))
  } catch (err) {
    const code =
      err instanceof SnapshotCaptureError
        ? err.code
        : err instanceof FieldAclDeniedError
          ? 'field_acl_denied'
          : isAggregateUserError(err)
            ? err.code
            : 'execution_failed'
    snapshot.failureCount = (snapshot.failureCount ?? 0) + 1
    snapshot.lastError = code
    const exhausted = snapshot.failureCount >= MAX_SCHEDULE_FAILURES
    if (exhausted) {
      snapshot.enabled = false
      snapshot.nextRunAt = null
    } else {
      snapshot.nextRunAt = computeRetryAt(new Date(), snapshot.failureCount, nextRegularRun)
    }
    await em.flush()
    if (exhausted) {
      await notifyReportsUser(
        ctx,
        'reports.snapshot_failed',
        {
          recipientUserId: snapshot.ownerUserId,
          // `reasonCode` lets the in-app renderer translate the reason in the reader's locale.
          bodyVariables: { snapshotName: snapshot.name, reason: await translateFailureReason(code), reasonCode: code },
          sourceEntityType: 'reports:snapshot',
          sourceEntityId: snapshot.id,
          groupKey: `reports:snapshot-failed:${snapshot.id}`,
        },
        scope,
      )
    }
    logger.warn('Snapshot capture failed', { snapshotId, code, failureCount: snapshot.failureCount, err })
  }
}
