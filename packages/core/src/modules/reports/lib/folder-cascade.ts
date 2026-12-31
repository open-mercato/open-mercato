import type { EntityManager } from '@mikro-orm/postgresql'
import { Report, ReportDashboard, ReportFolder, ReportSchedule, ReportSnapshot } from '../data/entities'

type Scope = { tenantId: string; organizationId: string }

/** Rows soft-deleted together with a folder; kept in the command log so undo restores exactly them. */
export type FolderCascade = {
  folderIds: string[]
  reportIds: string[]
  dashboardIds: string[]
  scheduleIds: string[]
  snapshotIds: string[]
}

export type FolderDeletePlan = FolderCascade & {
  /** Enabled schedules and snapshot captures of reports in the subtree. */
  activeScheduleCount: number
  activeSnapshotCount: number
}

const LIVE = { deletedAt: null }

/** The folder and every live descendant folder, root first. */
export async function collectFolderSubtree(em: EntityManager, scope: Scope, rootId: string): Promise<string[]> {
  const ids = [rootId]
  let frontier = [rootId]
  while (frontier.length) {
    const children = await em.find(
      ReportFolder,
      { ...scope, ...LIVE, parentFolderId: { $in: frontier } } as Record<string, unknown>,
      { fields: ['id'] as never },
    )
    frontier = children.map((child) => child.id).filter((id) => !ids.includes(id))
    ids.push(...frontier)
  }
  return ids
}

/**
 * Everything a folder delete takes with it (spec 2026-05-15, `DELETE /folders`):
 * sub-folders, the reports and dashboards inside them, and the schedules and
 * snapshot captures of those reports.
 */
export async function planFolderDelete(em: EntityManager, scope: Scope, rootId: string): Promise<FolderDeletePlan> {
  const folderIds = await collectFolderSubtree(em, scope, rootId)
  const inFolders = { ...scope, ...LIVE, folderId: { $in: folderIds } } as Record<string, unknown>
  const reports = await em.find(Report, inFolders, { fields: ['id'] as never })
  const dashboards = await em.find(ReportDashboard, inFolders, { fields: ['id'] as never })
  const reportIds = reports.map((report) => report.id)
  const ofReports = { ...scope, ...LIVE, reportId: { $in: reportIds } } as Record<string, unknown>
  const schedules = reportIds.length ? await em.find(ReportSchedule, ofReports, { fields: ['id', 'enabled'] as never }) : []
  const snapshots = reportIds.length ? await em.find(ReportSnapshot, ofReports, { fields: ['id', 'enabled'] as never }) : []
  return {
    folderIds,
    reportIds,
    dashboardIds: dashboards.map((dashboard) => dashboard.id),
    scheduleIds: schedules.map((schedule) => schedule.id),
    snapshotIds: snapshots.map((snapshot) => snapshot.id),
    activeScheduleCount: schedules.filter((schedule) => schedule.enabled).length,
    activeSnapshotCount: snapshots.filter((snapshot) => snapshot.enabled).length,
  }
}

const CASCADE_ENTITIES = [
  ['folderIds', ReportFolder],
  ['reportIds', Report],
  ['dashboardIds', ReportDashboard],
  ['scheduleIds', ReportSchedule],
  ['snapshotIds', ReportSnapshot],
] as const

/** Soft-delete the cascade with one timestamp. Returns the number of rows deleted. */
export async function applyFolderCascade(em: EntityManager, scope: Scope, cascade: FolderCascade, at: Date): Promise<number> {
  let count = 0
  for (const [key, entity] of CASCADE_ENTITIES) {
    const ids = cascade[key]
    if (!ids.length) continue
    count += await em.nativeUpdate(
      entity as never,
      { ...scope, ...LIVE, id: { $in: ids } } as never,
      { deletedAt: at, updatedAt: at } as never,
    )
  }
  return count
}

/** Undo of a folder delete: bring back the rows the delete took, nothing deleted earlier or later by others. */
export async function restoreFolderCascade(em: EntityManager, scope: Scope, cascade: FolderCascade, at: Date): Promise<void> {
  const now = new Date()
  for (const [key, entity] of CASCADE_ENTITIES) {
    const ids = cascade[key]
    if (!ids.length) continue
    await em.nativeUpdate(
      entity as never,
      { ...scope, id: { $in: ids }, deletedAt: { $gte: at, $lt: new Date(at.getTime() + 1) } } as never,
      { deletedAt: null, updatedAt: now } as never,
    )
  }
}
