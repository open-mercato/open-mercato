"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Button } from '@open-mercato/ui/primitives/button'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { Plus } from 'lucide-react'
import { describeRawCadence } from '../schedules/components/cadence-text'

export type SnapshotRow = {
  id: string
  datasetId: string
  reportId: string
  reportName: string | null
  name: string
  cadence: string
  timezone: string
  retentionDays: number
  enabled: boolean
  nextRunAt: string | null
  lastRunAt: string | null
  lastRowCount: number | null
  lastError: string | null
  failureCount: number
  updatedAt: string | null
}

type SnapshotsResponse = { items?: SnapshotRow[]; total?: number; totalPages?: number }

function formatDate(value: string | null | undefined): string | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString()
}

export default function SnapshotsListPage() {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({ contextId: 'reports.snapshots' })
  const [rows, setRows] = React.useState<SnapshotRow[]>([])
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [page, setPage] = React.useState(1)
  const pageSize = 50
  const [isLoading, setIsLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)
  const noValue = t('reports.snapshots.list.noValue', '—')

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      const fallback: SnapshotsResponse = { items: [], total: 0, totalPages: 1 }
      const call = await apiCall<SnapshotsResponse>(`/api/reports/snapshots?page=${page}&pageSize=${pageSize}`, undefined, { fallback })
      if (cancelled) return
      if (!call.ok) {
        flash(t('reports.snapshots.list.error.load', 'Failed to load snapshots.'), 'error')
        setRows([])
        setTotal(0)
        setTotalPages(1)
      } else {
        const items = Array.isArray(call.result?.items) ? call.result!.items! : []
        setRows(items)
        setTotal(typeof call.result?.total === 'number' ? call.result.total : items.length)
        setTotalPages(typeof call.result?.totalPages === 'number' ? call.result.totalPages : 1)
      }
      setIsLoading(false)
    }
    load().catch(() => {
      if (!cancelled) setIsLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [page, reloadToken, scopeVersion, t])

  const refresh = React.useCallback(() => setReloadToken((value) => value + 1), [])

  const update = React.useCallback(async (snapshot: SnapshotRow, body: Record<string, unknown>, successKey: string, successFallback: string) => {
    try {
      await runMutation({
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(snapshot.updatedAt),
          () => apiCallOrThrow('/api/reports/snapshots', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: snapshot.id, ...body }),
          }),
        ),
        context: { snapshotId: snapshot.id, retryLastMutation },
        mutationPayload: { id: snapshot.id, ...body },
      })
      flash(t(successKey, successFallback), 'success')
      refresh()
    } catch (err) {
      flash(err instanceof Error ? err.message : t('reports.snapshots.list.error.update', 'Failed to update the snapshot.'), 'error')
    }
  }, [refresh, retryLastMutation, runMutation, t])

  const remove = React.useCallback(async (snapshot: SnapshotRow) => {
    const confirmed = await confirm({
      title: t('reports.snapshots.list.deleteConfirm', 'Delete snapshot "{name}"?').replace('{name}', snapshot.name),
      text: t('reports.snapshots.list.deleteHint', 'Its captured history is deleted and reports built on it stop working.'),
      variant: 'destructive',
    })
    if (!confirmed) return
    try {
      await runMutation({
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(snapshot.updatedAt),
          () => apiCallOrThrow(`/api/reports/snapshots?id=${encodeURIComponent(snapshot.id)}`, { method: 'DELETE' }),
        ),
        context: { snapshotId: snapshot.id, retryLastMutation },
        mutationPayload: { id: snapshot.id },
      })
      flash(t('reports.snapshots.list.deleteSuccess', 'Snapshot deleted.'), 'success')
      refresh()
    } catch (err) {
      flash(err instanceof Error ? err.message : t('reports.snapshots.list.error.delete', 'Failed to delete the snapshot.'), 'error')
    }
  }, [confirm, refresh, retryLastMutation, runMutation, t])

  const columns = React.useMemo<ColumnDef<SnapshotRow>[]>(() => [
    {
      accessorKey: 'name',
      header: t('reports.snapshots.list.columns.name', 'Name'),
      cell: ({ row }) => (
        <div className="flex flex-col">
          <span className="font-medium">{row.original.name}</span>
          <span className="text-xs text-muted-foreground">{row.original.reportName ?? t('reports.snapshots.list.reportMissing', 'Report deleted')}</span>
        </div>
      ),
    },
    {
      accessorKey: 'cadence',
      header: t('reports.snapshots.list.columns.cadence', 'Capture'),
      cell: ({ row }) => <span className="text-sm">{describeRawCadence(row.original.cadence, row.original.timezone, t, locale) ?? row.original.cadence}</span>,
    },
    {
      accessorKey: 'retentionDays',
      header: t('reports.snapshots.list.columns.retention', 'History'),
      cell: ({ row }) => (
        <span className="text-sm">{t('reports.snapshots.list.retentionDays', '{days} days').replace('{days}', String(row.original.retentionDays))}</span>
      ),
    },
    {
      accessorKey: 'lastRunAt',
      header: t('reports.snapshots.list.columns.lastCapture', 'Last capture'),
      cell: ({ row }) => {
        const when = formatDate(row.original.lastRunAt)
        const error = row.original.lastError
        return (
          <div className="flex flex-col">
            <span className="text-sm">{when ?? noValue}</span>
            {when && row.original.lastRowCount !== null ? (
              <span className="text-xs text-muted-foreground">
                {t('reports.snapshots.list.rows', '{count} rows').replace('{count}', String(row.original.lastRowCount))}
              </span>
            ) : null}
            {error ? (
              <span className={error === 'truncated' ? 'text-xs text-status-warning-text' : 'text-xs text-status-error-text'}>
                {t(`reports.snapshots.errors.${error}`, error)}
              </span>
            ) : null}
          </div>
        )
      },
    },
    {
      accessorKey: 'nextRunAt',
      header: t('reports.snapshots.list.columns.nextRun', 'Next capture'),
      cell: ({ row }) => <span className="text-sm">{formatDate(row.original.nextRunAt) ?? noValue}</span>,
    },
    {
      accessorKey: 'enabled',
      header: t('reports.snapshots.list.columns.enabled', 'Enabled'),
      cell: ({ row }) => (
        <span className={row.original.enabled ? 'text-status-success-text' : 'text-muted-foreground'}>
          {row.original.enabled ? t('reports.snapshots.list.enabledYes', 'On') : t('reports.snapshots.list.enabledNo', 'Off')}
        </span>
      ),
    },
  ], [locale, noValue, t])

  const newButton = (
    <Button asChild>
      <Link href="/backend/reports/snapshots/new">
        <Plus className="size-4" aria-hidden />
        <span>{t('reports.snapshots.list.actions.new', 'New snapshot')}</span>
      </Link>
    </Button>
  )

  const emptyState = (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-muted-foreground/40 bg-muted/30 px-6 py-12 text-center">
      <p className="text-sm font-medium text-foreground">{t('reports.snapshots.list.empty.title', 'No snapshots yet')}</p>
      <p className="mt-2 max-w-md text-sm text-muted-foreground">
        {t(
          'reports.snapshots.list.empty.description',
          'A snapshot stores a report\'s result on a schedule, so you can chart how it changed over time (for example open pipeline per week).',
        )}
      </p>
      <div className="mt-4">
        <Button asChild size="sm" variant="outline">
          <Link href="/backend/reports/snapshots/new">
            <Plus className="size-4" aria-hidden />
            <span>{t('reports.snapshots.list.actions.new', 'New snapshot')}</span>
          </Link>
        </Button>
      </div>
    </div>
  )

  return (
    <Page>
      <PageBody>
        <DataTable<SnapshotRow>
          title={t('reports.snapshots.list.title', 'Snapshots')}
          refreshButton={{ label: t('reports.snapshots.list.actions.refresh', 'Refresh'), onRefresh: refresh }}
          actions={newButton}
          columns={columns}
          data={rows}
          entityIds={['reports:snapshot']}
          rowActions={(row) => (
            <RowActions
              items={[
                {
                  id: 'edit',
                  label: t('reports.snapshots.list.actions.edit', 'Edit'),
                  href: `/backend/reports/snapshots/${encodeURIComponent(row.id)}`,
                },
                {
                  id: 'trend',
                  label: t('reports.snapshots.list.actions.buildReport', 'Build trend report'),
                  onSelect: () => router.push(`/backend/reports/new?datasetId=${encodeURIComponent(row.datasetId)}`),
                },
                ...(row.enabled
                  ? [{
                      id: 'capture',
                      label: t('reports.snapshots.list.actions.captureNow', 'Capture now'),
                      onSelect: () => update(row, { captureNow: true }, 'reports.snapshots.list.captureQueued', 'Capture queued; it runs within a minute.'),
                    }]
                  : []),
                {
                  id: 'toggle',
                  label: row.enabled ? t('reports.snapshots.list.actions.disable', 'Disable') : t('reports.snapshots.list.actions.enable', 'Enable'),
                  onSelect: () => update(
                    row,
                    { enabled: !row.enabled },
                    row.enabled ? 'reports.snapshots.list.disableSuccess' : 'reports.snapshots.list.enableSuccess',
                    row.enabled ? 'Snapshot disabled.' : 'Snapshot enabled.',
                  ),
                },
                {
                  id: 'delete',
                  label: t('reports.snapshots.list.actions.delete', 'Delete'),
                  destructive: true,
                  onSelect: () => remove(row),
                },
              ]}
            />
          )}
          pagination={{ page, pageSize, total, totalPages, onPageChange: setPage }}
          isLoading={isLoading}
          emptyState={emptyState}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
