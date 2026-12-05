'use client'

import * as React from 'react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { Layers } from 'lucide-react'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { EmptyState } from '@open-mercato/ui/backend/EmptyState'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { ComboboxInput } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Input } from '@open-mercato/ui/primitives/input'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { E } from '#generated/entities.ids.generated'
import { extensionPoints } from '@open-mercato/core/modules/wms/extension-points'
import { flashMutationError } from '../../lib/flashMutationError'
import { fulfillmentWaveStatusVariant } from './fulfillmentQueueStatus'
import { loadWarehouseOptions } from './wmsLookupLoaders'
import { useScopedTaskPost } from './useScopedTaskPost'
import { useWmsInventoryMutationAccess } from './useWmsInventoryMutationAccess'

type PickWaveRow = {
  id: string
  name?: string | null
  status?: string | null
  priority?: number | null
  warehouse_id?: string | null
  warehouse_name?: string | null
  warehouse_code?: string | null
  updated_at?: string | null
}

type PagedResponse<T> = {
  items: T[]
  total: number
  totalPages: number
  totalIsCapped?: boolean
}

const ORDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const QUERY_KEY = 'wms-pick-waves'

export function parsePickWaveOrderIds(raw: string): string[] | null {
  const ids = raw.split(/[\s,]+/).map((part) => part.trim()).filter((part) => part.length > 0)
  if (ids.length === 0 || ids.some((id) => !ORDER_ID.test(id))) return null
  return ids
}

function dialogKeyDown(
  event: React.KeyboardEvent<HTMLDivElement>,
  onCancel: () => void,
  onSubmit: () => void,
  submitting: boolean,
) {
  if (event.key === 'Escape') {
    event.preventDefault()
    onCancel()
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !submitting) {
    event.preventDefault()
    onSubmit()
  }
}

