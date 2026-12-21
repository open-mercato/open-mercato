"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Button } from '@open-mercato/ui/primitives/button'
import { RowActions, type RowActionItem } from '@open-mercato/ui/backend/RowActions'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Plus } from 'lucide-react'
import { NewFolderDialog, type NewFolderParent } from '../components/NewFolderDialog'
import { ShareFolderDialog } from '../components/ShareFolderDialog'
import { MoveToFolderDialog } from '../components/MoveToFolderDialog'
import { DuplicateDialog } from '../components/DuplicateDialog'
import { RenameFolderDialog } from '../components/RenameFolderDialog'
import { folderMoveTargets, reportMoveTargets, folderDisplayName } from '../lib/folder-tree'
import { datasetDisplayLabel } from '../lib/snapshots'
import { FolderNavigator, groupFolders, type FolderRow } from '../components/FolderNavigator'

type ReportType = 'flat_list' | 'grouped' | 'pivot' | 'chart' | 'summary'

type ReportRow = {
  id: string
  name: string
  description: string | null
  type: ReportType
  datasetId: string
  folderId: string
  ownerUserId: string
  visibility: 'private' | 'public'
  permission: 'view' | 'edit'
  definition?: { type?: ReportType } & Record<string, unknown> | null
  parameters?: unknown[]
  lastExecutedAt: string | null
  updatedAt: string | null
}

type FolderDeleteConflict = { code?: string; activeSchedules?: number; activeSnapshots?: number }

/** The server's error message when it sent one, else the fallback. */
function errorMessage(result: unknown, fallback: string): string {
  const error = result && typeof result === 'object' ? (result as { error?: unknown }).error : null
  return typeof error === 'string' && error.trim() ? error : fallback
}

type FoldersResponse = { items?: FolderRow[] }
type ReportsResponse = {
  items?: ReportRow[]
  total?: number
  page?: number
  totalPages?: number
}

const REPORT_TYPES: ReportType[] = ['flat_list', 'grouped', 'pivot', 'chart', 'summary']

function formatDate(value: string | null | undefined, fallback: string): string {
  if (!value) return fallback
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return fallback
  return date.toLocaleString()
}

