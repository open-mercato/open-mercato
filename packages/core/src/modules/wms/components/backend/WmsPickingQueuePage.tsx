'use client'

import * as React from 'react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { ClipboardList } from 'lucide-react'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { EmptyState } from '@open-mercato/ui/backend/EmptyState'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { E } from '#generated/entities.ids.generated'
import { extensionPoints } from '@open-mercato/core/modules/wms/extension-points'
import { flashMutationError } from '../../lib/flashMutationError'
import { formatAgingLabel } from './inboundStatusUi'
import { pickTaskStatusVariant } from './fulfillmentQueueStatus'
import { resolveLocationLabel } from './inventoryMutationLoaders'
import { ShortPickDialog } from './ShortPickDialog'
import { useScopedTaskPost } from './useScopedTaskPost'
import { useWmsInventoryMutationAccess } from './useWmsInventoryMutationAccess'

type PickTaskRow = {
  id: string
  sales_order_id?: string | null
  source_location_id?: string | null
  quantity_requested?: string | number | null
  status?: string | null
  assigned_to?: string | null
  created_at?: string | null
  updated_at?: string | null
}

type PagedResponse<T> = {
  items: T[]
  total: number
  totalPages: number
  totalIsCapped?: boolean
}

type StatusFilter = 'active' | 'open' | 'in_progress' | 'short' | 'done' | 'cancelled' | 'all'

const STATUS_QUERY: Record<Exclude<StatusFilter, 'all'>, string> = {
  active: 'open,in_progress,short',
  open: 'open',
  in_progress: 'in_progress',
  short: 'short',
  done: 'done',
  cancelled: 'cancelled',
}

function canActOnPick(
  row: PickTaskRow,
  access: ReturnType<typeof useWmsInventoryMutationAccess>,
): boolean {
  if (access.canManagePickWaves) return true
  if (!access.canExecutePicks) return false
  return Boolean(access.userId && row.assigned_to === access.userId)
}