export default function WmsPickWavesPage() {
  const t = useT()
  const access = useWmsInventoryMutationAccess()
  const queryClient = useQueryClient()
  const { post, resolveUpdatedAt } = useScopedTaskPost(QUERY_KEY)
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    retryLastMutation: () => Promise<boolean>
  }>({ contextId: QUERY_KEY })
  const mutationContext = React.useMemo(
    () => ({ retryLastMutation }),
    [retryLastMutation],
  )
  const [page, setPage] = React.useState(1)
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'createdAt', desc: true }])
  const [creating, setCreating] = React.useState(false)
  const [releasing, setReleasing] = React.useState<PickWaveRow | null>(null)

  const wavesQuery = useQuery({
    queryKey: [QUERY_KEY, page, sorting],
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const sortCol = sorting[0]
      const params = new URLSearchParams({
        page: String(page),
        pageSize: '25',
        sortField: sortCol?.id ?? 'createdAt',
        sortDir: sortCol?.desc ? 'desc' : 'asc',
      })
      const call = await apiCall<PagedResponse<PickWaveRow>>(`/api/wms/pick-waves?${params.toString()}`)
      if (!call.ok) {
        await raiseCrudError(call.response, t('wms.backend.pickWaves.errors.load', 'Failed to load pick waves.'))
      }
      return call.result ?? { items: [], total: 0, totalPages: 1 }
    },
  })

  const columns = React.useMemo<ColumnDef<PickWaveRow>[]>(
    () => [
      {
        id: 'name',
        accessorKey: 'name',
        header: t('wms.backend.pickWaves.columns.name', 'Name'),
        enableSorting: true,
        cell: ({ row }) => row.original.name || '—',
      },
      {
        id: 'warehouse_name',
        accessorKey: 'warehouse_name',
        header: t('wms.backend.pickWaves.columns.warehouse', 'Warehouse'),
        enableSorting: false,
        cell: ({ row }) => row.original.warehouse_name || row.original.warehouse_code || '—',
      },
      {
        id: 'status',
        accessorKey: 'status',
        header: t('wms.backend.pickWaves.columns.status', 'Status'),
        enableSorting: true,
        cell: ({ row }) => {
          const status = row.original.status ?? 'draft'
          return (
            <StatusBadge variant={fulfillmentWaveStatusVariant(status)} dot>
              {t(`wms.backend.pickWaves.status.${status}`, status)}
            </StatusBadge>
          )
        },
      },
      {
        id: 'priority',
        accessorKey: 'priority',
        header: t('wms.backend.pickWaves.columns.priority', 'Priority'),
        enableSorting: true,
        cell: ({ row }) => row.original.priority ?? '—',
      },
    ],
    [t],
  )

  const rowActions = React.useCallback(
    (row: PickWaveRow) => {
      if (!access.canManagePickWaves || row.status !== 'draft') return null
      return (
        <RowActions
          items={[{
            id: 'release',
            label: t('wms.backend.pickWaves.actions.release', 'Release'),
            onSelect: () => setReleasing(row),
          }]}
        />
      )
    },
    [access.canManagePickWaves, t],
  )

  return (
    <Page>
      <PageBody className="space-y-6">
        <PageHeader
          title={t('wms.backend.pickWaves.title', 'Pick waves')}
          description={t(
            'wms.backend.pickWaves.description',
            'Draft waves stay editable until release allocates reserved orders.',
          )}
        />
        {wavesQuery.isLoading ? (
          <LoadingMessage label={t('wms.backend.pickWaves.loading', 'Loading pick waves…')} />
        ) : null}
        {wavesQuery.isError ? (
          <ErrorMessage label={t('wms.backend.pickWaves.errors.load', 'Failed to load pick waves.')} />
        ) : null}
        {wavesQuery.data ? (
          <section className="rounded-lg border bg-card p-5 text-card-foreground shadow-sm">
            <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex items-start gap-3">
                <div className="rounded-md border bg-muted/40 p-2 text-muted-foreground">
                  <Layers className="size-5" />
                </div>
                <div className="space-y-1">
                  <h2 className="text-xl font-semibold">{t('wms.backend.pickWaves.section.title', 'Waves')}</h2>
                  <p className="text-sm text-muted-foreground">
                    {t(
                      'wms.backend.pickWaves.section.description',
                      'Create a draft, then release it with the orders to allocate. Status is not edited here.',
                    )}
                  </p>
                </div>
              </div>
              {access.canManagePickWaves ? (
                <Button type="button" onClick={() => setCreating(true)}>
                  {t('wms.backend.pickWaves.actions.create', 'Create draft')}
                </Button>
              ) : null}
            </div>
            <DataTable
              embedded
              columns={columns}
              data={wavesQuery.data.items}
              isLoading={wavesQuery.isLoading || (wavesQuery.isPlaceholderData && wavesQuery.isFetching)}
              entityId={E.wms.pick_wave}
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
                pageSize: 25,
                total: wavesQuery.data.total,
                totalPages: wavesQuery.data.totalPages,
                totalIsCapped: wavesQuery.data.totalIsCapped === true,
                onPageChange: setPage,
              }}
              perspective={{ tableId: extensionPoints.hosts.pickWavesTable.tableId }}
              emptyState={
                <EmptyState
                  title={t('wms.backend.pickWaves.empty.title', 'No pick waves')}
                  description={t(
                    'wms.backend.pickWaves.empty.description',
                    'Create a draft wave, then release it when orders are reserved.',
                  )}
                />
              }
            />
          </section>
        ) : null}
      </PageBody>
      <CreatePickWaveDialog
        open={creating}
        onOpenChange={setCreating}
        organizationId={access.organizationId}
        tenantId={access.tenantId}
        onCreate={async (body) => {
          try {
            await runMutation({
              operation: async () => {
                const call = await apiCall('/api/wms/pick-waves', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(body),
                })
                if (!call.ok) {
                  await raiseCrudError(call.response, t('wms.backend.pickWaves.errors.action', 'Failed to update pick wave.'))
                }
                return call.result ?? {}
              },
              context: mutationContext,
              mutationPayload: body,
            })
            flash(t('wms.backend.pickWaves.flash.created', 'Draft wave created'), 'success')
            await queryClient.invalidateQueries({ queryKey: [QUERY_KEY] })
            return true
          } catch (error) {
            flashMutationError(error, t('wms.backend.pickWaves.errors.action', 'Failed to update pick wave.'), t)
            return false
          }
        }}
      />
      <ReleasePickWaveDialog
        wave={releasing}
        onOpenChange={(next) => {
          if (!next) setReleasing(null)
        }}
        onRelease={async (orderIds) => {
          if (!releasing || !access.organizationId || !access.tenantId) return false
          try {
            const result = await post(
              releasing.id,
              `/api/wms/pick-waves/${encodeURIComponent(releasing.id)}/release`,
              {
                organizationId: access.organizationId,
                tenantId: access.tenantId,
                orderIds,
              },
              resolveUpdatedAt(releasing.id, releasing.updated_at),
              t('wms.backend.pickWaves.errors.action', 'Failed to update pick wave.'),
            )
            if (result !== 'ok') return false
            flash(t('wms.backend.pickWaves.flash.released', 'Pick wave released'), 'success')
            return true
          } catch (error) {
            flashMutationError(error, t('wms.backend.pickWaves.errors.action', 'Failed to update pick wave.'), t)
            return false
          }
        }}
      />
    </Page>
  )
}

