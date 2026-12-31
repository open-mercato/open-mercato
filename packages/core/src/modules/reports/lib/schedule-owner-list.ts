import type { EntityManager } from '@mikro-orm/postgresql'
import { Report, ReportSchedule } from '../data/entities'
import type { ReportsAccess } from './access'
import { canRunReport } from './report-access'

const OWN_SCHEDULES_SCAN_LIMIT = 500

/**
 * Non-admin listing (F-A6): every schedule the caller owns (legacy rows
 * without an owner belong to the report owner), also when they can no
 * longer run its report: a schedule disabled because the owner lost access
 * stays listed so they can delete it or re-enable it once access is back.
 * Those reports are returned in `unavailableReportIds`. Owner-scoped sets are
 * small, so paging happens in memory.
 */
export async function listOwnSchedules(
  em: EntityManager,
  where: Record<string, unknown>,
  access: ReportsAccess,
): Promise<{ schedules: ReportSchedule[]; unavailableReportIds: Set<string> }> {
  const scope = { tenantId: access.tenantId, organizationId: access.organizationId }
  const ownedReports = await em.find(
    Report,
    { ...scope, ownerUserId: access.userId, deletedAt: null } as Record<string, unknown>,
    { fields: ['id'] as never },
  )
  const ownedReportIds = ownedReports.map((report) => report.id)
  const ownerFilter: Record<string, unknown>[] = [{ ownerUserId: access.userId }]
  if (ownedReportIds.length) ownerFilter.push({ ownerUserId: null, reportId: { $in: ownedReportIds } })
  const schedules = await em.find(
    ReportSchedule,
    { ...where, $or: ownerFilter } as Record<string, unknown>,
    { orderBy: { createdAt: 'DESC' }, limit: OWN_SCHEDULES_SCAN_LIMIT },
  )
  const reportIds = Array.from(new Set(schedules.map((schedule) => schedule.reportId)))
  const reports = reportIds.length
    ? await em.find(Report, { ...scope, id: { $in: reportIds }, deletedAt: null } as Record<string, unknown>)
    : []
  const runnable = new Set<string>()
  for (const report of reports) {
    if (await canRunReport(em, report, access)) runnable.add(report.id)
  }
  return { schedules, unavailableReportIds: new Set(reportIds.filter((id) => !runnable.has(id))) }
}
