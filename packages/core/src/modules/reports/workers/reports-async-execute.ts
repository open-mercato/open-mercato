import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ReportExecution } from '../data/entities'
import { resolveAccessForUser } from '../lib/access'
import { loadDataset } from '../lib/datasets-registry'
import { executeReport, readAsyncCap } from '../lib/execute'
import { FieldAclDeniedError } from '../lib/field-redact'
import { isAggregateUserError, ReportCancelledError } from '../lib/sql/errors'
import { executionResultHref, notifyReportsUser } from '../lib/notify'
import { canRunReport, loadScopedReport } from '../lib/report-access'
import { tryResolveProgressService } from '../lib/async-run'
import { readTierConfig } from '../lib/tiers'
import { REPORTS_ASYNC_EXECUTE_QUEUE, type AsyncExecuteJob } from '../lib/queues'
import { reportTimeZone } from '../lib/report-timezone'

const logger = createLogger('reports').child({ component: 'workers/async-execute' })

export const metadata = {
  queue: REPORTS_ASYNC_EXECUTE_QUEUE,
  id: 'reports:async-execute',
  concurrency: 3,
}

type HandlerContext = {
  resolve: <T = unknown>(name: string) => T
}

const CANCEL_POLL_MS = 2_000

/** Failure hint for timeouts in the `async` tier (spec 3 §1). */
export const ASYNC_TIMEOUT_HINT = 'report_timeout: narrow the date range or add a filter'

/**
 * Async execute worker (`async` tier, `OM_REPORTS_ASYNC_TIMEOUT_MS`): runs an
 * escalated or explicitly async report off the request path.
 *
 * Executes as the **requesting user** with live ACL (folder access and field
 * ACL are re-checked here, never trusted from dispatch time), tracks the run
 * on its `ProgressJob`, polls for cancellation (`POST
 * /api/reports/executions/:id/cancel`) and aborts the running statement
 * (`pg_cancel_backend`) when asked. Stores the bounded result on the
 * execution row and notifies the requester with a link to the report page.
 * Fails closed: no requester → no run.
 */
