/**
 * Pure helpers for the folder navigator: tree order with depth, the descendants of a folder,
 * and the folders a folder or a report may be moved to. Folders arrive as a flat list from
 * `GET /api/reports/folders`; a parent the viewer cannot see makes its child a top-level node.
 */

export type FolderNode = {
  id: string
  parentFolderId: string | null
  kind: 'private' | 'public'
  name: string
  position: number
  permission: 'view' | 'edit'
  ownedByViewer?: boolean
  ownerLabel?: string | null
}

export type FolderTreeEntry<T extends FolderNode> = { folder: T; depth: number }

function byPositionThenName(a: FolderNode, b: FolderNode): number {
  return a.position - b.position || a.name.localeCompare(b.name)
}

/** Depth-first order: each folder followed by its visible children, siblings by position then name. */
export function orderFolderTree<T extends FolderNode>(folders: T[]): Array<FolderTreeEntry<T>> {
  const ids = new Set(folders.map((folder) => folder.id))
  const children = new Map<string | null, T[]>()
  for (const folder of folders) {
    const parent = folder.parentFolderId && ids.has(folder.parentFolderId) ? folder.parentFolderId : null
    const list = children.get(parent) ?? []
    list.push(folder)
    children.set(parent, list)
  }
  for (const list of children.values()) list.sort(byPositionThenName)
  const out: Array<FolderTreeEntry<T>> = []
  const seen = new Set<string>()
  const walk = (parent: string | null, depth: number) => {
    for (const folder of children.get(parent) ?? []) {
      if (seen.has(folder.id)) continue
      seen.add(folder.id)
      out.push({ folder, depth })
      walk(folder.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
}

/** Ids of every visible folder below `folderId` (not the folder itself). */
export function descendantFolderIds(folders: FolderNode[], folderId: string): Set<string> {
  const out = new Set<string>()
  const queue = [folderId]
  while (queue.length) {
    const current = queue.shift()!
    for (const folder of folders) {
      if (folder.parentFolderId === current && !out.has(folder.id)) {
        out.add(folder.id)
        queue.push(folder.id)
      }
    }
  }
  return out
}

/**
 * Where `folder` may move: editable folders of the same visibility that are not the folder,
 * its descendants or its current parent. The top level (null) is offered unless the folder is
 * already there.
 */
export function folderMoveTargets<T extends FolderNode>(folders: T[], folder: FolderNode): { top: boolean; folders: Array<FolderTreeEntry<T>> } {
  const blocked = descendantFolderIds(folders, folder.id)
  blocked.add(folder.id)
  return {
    top: folder.parentFolderId !== null,
    folders: orderFolderTree(folders).filter(
      ({ folder: candidate }) =>
        candidate.kind === folder.kind
        && candidate.permission === 'edit'
        && !blocked.has(candidate.id)
        && candidate.id !== folder.parentFolderId,
    ),
  }
}

/** Editable folders a report in `currentFolderId` may move to (any visibility). */
export function reportMoveTargets<T extends FolderNode>(folders: T[], currentFolderId: string | null): Array<FolderTreeEntry<T>> {
  return orderFolderTree(folders).filter(({ folder }) => folder.permission === 'edit' && folder.id !== currentFolderId)
}

/**
 * The name a folder is shown under: another user's private root folder adds its owner
 * ("My Reports (anna@acme.com)"), since every user's root has the same default name.
 */
export function folderDisplayName(folder: {
  name: string
  kind: 'private' | 'public'
  parentFolderId: string | null
  ownedByViewer?: boolean
  ownerLabel?: string | null
}): string {
  if (folder.kind === 'private' && folder.ownedByViewer === false && folder.parentFolderId === null && folder.ownerLabel) {
    return `${folder.name} (${folder.ownerLabel})`
  }
  return folder.name
}
