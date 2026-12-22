import type { EntityManager } from '@mikro-orm/postgresql'
import { ReportFolder, ReportFolderShare } from '../data/entities'
import { buildFolderAclContext, type ReportsAccess } from './access'
import { canViewFolder, type FolderAclContext, type ReportFolderRecord } from './folder-acl'

export type VisibleFolders = {
  /** Live folders of the organization the caller may view, by id. */
  folders: Map<string, ReportFolderRecord>
  ctx: FolderAclContext
}

/**
 * Folders the caller may view. Lists of reports and dashboards filter by these
 * ids in SQL and page there, instead of loading every artifact of the tenant
 * and applying the folder ACL in memory. Folders are far fewer than artifacts.
 */
export async function loadVisibleFolders(
  em: EntityManager,
  access: Pick<ReportsAccess, 'tenantId' | 'organizationId' | 'userId' | 'roleIds' | 'userFeatures'>,
): Promise<VisibleFolders> {
  const rows = await em.find(
    ReportFolder,
    { tenantId: access.tenantId, organizationId: access.organizationId, deletedAt: null } as Record<string, unknown>,
    { fields: ['id', 'kind', 'ownerUserId', 'organizationId', 'tenantId'] as never },
  )
  const folderIds = rows.map((row) => row.id)
  const shares = folderIds.length
    ? await em.find(ReportFolderShare, { tenantId: access.tenantId, organizationId: access.organizationId, folderId: { $in: folderIds } } as Record<string, unknown>)
    : []
  const ctx = buildFolderAclContext(
    access,
    shares.map((share) => ({
      id: share.id,
      folderId: share.folderId,
      principalType: share.principalType,
      principalId: share.principalId,
      permission: share.permission,
    })),
  )
  const folders = new Map<string, ReportFolderRecord>()
  for (const row of rows) {
    const record: ReportFolderRecord = {
      id: row.id,
      kind: row.kind,
      ownerUserId: row.ownerUserId ?? null,
      organizationId: row.organizationId,
      tenantId: row.tenantId,
    }
    if (canViewFolder(record, ctx)) folders.set(row.id, record)
  }
  return { folders, ctx }
}

/** Folder ids a list may read: all visible ones, or the requested one when it is visible. */
export function listableFolderIds(visible: VisibleFolders, requested?: string | null): string[] {
  if (requested) return visible.folders.has(requested) ? [requested] : []
  return Array.from(visible.folders.keys())
}