export default async function handle(
  job: { payload: AsyncExecuteJob },
  ctx: HandlerContext,
): Promise<void> {
  const { executionId, requestedByUserId, reportId, tenantId, organizationId, params, timezone } = job.payload
  if (!executionId || !requestedByUserId) {
    logger.warn('Async job without execution id or requester; skipped', { reportId })
    return
  }
  const scope = { tenantId, organizationId }
  const em = (ctx.resolve('em') as EntityManager).fork()
  const execution = await em.findOne(ReportExecution, { id: executionId, tenantId, organizationId } as Record<string, unknown>)
  if (!execution || (execution.status !== 'pending' && execution.status !== 'running')) return
  const progress = tryResolveProgressService(ctx)
  const progressJobId = execution.progressJobId ?? job.payload.progressJobId ?? null

  const settle = async (status: 'failed' | 'cancelled', message: string | null) => {
    execution.status = status
    execution.errorText = message
    execution.completedAt = new Date()
    await em.flush()
    if (!progress || !progressJobId) return
    try {
      if (status === 'cancelled') await progress.markCancelled(progressJobId, scope)
      else await progress.failJob(progressJobId, { errorMessage: message ?? 'execution_failed' }, scope)
    } catch (err) {
      logger.warn('Could not settle the progress job', { executionId, err })
    }
  }
  const fail = (message: string) => settle('failed', message)

  if (execution.cancelRequestedAt) return settle('cancelled', null)
  execution.status = 'running'
  execution.startedAt = new Date()
  await em.flush()
  if (progress && progressJobId) {
    try {
      await progress.startJob(progressJobId, scope)
    } catch (err) {
      logger.warn('Could not start the progress job', { executionId, err })
    }
  }

  // The row is `running` from here on: every exit path must settle it, setup
  // errors included, or dispatch dedupe keeps handing out a dead execution.
  let report: NonNullable<Awaited<ReturnType<typeof loadScopedReport>>>
  let access: Awaited<ReturnType<typeof resolveAccessForUser>>
  let dataset: NonNullable<Awaited<ReturnType<typeof loadDataset>>>
  try {
    const loaded = await loadScopedReport(em, reportId, scope)
    if (!loaded) return fail('report_not_found')
    report = loaded
    access = await resolveAccessForUser(ctx, em, requestedByUserId, scope)
    if (!(await canRunReport(em, report, access))) return fail('report_access_denied')
    const visible = await loadDataset(report.datasetId, access.userFeatures, { em, access })
    if (!visible) return fail('dataset_not_visible')
    dataset = visible
  } catch (err) {
    await fail(err instanceof Error ? err.message.slice(0, 500) : 'execution_failed')
    throw err
  }

  const abort = new AbortController()
  const pollEm = (ctx.resolve('em') as EntityManager).fork()
  const poll = setInterval(() => {
    void isCancelRequested(pollEm, executionId, scope, progress, progressJobId).then((cancel) => {
      if (cancel) abort.abort()
    })
  }, CANCEL_POLL_MS)

  const definition = report.definitionJson as ReportDefinition
  const started = Date.now()
  try {
    const out = await executeReport(ctx.resolve('queryEngine') as QueryEngine, {
      dataset,
      definition,
      userFeatures: access.userFeatures,
      userId: access.userId,
      tenantId,
      organizationId,
      params: params ?? {},
      parameterDefs: (report.parametersJson as ParameterDef[] | undefined) ?? undefined,
      inMemoryCap: readAsyncCap(),
      readAllPages: true,
      aggregateDeps: { em, container: ctx },
      timeoutMs: readTierConfig().asyncTimeoutMs,
      signal: abort.signal,
      timezone: reportTimeZone(timezone),
    })
    if (abort.signal.aborted) return settle('cancelled', null)
    const asOf = new Date()
    execution.status = 'completed'
    execution.completedAt = asOf
    execution.asOf = asOf
    execution.rowCount = out.rows.length
    execution.durationMs = Date.now() - started
    execution.resultJson = out.rows
    execution.resultMetaJson = { ...out.meta, total: out.total, definition, asOf: asOf.toISOString() }
    await em.flush()
    if (progress && progressJobId) {
      try {
        await progress.completeJob(progressJobId, { resultSummary: { executionId, rowCount: out.rows.length } }, scope)
      } catch (err) {
        logger.warn('Could not complete the progress job', { executionId, err })
      }
    }
    await notifyReportsUser(
      ctx,
      'reports.execution_ready',
      {
        recipientUserId: requestedByUserId,
        bodyVariables: { reportName: report.name },
        sourceEntityType: 'reports:report',
        sourceEntityId: report.id,
        linkHref: executionResultHref(report.id, execution.id),
        groupKey: `reports:execution:${execution.id}`,
      },
      scope,
    )
  } catch (err) {
    if (err instanceof ReportCancelledError || abort.signal.aborted) return settle('cancelled', null)
    if (err instanceof FieldAclDeniedError) return fail('field_acl_denied')
    if (isAggregateUserError(err)) return fail(err.code === 'report_timeout' ? ASYNC_TIMEOUT_HINT : err.code)
    await fail(err instanceof Error ? err.message.slice(0, 500) : 'execution_failed')
    throw err
  } finally {
    clearInterval(poll)
  }
}

async function isCancelRequested(
  em: EntityManager,
  executionId: string,
  scope: { tenantId: string; organizationId: string },
  progress: ReturnType<typeof tryResolveProgressService>,
  progressJobId: string | null,
): Promise<boolean> {
  try {
    const row = await em.findOne(
      ReportExecution,
      { id: executionId, ...scope } as Record<string, unknown>,
      { fields: ['id', 'cancelRequestedAt'] as never, disableIdentityMap: true },
    )
    if (row?.cancelRequestedAt) return true
    if (progress && progressJobId) return await progress.isCancellationRequested(progressJobId, scope.tenantId, scope.organizationId)
  } catch (err) {
    logger.warn('Cancellation poll failed', { executionId, err })
  }
  return false
}
