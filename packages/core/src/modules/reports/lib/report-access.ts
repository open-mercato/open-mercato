import type { EntityManager } from '@mikro-orm/postgresql'
import { Report, ReportDashboard, ReportEmbed, ReportFolder, ReportFolderShare } from '../data/entities'
import { canViewFolder, resolveArtifactPermission, type ReportFolderRecord } from './folder-acl'
import { buildFolderAclContext, type ReportsAccess } from './access'

/**
 * Can `access` run (view) this report right now? Re-evaluated on every run
 * path — sync, async worker, schedule, download — against live ACL, so a
 * revoked folder share or role takes effect immediately.
 */
export async function canRunReport(
  em: EntityManager,
  report: Pick<Report, 'folderId' | 'ownerUserId'>,
  access: ReportsAccess,
): Promise<boolean> {
  const folder = await em.findOne(ReportFolder, {
    id: report.folderId,
    tenantId: access.tenantId,
    organizationId: access.organizationId,
    deletedAt: null,
  } as Record<string, unknown>)
  if (!folder) return false
  const shares = await em.find(ReportFolderShare, { folderId: folder.id } as Record<string, unknown>)
  const folderRec: ReportFolderRecord = {
    id: folder.id,
    kind: folder.kind,
    ownerUserId: folder.ownerUserId ?? null,
    organizationId: folder.organizationId,
    tenantId: folder.tenantId,
  }
  const ctx = buildFolderAclContext(
    access,
    shares.map((s) => ({
      id: s.id,
      folderId: s.folderId,
      principalType: s.principalType,
      principalId: s.principalId,
      permission: s.permission,
    })),
  )
  if (!canViewFolder(folderRec, ctx)) return false
  return resolveArtifactPermission({ folder: folderRec, artifactOwnerUserId: report.ownerUserId, ctx }) !== null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Route ids are uuids. A malformed id (`not-a-uuid`) must answer 404 like a
 * missing record, not reach Postgres as an invalid uuid literal (500).
 */
export function isRecordId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value)
}

export async function loadScopedReport(
  em: EntityManager,
  reportId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<Report | null> {
  if (!isRecordId(reportId)) return null
  return em.findOne(Report, {
    id: reportId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  } as Record<string, unknown>)
}

/** A dashboard is viewable under the same folder + artifact rule as a report. */
export const canViewDashboard = canRunReport

export async function loadScopedDashboard(
  em: EntityManager,
  dashboardId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<ReportDashboard | null> {
  if (!isRecordId(dashboardId)) return null
  return em.findOne(ReportDashboard, {
    id: dashboardId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  } as Record<string, unknown>)
}

/** "Parent / Child" folder path of an artifact (bounded walk; null when the folder is gone). */
export async function resolveFolderPath(
  em: EntityManager,
  folderId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<string | null> {
  const names: string[] = []
  let current: string | null = folderId
  for (let depth = 0; current && depth < 10; depth += 1) {
    const folder: ReportFolder | null = await em.findOne(ReportFolder, {
      id: current,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!folder) break
    names.unshift(folder.name)
    current = folder.parentFolderId ?? null
  }
  return names.length ? names.join(' / ') : null
}

/**
 * Stamp `last_executed_at` with a native update so running a report or
 * dashboard never bumps `updated_at` (the optimistic-lock version editors
 * hold).
 */
export async function markArtifactExecuted(
  em: EntityManager,
  kind: 'report' | 'dashboard',
  id: string,
  scope: { tenantId: string; organizationId: string },
  at: Date = new Date(),
): Promise<void> {
  const where = { id, tenantId: scope.tenantId, organizationId: scope.organizationId } as Record<string, unknown>
  const data = { lastExecutedAt: at } as Record<string, unknown>
  if (kind === 'report') await em.nativeUpdate(Report, where, data)
  else await em.nativeUpdate(ReportDashboard, where, data)
}

/** Enabled embed of the given artifact in scope, or null. */
export async function loadScopedEmbed(
  em: EntityManager,
  embedId: string,
  artifact: { type: 'report' | 'dashboard'; id: string },
  scope: { tenantId: string; organizationId: string },
): Promise<ReportEmbed | null> {
  if (!isRecordId(embedId) || !isRecordId(artifact.id)) return null
  return em.findOne(ReportEmbed, {
    id: embedId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    artifactType: artifact.type,
    artifactId: artifact.id,
    deletedAt: null,
  } as Record<string, unknown>)
}