function CreatePickWaveDialog({
  open,
  onOpenChange,
  organizationId,
  tenantId,
  onCreate,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  organizationId: string | null
  tenantId: string | null
  onCreate: (body: Record<string, unknown>) => Promise<boolean>
}) {
  const t = useT()
  const labels = React.useRef<Record<string, string>>({})
  const [name, setName] = React.useState('')
  const [warehouseId, setWarehouseId] = React.useState('')
  const [priority, setPriority] = React.useState('')
  const [error, setError] = React.useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = React.useState(false)

  React.useEffect(() => {
    if (!open) return
    setName('')
    setWarehouseId('')
    setPriority('')
    setError(undefined)
  }, [open])

  const close = React.useCallback(() => onOpenChange(false), [onOpenChange])
  const submit = React.useCallback(async () => {
    const trimmed = name.trim()
    if (!trimmed || !warehouseId || !organizationId || !tenantId) {
      setError(t('wms.backend.pickWaves.create.errors.required', 'Name and warehouse are required.'))
      return
    }
    const priorityNumber = priority.trim().length > 0 ? Number(priority) : undefined
    if (priorityNumber !== undefined && !Number.isInteger(priorityNumber)) {
      setError(t('wms.backend.pickWaves.create.errors.priority', 'Priority must be a whole number.'))
      return
    }
    setSubmitting(true)
    try {
      const saved = await onCreate({
        name: trimmed,
        warehouseId,
        organizationId,
        tenantId,
        ...(priorityNumber !== undefined ? { priority: priorityNumber } : {}),
      })
      if (saved) close()
    } finally {
      setSubmitting(false)
    }
  }, [close, name, onCreate, organizationId, priority, t, tenantId, warehouseId])

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent
        className="max-w-lg gap-0 overflow-hidden p-0"
        onKeyDown={(event) => dialogKeyDown(event, close, () => void submit(), submitting)}
      >
        <div className="border-b px-6 py-4 pr-12">
          <DialogHeader className="space-y-1 text-left">
            <DialogTitle>{t('wms.backend.pickWaves.create.dialog.title', 'Create draft wave')}</DialogTitle>
            <DialogDescription>
              {t(
                'wms.backend.pickWaves.create.dialog.description',
                'A draft does not allocate stock. Release is a separate action.',
              )}
            </DialogDescription>
          </DialogHeader>
        </div>
        <div className="space-y-4 px-6 py-4">
          <FormField label={t('wms.backend.pickWaves.create.dialog.name', 'Name')} required error={error}>
            <Input value={name} onChange={(event) => setName(event.target.value)} />
          </FormField>
          <FormField label={t('wms.backend.pickWaves.create.dialog.warehouse', 'Warehouse')} required>
            <ComboboxInput
              value={warehouseId}
              onChange={setWarehouseId}
              loadSuggestions={async (query) => {
                const options = await loadWarehouseOptions(query)
                for (const option of options) labels.current[option.value] = option.label
                return options
              }}
              resolveLabel={async (value) => labels.current[value] ?? value}
              allowCustomValues={false}
              disabled={submitting}
            />
          </FormField>
          <FormField label={t('wms.backend.pickWaves.create.dialog.priority', 'Priority')}>
            <Input
              inputMode="numeric"
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
            />
          </FormField>
        </div>
        <DialogFooter bordered={false} className="border-t px-6 py-4 sm:justify-between">
          <p className="hidden text-xs text-muted-foreground sm:inline-flex sm:items-center sm:gap-1.5">
            <KbdShortcut keys={['⌘', 'Enter']} />
            <span>/</span>
            <KbdShortcut keys={['Ctrl', 'Enter']} />
          </p>
          <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row">
            <Button type="button" variant="outline" onClick={close} disabled={submitting}>
              {t('wms.backend.pickWaves.create.dialog.cancel', 'Cancel')}
            </Button>
            <Button type="button" onClick={() => void submit()} disabled={submitting}>
              {t('wms.backend.pickWaves.create.dialog.submit', 'Create draft')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ReleasePickWaveDialog({
  wave,
  onOpenChange,
  onRelease,
}: {
  wave: PickWaveRow | null
  onOpenChange: (open: boolean) => void
  onRelease: (orderIds: string[]) => Promise<boolean>
}) {
  const t = useT()
  const [orders, setOrders] = React.useState('')
  const [error, setError] = React.useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = React.useState(false)

  React.useEffect(() => {
    if (!wave) return
    setOrders('')
    setError(undefined)
  }, [wave])

  const close = React.useCallback(() => onOpenChange(false), [onOpenChange])
  const submit = React.useCallback(async () => {
    const orderIds = parsePickWaveOrderIds(orders)
    if (!orderIds) {
      setError(t('wms.backend.pickWaves.release.errors.orders', 'Enter one or more order ids.'))
      return
    }
    setSubmitting(true)
    try {
      const saved = await onRelease(orderIds)
      if (saved) close()
    } finally {
      setSubmitting(false)
    }
  }, [close, onRelease, orders, t])

  return (
    <Dialog open={wave !== null} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent
        className="max-w-lg gap-0 overflow-hidden p-0"
        onKeyDown={(event) => dialogKeyDown(event, close, () => void submit(), submitting)}
      >
        <div className="border-b px-6 py-4 pr-12">
          <DialogHeader className="space-y-1 text-left">
            <DialogTitle>{t('wms.backend.pickWaves.release.dialog.title', 'Release pick wave')}</DialogTitle>
            <DialogDescription>
              {t(
                'wms.backend.pickWaves.release.dialog.description',
                'Allocates reserved buckets for these orders and creates one pick task each. This is not a status edit.',
              )}
            </DialogDescription>
          </DialogHeader>
        </div>
        <div className="space-y-4 px-6 py-4">
          <FormField
            label={t('wms.backend.pickWaves.release.dialog.orders', 'Order ids')}
            required
            error={error}
          >
            <Textarea
              value={orders}
              onChange={(event) => setOrders(event.target.value)}
              placeholder={t(
                'wms.backend.pickWaves.release.dialog.ordersPlaceholder',
                'One order id per line',
              )}
            />
          </FormField>
        </div>
        <DialogFooter bordered={false} className="border-t px-6 py-4 sm:justify-between">
          <p className="hidden text-xs text-muted-foreground sm:inline-flex sm:items-center sm:gap-1.5">
            <KbdShortcut keys={['⌘', 'Enter']} />
            <span>/</span>
            <KbdShortcut keys={['Ctrl', 'Enter']} />
          </p>
          <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row">
            <Button type="button" variant="outline" onClick={close} disabled={submitting}>
              {t('wms.backend.pickWaves.release.dialog.cancel', 'Cancel')}
            </Button>
            <Button type="button" onClick={() => void submit()} disabled={submitting}>
              {t('wms.backend.pickWaves.release.dialog.submit', 'Release')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
