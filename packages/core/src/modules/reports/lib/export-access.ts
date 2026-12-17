import type { EntityManager } from '@mikro-orm/postgresql'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { ReportExecution } from '../data/entities'
import type { ReportsAccess } from './access'
import { loadDataset } from './datasets-registry'
import { FieldAclDeniedError, redactHiddenDetailFields, validateDefinitionAgainstAcl } from './field-redact'
import { canRunReport, canViewDashboard, loadScopedDashboard, loadScopedReport } from './report-access'
import { resolveDashboardRunIdentity } from './dashboard-request'

type Resolver = { resolve: <T = unknown>(name: string) => T }

/** Users a scheduled delivery's stored file was produced for (link fallback in emails). */
export function executionRecipientUserIds(execution: Pick<ReportExecution, 'resultMetaJson'>): string[] {
  const meta = execution.resultMetaJson as { recipientUserIds?: unknown } | null | undefined
  return Array.isArray(meta?.recipientUserIds) ? meta.recipientUserIds.filter((id): id is string => typeof id === 'string') : []
}

/** Reports whose data a dashboard PDF contains (tiles that rendered; failed / forbidden tiles carry no data). */
export function renderedReportIds(execution: Pick<ReportExecution, 'resultMetaJson'>): string[] {
  const meta = execution.resultMetaJson as { renderedReportIds?: unknown } | null | undefined
  return Array.isArray(meta?.renderedReportIds) ? meta.renderedReportIds.filter((id): id is string => typeof id === 'string') : []
}

/** Is `userId` the owner of this execution's file (requester, or a recipient of the scheduled run it served)? */
export function isExecutionFileOwner(execution: Pick<ReportExecution, 'requestedByUserId' | 'scheduleId' | 'resultMetaJson'>, userId: string): boolean {
  if (execution.requestedByUserId && execution.requestedByUserId === userId) return true
  return Boolean(execution.scheduleId) && executionRecipientUserIds(execution).includes(userId)
}

/**
 * Set on a dashboard PDF built as another identity than the requester (the
 * dashboard's run-as user or a view-as user); `viewAsUserId` is the view-as
 * selection it was exported with.
 */
export function dashboardExportRunAs(execution: Pick<ReportExecution, 'resultMetaJson'>): { viewAsUserId: string | null } | null {
  const meta = execution.resultMetaJson as { runAs?: { viewAsUserId?: unknown } | null } | null | undefined
  if (!meta?.runAs || typeof meta.runAs !== 'object') return null
  return { viewAsUserId: typeof meta.runAs.viewAsUserId === 'string' ? meta.runAs.viewAsUserId : null }
}

/**
 * `access` may still run the report and see its fields. With a different
 * `viewer` (run-as dashboards) the viewer must also see the dataset and the
 * fields, as on screen (field ACL is the intersection of both).
 */
async function canStillSeeReport(em: EntityManager, reportId: string, access: ReportsAccess, definition?: ReportDefinition, viewer: ReportsAccess = access, withDetails = false): Promise<boolean> {
  const report = await loadScopedReport(em, reportId, access)
  if (!report || !(await canRunReport(em, report, access))) return false
  const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
  if (!dataset) return false
  const differentViewer = viewer.userId !== access.userId
  if (differentViewer && !(await loadDataset(report.datasetId, viewer.userFeatures, { em, access: viewer }))) return false
  try {
    const checked = definition ?? (report.definitionJson as ReportDefinition)
    // A file with Details rows holds its Details columns (the stored definition is the one exported): all must stay visible.
    const forUser = (features: ReadonlySet<string>) => (withDetails ? checked : redactHiddenDetailFields(checked, dataset, features))
    validateDefinitionAgainstAcl(forUser(access.userFeatures), dataset, access.userFeatures)
    if (differentViewer) validateDefinitionAgainstAcl(forUser(viewer.userFeatures), dataset, viewer.userFeatures)
    return true
  } catch (err) {
    if (err instanceof FieldAclDeniedError) return false
    throw err
  }
}

/**
 * Live download check for a stored export file: the caller owns the file
 * and can still see what it contains right now — folder ACL on the report
 * (or the dashboard and every tile's report) and field ACL on the
 * definition. A revoked share or field permission stops the download.
 * A dashboard PDF built as the dashboard's run-as (or view-as) user
 * re-resolves that identity live (`container` required, else denied) and
 * checks the tile reports as it, with the caller's field ACL intersected.
 */
export async function canDownloadExecutionFile(
  em: EntityManager,
  execution: Pick<ReportExecution, 'requestedByUserId' | 'scheduleId' | 'resultMetaJson' | 'reportId' | 'dashboardId'>,
  access: ReportsAccess,
  container?: Resolver,
): Promise<boolean> {
  if (!isExecutionFileOwner(execution, access.userId)) return false
  if (execution.reportId) {
    const meta = execution.resultMetaJson as { definition?: ReportDefinition; details?: boolean } | null | undefined
    return canStillSeeReport(em, execution.reportId, access, meta?.definition, access, meta?.details === true)
  }
  if (execution.dashboardId) {
    const dashboard = await loadScopedDashboard(em, execution.dashboardId, access)
    if (!dashboard || !(await canViewDashboard(em, dashboard, access))) return false
    const runAs = dashboardExportRunAs(execution)
    let runAccess = access
    if (runAs) {
      if (!container) return false
      const identity = await resolveDashboardRunIdentity(container, em, dashboard, access, runAs.viewAsUserId)
      if (!identity.ok) return false
      runAccess = identity.runAccess
    }
    for (const reportId of renderedReportIds(execution)) {
      if (!(await canStillSeeReport(em, reportId, runAccess, undefined, access))) return false
    }
    return true
  }
  return false
}
