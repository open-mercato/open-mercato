"use client"

import * as React from 'react'
import { Folder, FolderLock, FolderPlus, Share2, ChevronRight, ChevronDown, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import type { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { readJsonFromLocalStorage, writeJsonToLocalStorage } from '@open-mercato/shared/lib/browser/safeLocalStorage'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { folderDisplayName, orderFolderTree, type FolderTreeEntry } from '../lib/folder-tree'

/** Remembers whether the reports list shows the folders panel or the narrow rail. */
export const FOLDERS_PANEL_STORAGE_KEY = 'om:reports:list:folders-panel'

export type FolderRow = {
  id: string
  parentFolderId: string | null
  kind: 'private' | 'public'
  ownerUserId: string | null
  ownedByViewer: boolean
  ownerLabel?: string | null
  name: string
  position: number
  permission: 'view' | 'edit'
  canShare?: boolean
  updatedAt?: string | null
}

export type FolderGroupKey = 'mine' | 'public' | 'shared'

export type FolderGroup = {
  key: FolderGroupKey
  labelKey: string
  fallback: string
  icon: React.ReactNode
  items: Array<FolderTreeEntry<FolderRow>>
}

export function groupFolders(folders: FolderRow[]): FolderGroup[] {
  const mine: FolderRow[] = []
  const publicFolders: FolderRow[] = []
  const shared: FolderRow[] = []
  for (const folder of folders) {
    if (folder.kind === 'private') {
      if (folder.ownedByViewer) mine.push(folder)
      else shared.push(folder)
    } else {
      publicFolders.push(folder)
    }
  }
  return [
    {
      key: 'mine',
      labelKey: 'reports.list.folders.privateRoot',
      fallback: 'My Reports',
      icon: <FolderLock className="size-4" aria-hidden />,
      items: orderFolderTree(mine),
    },
    {
      key: 'public',
      labelKey: 'reports.list.folders.publicRoot',
      fallback: 'Public',
      icon: <Folder className="size-4" aria-hidden />,
      items: orderFolderTree(publicFolders),
    },
    {
      key: 'shared',
      labelKey: 'reports.list.folders.sharedRoot',
      fallback: 'Shared with me',
      icon: <Share2 className="size-4" aria-hidden />,
      items: orderFolderTree(shared),
    },
  ]
}

export type FolderNavigatorProps = {
  groups: FolderGroup[]
  selectedFolderId: string | null
  onSelect: (folderId: string | null) => void
  onCreateFolder: () => void
  onShareFolder: (folder: FolderRow) => void
  onRenameFolder: (folder: FolderRow) => void
  onMoveFolder: (folder: FolderRow) => void
  onDeleteFolder: (folder: FolderRow) => void
  isLoading: boolean
  t: ReturnType<typeof useT>
}

export function FolderNavigator({
  groups,
  selectedFolderId,
  onSelect,
  onCreateFolder,
  onShareFolder,
  onRenameFolder,
  onMoveFolder,
  onDeleteFolder,
  isLoading,
  t,
}: FolderNavigatorProps) {
  const [openGroups, setOpenGroups] = React.useState<Record<FolderGroupKey, boolean>>({
    mine: true,
    public: true,
    shared: true,
  })
  const toggleGroup = React.useCallback((key: FolderGroupKey) => {
    setOpenGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }, [])
  const [collapsed, setCollapsedState] = React.useState(false)
  React.useEffect(() => {
    setCollapsedState(readJsonFromLocalStorage<boolean>(FOLDERS_PANEL_STORAGE_KEY, false) === true)
  }, [])
  const setCollapsed = React.useCallback((next: boolean) => {
    setCollapsedState(next)
    writeJsonToLocalStorage(FOLDERS_PANEL_STORAGE_KEY, next)
  }, [])

  if (collapsed) {
    return (
      <aside className="flex shrink-0 items-start lg:flex-col" data-testid="reports-folders-rail">
        <IconButton
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setCollapsed(false)}
          aria-label={t('reports.list.folders.expand', 'Show folders')}
          aria-expanded={false}
          title={t('reports.list.folders.expand', 'Show folders')}
          data-testid="reports-folders-expand"
        >
          <PanelLeftOpen className="size-4" aria-hidden />
        </IconButton>
      </aside>
    )
  }

  return (
    <aside className="w-full shrink-0 rounded-md border border-border bg-card p-3 lg:w-72" data-testid="reports-folders-panel">
      <div className="mb-2 flex items-center justify-between gap-1">
        <h2 className="text-overline text-muted-foreground">{t('reports.list.folders.title', 'Folders')}</h2>
        <span className="flex-1" />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2"
          onClick={onCreateFolder}
          aria-label={t('reports.list.folders.create.title', 'New folder')}
        >
          <FolderPlus className="size-4" aria-hidden />
          <span className="text-xs">{t('reports.list.folders.create.button', 'New')}</span>
        </Button>
        <IconButton
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setCollapsed(true)}
          aria-label={t('reports.list.folders.collapse', 'Hide folders')}
          aria-expanded
          title={t('reports.list.folders.collapse', 'Hide folders')}
          data-testid="reports-folders-collapse"
        >
          <PanelLeftClose className="size-4" aria-hidden />
        </IconButton>
      </div>
      <Button
        type="button"
        variant={selectedFolderId === null ? 'secondary' : 'ghost'}
        size="sm"
        className="mb-3 w-full justify-start"
        onClick={() => onSelect(null)}
      >
        {t('reports.list.folders.allReports', 'All reports')}
      </Button>
      <nav aria-label={t('reports.list.folders.title', 'Folders')} className="flex flex-col gap-3">
        {isLoading ? (
          <p className="px-2 text-sm text-muted-foreground">{t('reports.list.folders.loading', 'Loading folders…')}</p>
        ) : (
          groups.map((group) => (
            <div key={group.key} className="space-y-1">
              <Button
                type="button"
                variant="muted"
                size="sm"
                className="h-auto w-full justify-between px-2 py-1"
                onClick={() => toggleGroup(group.key)}
                aria-expanded={openGroups[group.key]}
              >
                <span className="inline-flex items-center gap-2">
                  {group.icon}
                  <span className="text-sm font-medium">{t(group.labelKey, group.fallback)}</span>
                  <span className="text-xs text-muted-foreground">({group.items.length})</span>
                </span>
                {openGroups[group.key] ? (
                  <ChevronDown className="size-4" aria-hidden />
                ) : (
                  <ChevronRight className="size-4" aria-hidden />
                )}
              </Button>
              {openGroups[group.key] ? (
                group.items.length ? (
                  <ul className="space-y-0.5">
                    {group.items.map(({ folder, depth }) => {
                      const isActive = folder.id === selectedFolderId
                      return (
                        <li
                          key={folder.id}
                          className="group flex items-center gap-1"
                          style={depth > 0 ? { paddingLeft: `${depth * 16}px` } : undefined}
                          data-folder-id={folder.id}
                        >
                          <Button
                            type="button"
                            variant={isActive ? 'secondary' : 'ghost'}
                            size="sm"
                            className={cn(
                              'h-auto min-w-0 flex-1 justify-start px-2 py-1 text-left',
                              isActive ? 'font-medium' : 'font-normal',
                            )}
                            onClick={() => onSelect(folder.id)}
                          >
                            <Folder className="size-4 text-muted-foreground" aria-hidden />
                            <span className="truncate">{folderDisplayName(folder)}</span>
                          </Button>
                          {folder.canShare ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 shrink-0 px-2 opacity-60 group-hover:opacity-100 focus-visible:opacity-100"
                              onClick={() => onShareFolder(folder)}
                              aria-label={t('reports.list.folders.share.action', 'Share folder')}
                              title={t('reports.list.folders.share.action', 'Share folder')}
                            >
                              <Share2 className="size-4" aria-hidden />
                            </Button>
                          ) : null}
                          {folder.permission === 'edit' ? (
                            <RowActions
                              items={[
                                { id: 'rename', label: t('reports.list.folders.actions.rename', 'Rename'), onSelect: () => onRenameFolder(folder) },
                                { id: 'move', label: t('reports.list.folders.actions.move', 'Move…'), onSelect: () => onMoveFolder(folder) },
                                { id: 'delete', label: t('reports.list.folders.actions.delete', 'Delete'), destructive: true, onSelect: () => onDeleteFolder(folder) },
                              ]}
                            />
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="px-2 text-xs text-muted-foreground">{t('reports.list.folders.empty', 'No folders yet')}</p>
                )
              ) : null}
            </div>
          ))
        )}
      </nav>
    </aside>
  )
}
