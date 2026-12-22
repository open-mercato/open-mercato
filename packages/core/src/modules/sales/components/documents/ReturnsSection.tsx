"use client"

import * as React from 'react'
import { formatDisplayDate, toUtcDateInputValue } from '@open-mercato/ui/primitives/date-format'
import { Undo2, Plus } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { ErrorMessage, LoadingMessage, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { collectPaginatedPages } from '@open-mercato/shared/lib/crud/pagination'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import {
  emitSalesDocumentTotalsRefresh,
  subscribeSalesDocumentTotalsRefresh,
} from '@open-mercato/core/modules/sales/lib/frontend/documentTotalsEvents'
import { sumShippedQuantityByLine } from '@open-mercato/core/modules/sales/lib/returnQuantity'
import { formatMoney, normalizeNumber } from './lineItemUtils'
import { ReturnDialog, type ReturnOrderLine } from './ReturnDialog'
import { ReturnEditDialog, type ReturnEditRecord } from './ReturnEditDialog'
import { handleSectionMutationError, readRowUpdatedAt, rowOptimisticVersion } from './optimisticLock'

type ReturnRow = {
  id: string
  returnNumber: string
  status: string | null
  reason: string | null
  notes: string | null
  returnedAt: string | null
  updatedAt: string | null
  totalNetAmount: number | null
  totalGrossAmount: number | null
}

type SalesReturnsSectionProps = {
  orderId: string
  currencyCode?: string | null
  documentUpdatedAt?: string | null
  recurrenceLocked?: boolean
  onDocumentChanged?: () => Promise<void>
}

// One date formatter for this page rather than three with incompatible semantics.
export { formatDisplayDate }

const RETURNS_SECTION_PAGE_SIZE = 100
const RETURNS_SECTION_MAX_PAGES = 50

type PaginatedRecordsResponse = {
  items?: Array<Record<string, unknown>>
  pageSize?: number
  totalPages?: number
  totalIsCapped?: boolean
}

export async function collectCompleteSalesPages(
  fetchPage: (url: string) => Promise<{ ok: boolean; result?: PaginatedRecordsResponse | null }>,
  basePath: string,
  orderId: string,
  errorMessage: string,
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<Array<Record<string, unknown>>> {
  const pageSize = options.pageSize ?? RETURNS_SECTION_PAGE_SIZE
  const maxPages = options.maxPages ?? RETURNS_SECTION_MAX_PAGES
  const collected = await collectPaginatedPages<Record<string, unknown>>(
    async (page) => {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
        orderId,
      })
      const response = await fetchPage(`${basePath}?${params.toString()}`)
      if (!response.ok) {
        throw new Error(errorMessage)
      }
      return {
        items: Array.isArray(response.result?.items) ? response.result.items : [],
        pageSize: typeof response.result?.pageSize === 'number' ? response.result.pageSize : null,
        totalPages: typeof response.result?.totalPages === 'number' ? response.result.totalPages : null,
        totalIsCapped: response.result?.totalIsCapped === true,
      }
    },
    { pageSize, maxPages },
  )
  if (!collected.complete) {
    throw new Error(errorMessage)
  }
  return collected.items
}

