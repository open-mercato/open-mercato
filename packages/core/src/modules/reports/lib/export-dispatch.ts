import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ReportExecution } from '../data/entities'
import type { ReportsAccess } from './access'
import { hashParams, tryResolveProgressService } from './async-run'
import type { ReportFileFormat } from './export'
import { getExportBuildQueue } from './queues'

const logger = createLogger('reports').child({ component: 'export-dispatch' })

export const REPORTS_EXPORT_PROGRESS_JOB_TYPE = 'reports.export'

export type ExportTarget =
  | { kind: 'report'; id: string; name: string }
  | { kind: 'dashboard'; id: string; name: string }

export type ExportDispatchResult = { executionId: string; progressJobId: string | null }

/**
 * Record a `pending` export execution for the requester, track it with a
 * cancellable `ProgressJob` and enqueue `reports-export-build`. The worker
 * re-resolves the requester's live ACL (and a dashboard's run-as / view-as
 * identity); nothing about access is trusted from dispatch time.
 */
export async function dispatchExport(input: {
  em: EntityManager
  access: ReportsAccess
  target: ExportTarget
  format: ReportFileFormat
  params: Record<string, unknown>
  /** Dashboard filter-bar selection, printed as the viewer sees it. */
  filters?: Record<string, unknown>
  /** Dashboard view-as selection; the worker re-resolves the identity live. */
  viewAsUserId?: string
  locale?: string
  timeZone?: string
  /** Grouped report exports: include each group's Details rows. */
  details?: boolean
  container?: { resolve: <T = unknown>(name: string) => T }
}): Promise<ExportDispatchResult> {
  const { access, target } = input
  const progress = input.container ? tryResolveProgressService(input.container) : null
  let progressJobId: string | null = null
  if (progress) {
    try {
      const job = await progress.createJob(
        {
          jobType: REPORTS_EXPORT_PROGRESS_JOB_TYPE,
          name: `${target.name} (${input.format.toUpperCase()})`.slice(0, 255),
          cancellable: true,
          meta: { [target.kind === 'report' ? 'reportId' : 'dashboardId']: target.id, format: input.format },
        },
        { tenantId: access.tenantId, organizationId: access.organizationId, userId: access.userId },
      )
      progressJobId = job.id
    } catch (err) {
      logger.warn('Could not create a progress job for an export', { target: target.id, err })
    }
  }
  const now = new Date()
  const execution = input.em.create(ReportExecution, {
    organizationId: access.organizationId,
    tenantId: access.tenantId,
    reportId: target.kind === 'report' ? target.id : null,
    dashboardId: target.kind === 'dashboard' ? target.id : null,
    requestedByUserId: access.userId,
    paramsHash: hashParams(exportHashInput(input)),
    status: 'pending',
    tier: 'async',
    format: input.format,
    progressJobId,
    startedAt: now,
    createdAt: now,
  })
  input.em.persist(execution)
  await input.em.flush()
  await getExportBuildQueue().enqueue({
    executionId: execution.id,
    progressJobId: progressJobId ?? undefined,
    reportId: target.kind === 'report' ? target.id : undefined,
    dashboardId: target.kind === 'dashboard' ? target.id : undefined,
    tenantId: access.tenantId,
    organizationId: access.organizationId,
    format: input.format,
    params: input.params,
    ...(input.filters && Object.keys(input.filters).length ? { filters: input.filters } : {}),
    ...(input.viewAsUserId ? { viewAsUserId: input.viewAsUserId } : {}),
    requestedByUserId: access.userId,
    locale: input.locale,
    timeZone: input.timeZone,
    ...(input.details ? { details: true } : {}),
  })
  return { executionId: execution.id, progressJobId }
}

/** Params alone, unless the run also carries dashboard filters or a view-as user (they change the data). */
function exportHashInput(input: { params: Record<string, unknown>; filters?: Record<string, unknown>; viewAsUserId?: string; details?: boolean }): Record<string, unknown> {
  const filters = input.filters && Object.keys(input.filters).length ? input.filters : null
  if (!filters && !input.viewAsUserId && !input.details) return input.params
  return {
    params: input.params,
    ...(filters ? { filters } : {}),
    ...(input.viewAsUserId ? { viewAsUserId: input.viewAsUserId } : {}),
    ...(input.details ? { details: true } : {}),
  }
}

/** Sync exports stay in the request only when they fit one page and this many bytes. */
export const SYNC_EXPORT_MAX_BYTES = 1024 * 1024