export default function WmsPickingQueuePage() {
  const t = useT()
  const access = useWmsInventoryMutationAccess()
  const { post, resolveUpdatedAt } = useScopedTaskPost('wms-picking-queue')
  const [page, setPage] = React.useState(1)
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>('active')
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'createdAt', desc: false }])
  const [labelCache, setLabelCache] = React.useState<Record<string, string>>({})
  const [nowMs, setNowMs] = React.useState(() => Date.now())
  const [shortTask, setShortTask] = React.useState<PickTaskRow | null>(null)

  React.useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  const tasksQuery = useQuery({
    queryKey: ['wms-picking-queue', page, statusFilter, sorting],
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const sortCol = sorting[0]
      const params = new URLSearchParams({
        page: String(page),
        pageSize: '50',
        sortField: sortCol?.id === 'aging' ? 'createdAt' : (sortCol?.id ?? 'createdAt'),
        sortDir: sortCol?.id === 'aging'
          ? (sortCol.desc ? 'asc' : 'desc')
          : (sortCol?.desc ? 'desc' : 'asc'),
      })
      if (statusFilter !== 'all') params.set('status', STATUS_QUERY[statusFilter])
      const call = await apiCall<PagedResponse<PickTaskRow>>(`/api/wms/pick-tasks?${params.toString()}`)
      if (!call.ok) {
        await raiseCrudError(call.response, t('wms.backend.picking.errors.load', 'Failed to load pick tasks.'))
      }
      return call.result ?? { items: [], total: 0, totalPages: 1 }
    },
  })

  React.useEffect(() => {
    const missing = [...new Set((tasksQuery.data?.items ?? []).map((row) => row.source_location_id).filter(Boolean))]
      .filter((id): id is string => typeof id === 'string' && !labelCache[id])
    if (missing.length === 0) return
    let cancelled = false
    void Promise.all(
      missing.map(async (id) => [id, await resolveLocationLabel(id)] as const),
    ).then((entries) => {
      if (cancelled) return
      setLabelCache((prev) => {
        const next = { ...prev }
        for (const [id, label] of entries) {
          if (label) next[id] = label
        }
        return next
      })
    })
    return () => {
      cancelled = true
    }
  }, [labelCache, tasksQuery.data?.items])

  const runAction = React.useCallback(
    async (
      row: PickTaskRow,
      action: 'start' | 'confirm' | 'short',
      body: Record<string, unknown>,
      success: string,
    ): Promise<boolean> => {
      if (!access.organizationId || !access.tenantId) return false
      try {
        const result = await post(
          row.id,
          `/api/wms/pick-tasks/${encodeURIComponent(row.id)}/${action}`,
          {
            organizationId: access.organizationId,
            tenantId: access.tenantId,
            ...body,
          },
          resolveUpdatedAt(row.id, row.updated_at),
          t('wms.backend.picking.errors.action', 'Failed to update pick task.'),
        )
        if (result !== 'ok') return false
        flash(success, 'success')
        return true
      } catch (error) {
        flashMutationError(error, t('wms.backend.picking.errors.action', 'Failed to update pick task.'), t)
        return false
      }
    },
    [access.organizationId, access.tenantId, post, resolveUpdatedAt, t],
  )

  const columns = React.useMemo<ColumnDef<PickTaskRow>[]>(
    () => [
      {
        id: 'status',
        accessorKey: 'status',
        header: t('wms.backend.picking.columns.status', 'Status'),
        enableSorting: true,
        cell: ({ row }) => {
          const status = row.original.status ?? 'open'
          return (
            <StatusBadge variant={pickTaskStatusVariant(status)} dot>
              {t(`wms.backend.picking.status.${status}`, status)}
            </StatusBadge>
          )
        },
      },
      {
        id: 'sales_order_id',
        accessorKey: 'sales_order_id',
        header: t('wms.backend.picking.columns.order', 'Order'),
        cell: ({ row }) => row.original.sales_order_id?.slice(0, 8) ?? '—',
      },
      {
        id: 'source_location_id',
        accessorKey: 'source_location_id',
        header: t('wms.backend.picking.columns.source', 'Source'),
        cell: ({ row }) => {
          const id = row.original.source_location_id
          if (!id) return '—'
          return labelCache[id] ?? id.slice(0, 8)
        },
      },
      {
        id: 'assigned_to',
        accessorKey: 'assigned_to',
        header: t('wms.backend.picking.columns.assignee', 'Assignee'),
        cell: ({ row }) => {
          const id = row.original.assigned_to
          if (!id) return t('wms.backend.picking.assignee.unassigned', 'Unassigned')
          if (id === access.userId) return t('wms.backend.picking.assignee.me', 'Me')
          return id.slice(0, 8)
        },
      },
      {
        id: 'aging',
        accessorKey: 'created_at',
        header: t('wms.backend.picking.columns.aging', 'Age'),
        enableSorting: true,
        cell: ({ row }) => formatAgingLabel(row.original.created_at, nowMs) ?? '—',
      },
    ],
    [access.userId, labelCache, nowMs, t],
  )

  const rowActions = React.useCallback(
    (row: PickTaskRow) => {
      if (!canActOnPick(row, access)) return null
      const items = []
      if (row.status === 'open') {
        items.push({
          id: 'start',
          label: t('wms.backend.picking.actions.start', 'Start'),
          onSelect: () => void runAction(row, 'start', {}, t('wms.backend.picking.flash.started', 'Pick started')),
        })
      }
      if (row.status === 'in_progress') {
        items.push({
          id: 'confirm',
          label: t('wms.backend.picking.actions.confirm', 'Confirm'),
          onSelect: () => void runAction(row, 'confirm', {}, t('wms.backend.picking.flash.confirmed', 'Pick confirmed')),
        })
        items.push({
          id: 'short',
          label: t('wms.backend.picking.actions.short', 'Short'),
          onSelect: () => setShortTask(row),
        })
      }
      if (items.length === 0) return null
      return <RowActions items={items} />
    },
    [access, runAction, t],
  )

  return (
    <Page>
      <PageBody className="space-y-6">
        <PageHeader
          title={t('wms.backend.picking.title', 'Picking queue')}
          description={t(
            'wms.backend.picking.description',
            'Open, in-progress, and short pick tasks. Short tasks stay visible with a warning state.',
          )}
        />
        {tasksQuery.isLoading ? (
          <LoadingMessage label={t('wms.backend.picking.loading', 'Loading pick tasks…')} />
        ) : null}
        {tasksQuery.isError ? (
          <ErrorMessage label={t('wms.backend.picking.errors.load', 'Failed to load pick tasks.')} />
        ) : null}
        {tasksQuery.data ? (
          <section className="rounded-lg border bg-card p-5 text-card-foreground shadow-sm">
            <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex items-start gap-3">
                <div className="rounded-md border bg-muted/40 p-2 text-muted-foreground">
                  <ClipboardList className="size-5" />
                </div>
                <div className="space-y-1">
                  <h2 className="text-xl font-semibold">{t('wms.backend.picking.section.title', 'Tasks')}</h2>
                  <p className="text-sm text-muted-foreground">
                    {t(
                      'wms.backend.picking.section.description',
                      'Confirm a full pick or record a short. Stock moves onto the pack location and is not decremented here.',
                    )}
                  </p>
                </div>
              </div>
              <Select
                value={statusFilter}
                onValueChange={(value) => {
                  setPage(1)
                  setStatusFilter(value as StatusFilter)
                }}
              >
                <SelectTrigger className="w-[200px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="active">{t('wms.backend.picking.filters.active', 'Open, active, and short')}</SelectItem>
                  <SelectItem value="open">{t('wms.backend.picking.status.open', 'Open')}</SelectItem>
                  <SelectItem value="in_progress">{t('wms.backend.picking.status.in_progress', 'In progress')}</SelectItem>
                  <SelectItem value="short">{t('wms.backend.picking.status.short', 'Short')}</SelectItem>
                  <SelectItem value="done">{t('wms.backend.picking.status.done', 'Done')}</SelectItem>
                  <SelectItem value="cancelled">{t('wms.backend.picking.status.cancelled', 'Cancelled')}</SelectItem>
                  <SelectItem value="all">{t('wms.backend.picking.filters.all', 'All statuses')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <DataTable
              embedded
              columns={columns}
              data={tasksQuery.data.items}
              isLoading={tasksQuery.isLoading || (tasksQuery.isPlaceholderData && tasksQuery.isFetching)}
              entityId={E.wms.pick_task}
              sortable
              manualSorting
              sorting={sorting}
              onSortingChange={(next) => {
                setSorting(next)
                setPage(1)
              }}
              rowActions={rowActions}
              pagination={{
                page,
                pageSize: 50,
                total: tasksQuery.data.total,
                totalPages: tasksQuery.data.totalPages,
                totalIsCapped: tasksQuery.data.totalIsCapped === true,
                onPageChange: setPage,
              }}
              perspective={{ tableId: extensionPoints.hosts.pickTasksTable.tableId }}
              emptyState={
                <EmptyState
                  title={t('wms.backend.picking.empty.title', 'No pick tasks')}
                  description={t(
                    'wms.backend.picking.empty.description',
                    'Tasks appear when a pick wave is released.',
                  )}
                />
              }
            />
          </section>
        ) : null}
      </PageBody>
      <ShortPickDialog
        open={shortTask !== null}
        onOpenChange={(next) => {
          if (!next) setShortTask(null)
        }}
        task={
          shortTask
            ? { id: shortTask.id, quantityRequested: shortTask.quantity_requested }
            : null
        }
        onSubmit={async (quantityPicked, reason) => {
          if (!shortTask) return false
          const body: Record<string, unknown> = { quantityPicked }
          if (reason.length > 0) body.reason = reason
          return runAction(
            shortTask,
            'short',
            body,
            t('wms.backend.picking.flash.shorted', 'Pick shorted'),
          )
        }}
      />
    </Page>
  )
}