export default function ReportsListPage() {
  const router = useRouter()
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const [folders, setFolders] = React.useState<FolderRow[]>([])
  const [foldersLoading, setFoldersLoading] = React.useState(true)
  const [selectedFolderId, setSelectedFolderId] = React.useState<string | null>(null)

  const [rows, setRows] = React.useState<ReportRow[]>([])
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(50)
  const [search, setSearch] = React.useState('')
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [datasetLabels, setDatasetLabels] = React.useState<Map<string, string>>(new Map())

  React.useEffect(() => {
    let cancelled = false
    apiCall<{ items?: Array<{ id: string; labelKey: string }> }>('/api/reports/datasets', undefined, { fallback: { items: [] } }).then((call) => {
      if (cancelled || !call.ok) return
      const items = Array.isArray(call.result?.items) ? call.result!.items! : []
      setDatasetLabels(new Map(items.map((dataset) => [dataset.id, datasetDisplayLabel(dataset, t)])))
    }).catch(() => {
      // Labels are cosmetic: without them the list falls back to dataset ids.
    })
    return () => {
      cancelled = true
    }
  }, [scopeVersion, t])

  React.useEffect(() => {
    let cancelled = false
    async function loadFolders() {
      setFoldersLoading(true)
      try {
        const fallback: FoldersResponse = { items: [] }
        const call = await apiCall<FoldersResponse>('/api/reports/folders?pageSize=100', undefined, { fallback })
        if (cancelled) return
        if (!call.ok) {
          flash(t('reports.list.error.foldersLoad', 'Failed to load folders.'), 'error')
          setFolders([])
          return
        }
        const items = Array.isArray(call.result?.items) ? call.result.items : []
        setFolders(items)
      } catch (err) {
        if (cancelled) return
        const message = err instanceof Error ? err.message : t('reports.list.error.foldersLoad', 'Failed to load folders.')
        flash(message, 'error')
      } finally {
        if (!cancelled) setFoldersLoading(false)
      }
    }
    loadFolders()
    return () => { cancelled = true }
  }, [scopeVersion, reloadToken, t])

  const groups = React.useMemo(() => groupFolders(folders), [folders])

  const [newFolderOpen, setNewFolderOpen] = React.useState(false)
  const [shareFolder, setShareFolder] = React.useState<{ id: string; name: string } | null>(null)
  const newFolderParent = React.useMemo<NewFolderParent | null>(() => {
    const selected = folders.find((folder) => folder.id === selectedFolderId)
    if (!selected || selected.permission !== 'edit') return null
    return { id: selected.id, name: selected.name, kind: selected.kind }
  }, [folders, selectedFolderId])
  const handleFolderCreated = React.useCallback((folderId: string | null) => {
    setReloadToken((token) => token + 1)
    if (folderId) setSelectedFolderId(folderId)
  }, [])

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams()
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    if (selectedFolderId) params.set('folderId', selectedFolderId)
    const trimmed = search.trim()
    if (trimmed) params.set('q', trimmed)
    const typeFilter = filterValues.type
    if (typeof typeFilter === 'string' && typeFilter.trim()) params.set('type', typeFilter)
    return params.toString()
  }, [filterValues, page, pageSize, search, selectedFolderId])

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      try {
        const fallback: ReportsResponse = { items: [], total: 0, totalPages: 1 }
        const call = await apiCall<ReportsResponse>(`/api/reports/reports?${queryParams}`, undefined, { fallback })
        if (cancelled) return
        if (!call.ok) {
          flash(t('reports.list.error.load', 'Failed to load reports.'), 'error')
          setRows([])
          setTotal(0)
          setTotalPages(1)
          return
        }
        const payload = call.result ?? fallback
        const items = Array.isArray(payload.items) ? payload.items : []
        setRows(items)
        setTotal(typeof payload.total === 'number' ? payload.total : items.length)
        setTotalPages(typeof payload.totalPages === 'number' ? payload.totalPages : 1)
      } catch (err) {
        if (cancelled) return
        const message = err instanceof Error ? err.message : t('reports.list.error.load', 'Failed to load reports.')
        flash(message, 'error')
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [queryParams, reloadToken, scopeVersion, t])

  const handleRefresh = React.useCallback(() => {
    setReloadToken((token) => token + 1)
  }, [])

  const handleDelete = React.useCallback(
    async (report: ReportRow) => {
      const name = report.name || t('reports.list.deleteFallbackName', 'this report')
      const confirmed = await confirm({
        title: t('reports.list.deleteConfirm', 'Delete report "{name}"?').replace('{name}', name),
        variant: 'destructive',
      })
      if (!confirmed) return
      try {
        await withScopedApiRequestHeaders(buildOptimisticLockHeader(report.updatedAt), () =>
          apiCallOrThrow(`/api/reports/reports?id=${encodeURIComponent(report.id)}`, {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
          }))
        setRows((prev) => prev.filter((row) => row.id !== report.id))
        setTotal((prev) => Math.max(prev - 1, 0))
        flash(t('reports.list.deleteSuccess', 'Report deleted.'), 'success')
        handleRefresh()
      } catch (err) {
        if (surfaceRecordConflict(err, t, { onRefresh: handleRefresh })) return
        const message = err instanceof Error ? err.message : t('reports.list.deleteError', 'Failed to delete report.')
        flash(message, 'error')
      }
    },
    [confirm, handleRefresh, t],
  )

  const [renameTarget, setRenameTarget] = React.useState<FolderRow | null>(null)
  const [moveFolderTarget, setMoveFolderTarget] = React.useState<FolderRow | null>(null)
  const [moveReportTarget, setMoveReportTarget] = React.useState<ReportRow | null>(null)

  const renameFolder = React.useCallback(async (name: string) => {
    if (!renameTarget) return
    const call = await withScopedApiRequestHeaders(buildOptimisticLockHeader(renameTarget.updatedAt), () =>
      apiCall('/api/reports/folders', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: renameTarget.id, name }),
      }))
    if (!call.ok) {
      if (surfaceRecordConflict({ status: call.status, body: call.result }, t, { onRefresh: handleRefresh })) throw new Error('rename failed')
      flash(errorMessage(call.result, t('reports.list.folders.rename.error', 'Failed to rename folder.')), 'error')
      throw new Error('rename failed')
    }
    flash(t('reports.list.folders.rename.success', 'Folder renamed.'), 'success')
    handleRefresh()
  }, [handleRefresh, renameTarget, t])

  const moveFolder = React.useCallback(async (parentFolderId: string | null) => {
    if (!moveFolderTarget) return
    const call = await withScopedApiRequestHeaders(buildOptimisticLockHeader(moveFolderTarget.updatedAt), () =>
      apiCall('/api/reports/folders', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: moveFolderTarget.id, parentFolderId }),
      }))
    if (!call.ok) {
      if (surfaceRecordConflict({ status: call.status, body: call.result }, t, { onRefresh: handleRefresh })) throw new Error('move failed')
      flash(errorMessage(call.result, t('reports.list.folders.move.error', 'Failed to move folder.')), 'error')
      throw new Error('move failed')
    }
    flash(t('reports.list.folders.move.success', 'Folder moved.'), 'success')
    handleRefresh()
  }, [handleRefresh, moveFolderTarget, t])

  const moveReport = React.useCallback(async (folderId: string | null) => {
    if (!moveReportTarget || !folderId) return
    const call = await withScopedApiRequestHeaders(buildOptimisticLockHeader(moveReportTarget.updatedAt), () =>
      apiCall('/api/reports/reports', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: moveReportTarget.id, folderId }),
      }))
    if (!call.ok) {
      if (surfaceRecordConflict({ status: call.status, body: call.result }, t, { onRefresh: handleRefresh })) throw new Error('move failed')
      flash(errorMessage(call.result, t('reports.list.move.error', 'Failed to move report.')), 'error')
      throw new Error('move failed')
    }
    flash(t('reports.list.move.success', 'Report moved.'), 'success')
    handleRefresh()
  }, [handleRefresh, moveReportTarget, t])

  const handleDeleteFolder = React.useCallback(async (folder: FolderRow) => {
    const confirmed = await confirm({
      title: t('reports.list.folders.delete.confirm', 'Delete folder "{name}"?', { name: folderDisplayName(folder) }),
      text: t('reports.list.folders.delete.description', 'Its sub-folders, reports and dashboards are deleted with it. You can undo this right after.'),
      variant: 'destructive',
    })
    if (!confirmed) return
    const remove = (withSchedules: boolean) =>
      withScopedApiRequestHeaders(buildOptimisticLockHeader(folder.updatedAt), () =>
        apiCall<FolderDeleteConflict & { error?: string }>(
          `/api/reports/folders?id=${encodeURIComponent(folder.id)}${withSchedules ? '&withSchedules=true' : ''}`,
          { method: 'DELETE' },
        ))
    let call = await remove(false)
    if (call.status === 409 && call.result?.code === 'folder_has_active_schedules') {
      const alsoConfirmed = await confirm({
        title: t('reports.list.folders.delete.activeTitle', 'The folder has active schedules'),
        text: t(
          'reports.list.folders.delete.activeText',
          'Reports in this folder have active schedules: {schedules}, active snapshot captures: {snapshots}. They stop and are deleted with the folder.',
          { schedules: String(call.result.activeSchedules ?? 0), snapshots: String(call.result.activeSnapshots ?? 0) },
        ),
        confirmText: t('reports.list.folders.delete.withSchedules', 'Delete with schedules'),
        variant: 'destructive',
      })
      if (!alsoConfirmed) return
      call = await remove(true)
    }
    if (!call.ok) {
      if (surfaceRecordConflict({ status: call.status, body: call.result }, t, { onRefresh: handleRefresh })) return
      flash(errorMessage(call.result, t('reports.list.folders.delete.error', 'Failed to delete folder.')), 'error')
      return
    }
    flash(t('reports.list.folders.delete.success', 'Folder deleted.'), 'success')
    setSelectedFolderId(null)
    setPage(1)
    handleRefresh()
  }, [confirm, handleRefresh, t])

  const [duplicateTarget, setDuplicateTarget] = React.useState<ReportRow | null>(null)

  const folderMoveOptions = React.useMemo(() => {
    if (!moveFolderTarget) return { top: false, targets: [] as Array<{ id: string; name: string; depth: number }> }
    const { top, folders: entries } = folderMoveTargets(folders, moveFolderTarget)
    return { top, targets: entries.map(({ folder, depth }) => ({ id: folder.id, name: folderDisplayName(folder), depth })) }
  }, [folders, moveFolderTarget])

  const reportMoveOptions = React.useMemo(
    () => (moveReportTarget
      ? reportMoveTargets(folders, moveReportTarget.folderId).map(({ folder, depth }) => ({ id: folder.id, name: folderDisplayName(folder), depth }))
      : []),
    [folders, moveReportTarget],
  )

  const typeLabel = React.useCallback(
    (type: ReportType): string => t(`reports.list.types.${type}`, type),
    [t],
  )

  const filters = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'type',
        label: t('reports.list.filters.type', 'Type'),
        type: 'select',
        options: REPORT_TYPES.map((type) => ({ value: type, label: typeLabel(type) })),
      },
    ],
    [t, typeLabel],
  )

  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    setFilterValues(values)
    setPage(1)
  }, [])

  const handleFiltersClear = React.useCallback(() => {
    setFilterValues({})
    setPage(1)
  }, [])

  const columns = React.useMemo<ColumnDef<ReportRow>[]>(() => {
    const noValue = <span className="text-sm text-muted-foreground">{t('reports.list.noValue', '—')}</span>
    return [
      {
        accessorKey: 'name',
        header: t('reports.list.columns.name', 'Name'),
        cell: ({ row }) => (
          <Link
            href={`/backend/reports/${row.original.id}`}
            className="font-medium hover:underline"
          >
            {row.original.name}
          </Link>
        ),
      },
      {
        accessorKey: 'type',
        header: t('reports.list.columns.type', 'Type'),
        cell: ({ row }) => <span className="text-sm">{typeLabel(row.original.type)}</span>,
      },
      {
        accessorKey: 'datasetId',
        header: t('reports.list.columns.dataset', 'Dataset'),
        cell: ({ row }) => (
          <span className="text-sm" title={row.original.datasetId}>
            {datasetLabels.get(row.original.datasetId) ?? row.original.datasetId}
          </span>
        ),
      },
      {
        accessorKey: 'updatedAt',
        header: t('reports.list.columns.updated', 'Updated'),
        cell: ({ row }) =>
          row.original.updatedAt
            ? <span className="text-sm">{formatDate(row.original.updatedAt, t('reports.list.noValue', '—'))}</span>
            : noValue,
      },
    ]
  }, [datasetLabels, t, typeLabel])

  const newReportHref = selectedFolderId
    ? `/backend/reports/new?folderId=${encodeURIComponent(selectedFolderId)}`
    : '/backend/reports/new'

  const newReportButton = (
    <Button asChild>
      <Link href={newReportHref}>
        <Plus className="size-4" aria-hidden />
        <span>{t('reports.list.actions.new', 'New report')}</span>
      </Link>
    </Button>
  )

  const emptyState = (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-muted-foreground/40 bg-muted/30 px-6 py-12 text-center">
      <p className="text-sm font-medium text-foreground">
        {t('reports.list.empty.title', 'No reports yet')}
      </p>
      <p className="mt-2 max-w-md text-sm text-muted-foreground">
        {t(
          'reports.list.empty.description',
          'Create your first report to start analyzing your data. Pick a dataset, choose fields, save it to a folder.',
        )}
      </p>
      <div className="mt-4">
        <Button asChild size="sm" variant="outline">
          <Link href={newReportHref}>
            <Plus className="size-4" aria-hidden />
            <span>{t('reports.list.actions.new', 'New report')}</span>
          </Link>
        </Button>
      </div>
    </div>
  )

  return (
    <Page>
      <PageBody>
        <div className="flex flex-col gap-4 lg:flex-row">
          <FolderNavigator
            groups={groups}
            selectedFolderId={selectedFolderId}
            onSelect={(id) => { setSelectedFolderId(id); setPage(1) }}
            onCreateFolder={() => setNewFolderOpen(true)}
            onShareFolder={(folder) => setShareFolder({ id: folder.id, name: folderDisplayName(folder) })}
            onRenameFolder={setRenameTarget}
            onMoveFolder={setMoveFolderTarget}
            onDeleteFolder={(folder) => void handleDeleteFolder(folder)}
            isLoading={foldersLoading}
            t={t}
          />
          <div className="min-w-0 flex-1">
            <DataTable<ReportRow>
              title={t('reports.list.title', 'Reports')}
              refreshButton={{
                label: t('reports.list.actions.refresh', 'Refresh'),
                onRefresh: () => { setSearch(''); setPage(1); handleRefresh() },
              }}
              actions={newReportButton}
              columns={columns}
              data={rows}
              searchValue={search}
              onSearchChange={(value) => { setSearch(value); setPage(1) }}
              searchPlaceholder={t('reports.list.searchPlaceholder', 'Search reports…')}
              filters={filters}
              filterValues={filterValues}
              onFiltersApply={handleFiltersApply}
              onFiltersClear={handleFiltersClear}
              entityIds={['reports:report']}
              onRowClick={(row) => router.push(`/backend/reports/${row.id}`)}
              rowActions={(row) => {
                const items: RowActionItem[] = [
                  {
                    id: 'open',
                    label: t('reports.list.actions.open', 'Open'),
                    onSelect: () => router.push(`/backend/reports/${row.id}`),
                  },
                  {
                    id: 'open-new-tab',
                    label: t('reports.list.actions.openInNewTab', 'Open in new tab'),
                    onSelect: () => window.open(`/backend/reports/${row.id}`, '_blank', 'noopener'),
                  },
                  {
                    id: 'duplicate',
                    label: t('reports.list.actions.duplicate', 'Duplicate'),
                    onSelect: () => setDuplicateTarget(row),
                  },
                  {
                    id: 'schedule',
                    label: t('reports.list.actions.schedule', 'Schedule…'),
                    onSelect: () => router.push(`/backend/reports/schedules/new?reportId=${encodeURIComponent(row.id)}`),
                  },
                ]
                if (row.permission === 'edit') {
                  items.push(
                    {
                      id: 'move',
                      label: t('reports.list.actions.move', 'Move…'),
                      onSelect: () => setMoveReportTarget(row),
                    },
                    {
                      id: 'delete',
                      label: t('reports.list.actions.delete', 'Delete'),
                      destructive: true,
                      onSelect: () => handleDelete(row),
                    },
                  )
                }
                return <RowActions items={items} />
              }}
              pagination={{ page, pageSize, total, totalPages, onPageChange: setPage }}
              isLoading={isLoading}
              emptyState={emptyState}
            />
          </div>
        </div>
      </PageBody>
      <ShareFolderDialog
        open={shareFolder !== null}
        onOpenChange={(open) => { if (!open) setShareFolder(null) }}
        folder={shareFolder}
      />
      <NewFolderDialog
        open={newFolderOpen}
        onOpenChange={setNewFolderOpen}
        parent={newFolderParent}
        onCreated={handleFolderCreated}
      />
      <RenameFolderDialog
        open={renameTarget !== null}
        onOpenChange={(open) => { if (!open) setRenameTarget(null) }}
        currentName={renameTarget?.name ?? ''}
        onRename={renameFolder}
      />
      <MoveToFolderDialog
        open={moveFolderTarget !== null}
        onOpenChange={(open) => { if (!open) setMoveFolderTarget(null) }}
        title={t('reports.list.folders.move.title', 'Move folder "{name}"', { name: moveFolderTarget?.name ?? '' })}
        description={t('reports.list.folders.move.description', 'A folder moves within its visibility: private folders under private folders, public under public.')}
        allowTopLevel={folderMoveOptions.top}
        targets={folderMoveOptions.targets}
        onMove={moveFolder}
      />
      <MoveToFolderDialog
        open={moveReportTarget !== null}
        onOpenChange={(open) => { if (!open) setMoveReportTarget(null) }}
        title={t('reports.list.move.title', 'Move report "{name}"', { name: moveReportTarget?.name ?? '' })}
        description={t('reports.list.move.description', 'The report takes the access of the folder it moves to.')}
        allowTopLevel={false}
        targets={reportMoveOptions}
        onMove={moveReport}
      />
      {duplicateTarget ? (
        <DuplicateDialog
          open
          onOpenChange={(open) => { if (!open) setDuplicateTarget(null) }}
          kind="report"
          source={{ id: duplicateTarget.id, name: duplicateTarget.name, folderId: duplicateTarget.folderId ?? null }}
          onDuplicated={(id) => router.push(`/backend/reports/${id}?view=configure`)}
        />
      ) : null}
      {ConfirmDialogElement}
    </Page>
  )
}
