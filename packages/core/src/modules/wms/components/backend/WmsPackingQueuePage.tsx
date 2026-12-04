'use client'

import * as React from 'react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Package } from 'lucide-react'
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
import { packingLabelStatusVariant, packingTaskStatusVariant } from './fulfillmentQueueStatus'
import { useScopedTaskPost } from './useScopedTaskPost'
import { useWmsInventoryMutationAccess } from './useWmsInventoryMutationAccess'

type PackingTaskRow = {
  id: string
  sales_order_id?: string | null
  sales_shipment_id?: string | null
  status?: string | null
  label_status?: string | null
  created_at?: string | null
  updated_at?: string | null
}

type PagedResponse<T> = {
  items: T[]
  total: number
  totalPages: number
  totalIsCapped?: boolean
}

type StatusFilter = 'active' | 'open' | 'in_progress' | 'done' | 'shipped' | 'all'

const STATUS_QUERY: Record<Exclude<StatusFilter, 'all'>, string> = {
  active: 'open,in_progress,done',
  open: 'open',
  in_progress: 'in_progress',
  done: 'done',
  shipped: 'shipped',
}

export default function WmsPackingQueuePage() {
  const t = useT()
  const access = useWmsInventoryMutationAccess()
  const { post, resolveUpdatedAt } = useScopedTaskPost('wms-packing-queue')
  const [page, setPage] = React.useState(1)
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>('active')
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'createdAt', desc: false }])

  const tasksQuery = useQuery({
    queryKey: ['wms-packing-queue', page, statusFilter, sorting],
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const sortCol = sorting[0]
      const params = new URLSearchParams({
        page: String(page),
        pageSize: '50',
        sortField: sortCol?.id ?? 'createdAt',
        sortDir: sortCol?.desc ? 'desc' : 'asc',
      })
      if (statusFilter !== 'all') params.set('status', STATUS_QUERY[statusFilter])
      const call = await apiCall<PagedResponse<PackingTaskRow>>(
        `/api/wms/packing-tasks?${params.toString()}`,
      )
      if (!call.ok) {
        await raiseCrudError(
          call.response,
          t('wms.backend.packing.errors.load', 'Failed to load packing tasks.'),
        )
      }
      return call.result ?? { items: [], total: 0, totalPages: 1 }
    },
  })

  const runAction = React.useCallback(
    async (row: PackingTaskRow, action: 'start' | 'complete' | 'ship' | 'request-label', success: string) => {
      if (!access.organizationId || !access.tenantId) return
      try {
        const result = await post(
          row.id,
          `/api/wms/packing-tasks/${encodeURIComponent(row.id)}/${action}`,
          {
            organizationId: access.organizationId,
            tenantId: access.tenantId,
          },
          resolveUpdatedAt(row.id, row.updated_at),
          t('wms.backend.packing.errors.action', 'Failed to update packing task.'),
        )
        if (result !== 'ok') return
        flash(success, 'success')
      } catch (error) {
        flashMutationError(error, t('wms.backend.packing.errors.action', 'Failed to update packing task.'), t)
      }
    },
    [access.organizationId, access.tenantId, post, resolveUpdatedAt, t],
  )

  const columns = React.useMemo<ColumnDef<PackingTaskRow>[]>(
    () => [
      {
        id: 'status',
        accessorKey: 'status',
        header: t('wms.backend.packing.columns.status', 'Packed state'),
        enableSorting: true,
        cell: ({ row }) => {
          const status = row.original.status ?? 'open'
          return (
            <StatusBadge variant={packingTaskStatusVariant(status)} dot>
              {t(`wms.backend.packing.status.${status}`, status)}
            </StatusBadge>
          )
        },
      },
      {
        id: 'sales_order_id',
        accessorKey: 'sales_order_id',
        header: t('wms.backend.packing.columns.order', 'Order'),
        cell: ({ row }) => row.original.sales_order_id?.slice(0, 8) ?? '—',
      },
      {
        id: 'sales_shipment_id',
        accessorKey: 'sales_shipment_id',
        header: t('wms.backend.packing.columns.shipment', 'Shipment'),
        cell: ({ row }) =>
          row.original.sales_shipment_id
            ? t('wms.backend.packing.shipment.linked', 'Linked')
            : t('wms.backend.packing.shipment.missing', 'Missing'),
      },
      {
        id: 'label_status',
        accessorKey: 'label_status',
        header: t('wms.backend.packing.columns.label', 'Label'),
        cell: ({ row }) => {
          const status = row.original.label_status ?? 'none'
          return (
            <StatusBadge variant={packingLabelStatusVariant(status)} dot>
              {t(`wms.backend.packing.labelStatus.${status}`, status)}
            </StatusBadge>
          )
        },
      },
    ],
    [t],
  )

  const rowActions = React.useCallback(
    (row: PackingTaskRow) => {
      const linked = Boolean(row.sales_shipment_id)
      const items = []
      if (access.canManagePacking && row.status === 'open') {
        items.push({
          id: 'start',
          label: t('wms.backend.packing.actions.start', 'Start'),
          onSelect: () => void runAction(row, 'start', t('wms.backend.packing.flash.started', 'Packing started')),
        })
      }
      if (access.canManagePacking && row.status === 'in_progress') {
        items.push({
          id: 'complete',
          label: t('wms.backend.packing.actions.complete', 'Complete'),
          onSelect: () =>
            void runAction(row, 'complete', t('wms.backend.packing.flash.completed', 'Packing completed')),
        })
      }
      if (access.canManagePacking && row.status === 'done' && linked) {
        items.push({
          id: 'ship',
          label: t('wms.backend.packing.actions.ship', 'Ship'),
          onSelect: () => void runAction(row, 'ship', t('wms.backend.packing.flash.shipped', 'Shipment shipped')),
        })
      }
      if (
        access.canPrintLabels &&
        linked &&
        (row.status === 'done' || row.status === 'shipped')
      ) {
        items.push({
          id: 'request-label',
          label: t('wms.backend.packing.actions.requestLabel', 'Request label'),
          onSelect: () =>
            void runAction(
              row,
              'request-label',
              t('wms.backend.packing.flash.labelRequested', 'Label requested'),
            ),
        })
      }
      if (items.length === 0) return null
      return <RowActions items={items} />
    },
    [access.canManagePacking, access.canPrintLabels, runAction, t],
  )

  return (
    <Page>
      <PageBody className="space-y-6">
        <PageHeader
          title={t('wms.backend.packing.title', 'Packing queue')}
          description={t(
            'wms.backend.packing.description',
            'One row per packing task. Ship stays unavailable until sales links a shipment.',
          )}
        />
        {tasksQuery.isLoading ? (
          <LoadingMessage label={t('wms.backend.packing.loading', 'Loading packing tasks…')} />
        ) : null}
        {tasksQuery.isError ? (
          <ErrorMessage label={t('wms.backend.packing.errors.load', 'Failed to load packing tasks.')} />
        ) : null}
        {tasksQuery.data ? (
          <section className="rounded-lg border bg-card p-5 text-card-foreground shadow-sm">
            <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex items-start gap-3">
                <div className="rounded-md border bg-muted/40 p-2 text-muted-foreground">
                  <Package className="size-5" />
                </div>
                <div className="space-y-1">
                  <h2 className="text-xl font-semibold">{t('wms.backend.packing.section.title', 'Tasks')}</h2>
                  <p className="text-sm text-muted-foreground">
                    {t(
                      'wms.backend.packing.section.description',
                      'Start, complete, ship, and request a label are separate actions. Complete does not move stock.',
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
                  <SelectItem value="active">{t('wms.backend.packing.filters.active', 'Open through packed')}</SelectItem>
                  <SelectItem value="open">{t('wms.backend.packing.status.open', 'Open')}</SelectItem>
                  <SelectItem value="in_progress">{t('wms.backend.packing.status.in_progress', 'In progress')}</SelectItem>
                  <SelectItem value="done">{t('wms.backend.packing.status.done', 'Packed')}</SelectItem>
                  <SelectItem value="shipped">{t('wms.backend.packing.status.shipped', 'Shipped')}</SelectItem>
                  <SelectItem value="all">{t('wms.backend.packing.filters.all', 'All statuses')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <DataTable
              embedded
              columns={columns}
              data={tasksQuery.data.items}
              isLoading={tasksQuery.isLoading || (tasksQuery.isPlaceholderData && tasksQuery.isFetching)}
              entityId={E.wms.packing_task}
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
              perspective={{ tableId: extensionPoints.hosts.packingTasksTable.tableId }}
              emptyState={
                <EmptyState
                  title={t('wms.backend.packing.empty.title', 'No packing tasks')}
                  description={t(
                    'wms.backend.packing.empty.description',
                    'A packing task appears when this wave finishes picking an order.',
                  )}
                />
              }
            />
          </section>
        ) : null}
      </PageBody>
    </Page>
  )
}