export function SalesReturnsSection({ orderId, currencyCode, documentUpdatedAt, recurrenceLocked = false, onDocumentChanged }: SalesReturnsSectionProps) {
  const t = useT()
  const locale = useLocale()
  const { organizationId, tenantId } = useOrganizationScopeDetail()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [returns, setReturns] = React.useState<ReturnRow[]>([])
  const [lines, setLines] = React.useState<ReturnOrderLine[]>([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [editRecord, setEditRecord] = React.useState<ReturnEditRecord | null>(null)

  const loadLines = React.useCallback(async () => {
    const loadErrorMessage = t('sales.returns.errors.load', 'Failed to load returns.')
    const fetchPage = (url: string) =>
      apiCall<PaginatedRecordsResponse>(url, undefined, { fallback: { items: [] } })
    const [items, shipmentItems] = await Promise.all([
      collectCompleteSalesPages(fetchPage, '/api/sales/order-lines', orderId, loadErrorMessage),
      collectCompleteSalesPages(fetchPage, '/api/sales/shipments', orderId, loadErrorMessage),
    ])
    const shippedByLine = sumShippedQuantityByLine(shipmentItems)
    const mapped: ReturnOrderLine[] = items
      .map((item): ReturnOrderLine | null => {
        const map = item as Record<string, unknown>
        const id = typeof map.id === 'string' ? map.id : null
        if (!id) return null
        const snapshot = map['catalog_snapshot']
        const snapshotName =
          snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
            ? (snapshot as Record<string, unknown>)['name']
            : null
        const name =
          typeof map.name === 'string'
            ? map.name
            : typeof snapshotName === 'string'
              ? snapshotName
              : null
        const lineNumber =
          typeof map['line_number'] === 'number'
            ? (map['line_number'] as number)
            : typeof map.lineNumber === 'number'
              ? (map.lineNumber as number)
              : null
        const quantity =
          typeof map.quantity === 'number'
            ? (map.quantity as number)
            : typeof map.quantity === 'string'
              ? Number(map.quantity)
              : 0
        const returnedQuantity =
          typeof map['returned_quantity'] === 'number'
            ? (map['returned_quantity'] as number)
            : typeof map.returnedQuantity === 'number'
              ? (map.returnedQuantity as number)
              : typeof map['returned_quantity'] === 'string'
                ? Number(map['returned_quantity'])
                : typeof map.returnedQuantity === 'string'
                  ? Number(map.returnedQuantity)
                  : 0
        return {
          id,
          title: name ?? id,
          lineNumber,
          quantity: Number.isFinite(quantity) ? quantity : 0,
          returnedQuantity: Number.isFinite(returnedQuantity) ? returnedQuantity : 0,
          shippedQuantity: shippedByLine.get(id) ?? 0,
        }
      })
      .filter((entry): entry is ReturnOrderLine => Boolean(entry?.id))
    setLines(mapped)
  }, [orderId])

  const loadReturns = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const loadErrorMessage = t('sales.returns.errors.load', 'Failed to load returns.')
      const fetchPage = (url: string) =>
        apiCall<PaginatedRecordsResponse>(url, undefined, { fallback: { items: [] } })
      const items = await collectCompleteSalesPages(fetchPage, '/api/sales/returns', orderId, loadErrorMessage)
      const mapped: ReturnRow[] = items
        .map((item) => {
          const map = item as Record<string, unknown>
          const id = typeof map.id === 'string' ? map.id : null
          if (!id) return null
          const returnNumber =
            typeof map['return_number'] === 'string'
              ? (map['return_number'] as string)
              : typeof map.returnNumber === 'string'
                ? (map.returnNumber as string)
                : id
          const returnedAt =
            typeof map['returned_at'] === 'string'
              ? (map['returned_at'] as string)
              : typeof map.returnedAt === 'string'
                ? (map.returnedAt as string)
                : null
          const totalNetAmount =
            typeof map['total_net_amount'] === 'number'
              ? (map['total_net_amount'] as number)
              : typeof map.totalNetAmount === 'number'
                ? (map.totalNetAmount as number)
                : null
          const totalGrossAmount =
            typeof map['total_gross_amount'] === 'number'
              ? (map['total_gross_amount'] as number)
              : typeof map.totalGrossAmount === 'number'
                ? (map.totalGrossAmount as number)
                : null
          const reason =
            typeof map.reason === 'string' ? (map.reason as string) : null
          const notes =
            typeof map.notes === 'string' ? (map.notes as string) : null
          return {
            id,
            returnNumber,
            status: typeof map.status === 'string' ? (map.status as string) : null,
            reason,
            notes,
            returnedAt,
            updatedAt: readRowUpdatedAt(map),
            totalNetAmount,
            totalGrossAmount,
          }
        })
        .filter((entry): entry is ReturnRow => Boolean(entry?.id))
      setReturns(mapped)
      await loadLines()
    } catch {
      setError(t('sales.returns.errors.load', 'Failed to load returns.'))
    } finally {
      setLoading(false)
    }
  }, [loadLines, orderId, t])

  React.useEffect(() => {
    loadReturns()
  }, [loadReturns])

  React.useEffect(() => {
    return subscribeSalesDocumentTotalsRefresh((detail) => {
      if (detail.documentId !== orderId) return
      loadReturns()
    })
  }, [loadReturns, orderId])

  const emptyState = React.useMemo(
    () => ({
      title: t('sales.returns.empty.title', 'No returns yet.'),
      description: t('sales.returns.empty.description', 'Create a return to generate credit adjustments for returned items.'),
    }),
    [t],
  )

  const rows = React.useMemo(() => {
    return returns.map((ret) => {
      const total = normalizeNumber(ret.totalGrossAmount ?? ret.totalNetAmount ?? 0, 0)
      return {
        ...ret,
        total,
      }
    })
  }, [returns])

  const handleEdit = React.useCallback((row: ReturnRow) => {
    setEditRecord({
      id: row.id,
      reason: row.reason,
      notes: row.notes,
      returnedAt: row.returnedAt,
      updatedAt: row.updatedAt,
    })
  }, [])

  const handleDelete = React.useCallback(
    async (row: ReturnRow) => {
      const confirmed = await confirm({
        title: t('sales.returns.confirmDelete', 'Delete this return?'),
        description: t(
          'sales.returns.confirmDelete.description',
          'This reverses the returned quantities and the related credit adjustments.',
        ),
        variant: 'destructive',
      })
      if (!confirmed) return
      try {
        const result = await withScopedApiRequestHeaders(
          buildOptimisticLockHeader(rowOptimisticVersion(row)),
          () =>
            deleteCrud('sales/returns', {
              body: {
                id: row.id,
                orderId,
                ...(organizationId ? { organizationId } : {}),
                ...(tenantId ? { tenantId } : {}),
              },
              errorMessage: t('sales.returns.errors.delete', 'Failed to delete return.'),
            }),
        )
        if (result.ok) {
          if (onDocumentChanged) await onDocumentChanged()
          await loadReturns()
          emitSalesDocumentTotalsRefresh({ documentId: orderId, kind: 'order' })
        }
      } catch (err) {
        if (handleSectionMutationError(err, t, () => {
          void loadReturns()
          void onDocumentChanged?.()
        })) return
        flash(t('sales.returns.errors.delete', 'Failed to delete return.'), 'error')
      }
    },
    [confirm, loadReturns, onDocumentChanged, orderId, organizationId, tenantId, t],
  )

  const recurrenceLockedMessage = t(
    'sales.recurring.errors.returnLocked',
    'Returns cannot change an invoiced recurring order. Issue a credit memo to refund the customer.',
  )

  if (loading) return <LoadingMessage label={t('sales.returns.loading', 'Loading returns…')} />
  if (error) {
    return (
      <ErrorMessage
        label={error}
        action={(
          <Button type="button" variant="outline" size="sm" onClick={() => void loadReturns()}>
            {t('common.retry', 'Retry')}
          </Button>
        )}
      />
    )
  }

  if (!rows.length) {
    return (
      <div className="space-y-4">
        {recurrenceLocked ? (
          <Alert status="warning" style="lighter" data-testid="sales-returns-recurrence-locked">
            <AlertDescription>{recurrenceLockedMessage}</AlertDescription>
          </Alert>
        ) : null}
        <TabEmptyState
          title={emptyState.title}
          description={recurrenceLocked ? undefined : emptyState.description}
          action={
            recurrenceLocked
              ? undefined
              : {
                  label: t('sales.returns.create', 'Create return'),
                  icon: <Plus className="mr-2 h-4 w-4" aria-hidden />,
                  onClick: () => setDialogOpen(true),
                }
          }
        />
        <ReturnDialog
          open={dialogOpen}
          orderId={orderId}
          lines={lines}
          documentUpdatedAt={documentUpdatedAt}
          recurrenceLocked={recurrenceLocked}
          onClose={() => setDialogOpen(false)}
          onSaved={async () => {
            if (onDocumentChanged) await onDocumentChanged()
            await loadReturns()
            emitSalesDocumentTotalsRefresh({ documentId: orderId, kind: 'order' })
          }}
        />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {recurrenceLocked ? (
        <Alert status="warning" style="lighter" data-testid="sales-returns-recurrence-locked">
          <AlertDescription>{recurrenceLockedMessage}</AlertDescription>
        </Alert>
      ) : (
        <div className="flex items-center justify-end">
          <Button type="button" onClick={() => setDialogOpen(true)}>
            <Plus className="mr-2 h-4 w-4" aria-hidden />
            {t('sales.returns.create', 'Create return')}
          </Button>
        </div>
      )}

      <div className="overflow-hidden rounded-md border">
        <div className="grid grid-cols-[1fr_auto_auto_auto] gap-3 border-b bg-muted/30 px-4 py-2 text-xs font-medium text-muted-foreground">
          <div>{t('sales.returns.returnNumber', 'Return')}</div>
          <div className="text-right">{t('sales.returns.returnedAt', 'Returned at')}</div>
          <div className="text-right">{t('sales.returns.total', 'Total')}</div>
          <div className="sr-only">{t('sales.returns.actions', 'Actions')}</div>
        </div>
        <div className="divide-y">
          {rows.map((ret) => (
            <div key={ret.id} className="grid grid-cols-[1fr_auto_auto_auto] items-center gap-3 px-4 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Undo2 className="h-4 w-4 text-muted-foreground" aria-hidden />
                  <div className="truncate text-sm font-medium">{ret.returnNumber}</div>
                  {ret.status ? <Badge variant="secondary">{ret.status}</Badge> : null}
                </div>
              </div>
              <div className="whitespace-nowrap text-right text-sm text-muted-foreground">
                {/* `returnedAt` is submitted as a bare `yyyy-MM-dd` by `ReturnEditDialog`, coerced by
                    `z.coerce.date()` and returned via `.toISOString()`, and that dialog seeds itself
                    back from the UTC day — unconditionally, however the row was written. Matching the
                    dialog is the invariant, so the row cannot contradict itself west of UTC. */}
                {formatDisplayDate(toUtcDateInputValue(ret.returnedAt), locale) ?? t('sales.returns.notSet', 'Not set')}
              </div>
              <div className="whitespace-nowrap text-right text-sm font-medium">
                {formatMoney(ret.total, currencyCode ?? null, locale)}
              </div>
              <div className="flex justify-end">
                {recurrenceLocked ? null : (
                  <RowActions
                    items={[
                      {
                        id: 'edit',
                        label: t('ui.actions.edit', 'Edit'),
                        onSelect: () => handleEdit(ret),
                      },
                      {
                        id: 'delete',
                        label: t('ui.actions.delete', 'Delete'),
                        destructive: true,
                        onSelect: () => void handleDelete(ret),
                      },
                    ]}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      <ReturnDialog
        open={dialogOpen}
        orderId={orderId}
        lines={lines}
        documentUpdatedAt={documentUpdatedAt}
        recurrenceLocked={recurrenceLocked}
        onClose={() => setDialogOpen(false)}
        onSaved={async () => {
          if (onDocumentChanged) await onDocumentChanged()
          await loadReturns()
          emitSalesDocumentTotalsRefresh({ documentId: orderId, kind: 'order' })
        }}
      />

      <ReturnEditDialog
        open={editRecord !== null && !recurrenceLocked}
        returnRecord={editRecord}
        orderId={orderId}
        organizationId={organizationId ?? null}
        tenantId={tenantId ?? null}
        onClose={() => setEditRecord(null)}
        onSaved={async () => {
          setEditRecord(null)
          if (onDocumentChanged) await onDocumentChanged()
          await loadReturns()
          emitSalesDocumentTotalsRefresh({ documentId: orderId, kind: 'order' })
        }}
      />

      {ConfirmDialogElement}
    </div>
  )
}

