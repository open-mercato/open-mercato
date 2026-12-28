"use client"

import * as React from 'react'
import Link from 'next/link'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { formatCurrency } from '@open-mercato/ui/utils/format'
import {
  CREDIT_ACCOUNTS_API_PATH,
  CREDIT_LEDGER_PAGE_SIZE,
  mapLedgerRows,
  type CreditLedgerRow,
  type CreditMoney,
} from './creditPanelData'

type LedgerPage = {
  items: CreditLedgerRow[]
  total: number
  totalPages: number
}

type TranslateFn = ReturnType<typeof useT>

const ENTRY_TYPE_BADGE_VARIANTS: Record<string, StatusBadgeVariant> = {
  reserve: 'neutral',
  release: 'neutral',
  settle: 'neutral',
  adjust: 'info',
}

function entryTypeLabel(t: TranslateFn, entryType: string): string {
  switch (entryType) {
    case 'reserve':
      return t('customer_groups.groups.creditTab.ledger.type.reserve', 'Reserve')
    case 'release':
      return t('customer_groups.groups.creditTab.ledger.type.release', 'Release')
    case 'settle':
      return t('customer_groups.groups.creditTab.ledger.type.settle', 'Settle')
    case 'adjust':
      return t('customer_groups.groups.creditTab.ledger.type.adjust', 'Adjustment')
    default:
      return entryType
  }
}

function sourceLabel(t: TranslateFn, sourceType: string): string {
  switch (sourceType) {
    case 'checkout':
      return t('customer_groups.groups.creditTab.ledger.source.checkout', 'Checkout')
    case 'order':
      return t('customer_groups.groups.creditTab.ledger.source.order', 'Order')
    case 'invoice':
      return t('customer_groups.groups.creditTab.ledger.source.invoice', 'Invoice')
    case 'payment':
      return t('customer_groups.groups.creditTab.ledger.source.payment', 'Payment')
    case 'manual':
      return t('customer_groups.groups.creditTab.ledger.source.manual', 'Manual')
    default:
      return sourceType
  }
}

function actorLabel(t: TranslateFn, actorType: string): string {
  switch (actorType) {
    case 'staff_user':
      return t('customer_groups.groups.creditTab.ledger.actor.staff', 'Staff')
    case 'system':
      return t('customer_groups.groups.creditTab.ledger.actor.system', 'System')
    default:
      return actorType
  }
}

function noteLabel(t: TranslateFn, note: string | null): string | null {
  switch (note) {
    case 'order_cancelled':
      return t('customer_groups.groups.creditTab.ledger.reason.orderCancelled', 'Order cancelled')
    case 'order_deleted':
      return t('customer_groups.groups.creditTab.ledger.reason.orderDeleted', 'Order deleted')
    default:
      return note
  }
}

function formatMoney(money: CreditMoney, locale: string | undefined): string {
  return formatCurrency(money.amount, money.currencyCode, locale) ?? money.amount
}

const SALES_ORDERS_VIEW_FEATURE = 'sales.orders.view'

export function CreditLedgerTable({ accountId }: { accountId: string }) {
  const t = useT()
  const locale = useLocale()
  const salesEnabled = useModuleEnabled('sales') === true
  const { payload: chromePayload, isReady: chromeReady } = useBackendChrome()
  const canOpenOrders = salesEnabled && chromeReady && hasFeature(chromePayload?.grantedFeatures, SALES_ORDERS_VIEW_FEATURE)
  const [page, setPage] = React.useState(1)
  const [ledger, setLedger] = React.useState<LedgerPage>({ items: [], total: 0, totalPages: 1 })
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    setIsLoading(true)
    setError(null)
    apiCall<{ items?: unknown[]; total?: number; totalPages?: number }>(
      `${CREDIT_ACCOUNTS_API_PATH}/${encodeURIComponent(accountId)}/ledger?page=${page}&pageSize=${CREDIT_LEDGER_PAGE_SIZE}`,
    )
      .then((res) => {
        if (cancelled) return
        if (!res.ok || !res.result) {
          setError(t('customer_groups.groups.creditTab.ledger.errors.load', 'Failed to load the ledger.'))
          return
        }
        const total = typeof res.result.total === 'number' ? res.result.total : 0
        setLedger({
          items: mapLedgerRows(res.result.items),
          total,
          totalPages: typeof res.result.totalPages === 'number' ? Math.max(1, res.result.totalPages) : 1,
        })
      })
      .catch(() => {
        if (!cancelled) setError(t('customer_groups.groups.creditTab.ledger.errors.load', 'Failed to load the ledger.'))
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [accountId, page, t])

  const columns = React.useMemo<ColumnDef<CreditLedgerRow>[]>(
    () => [
      {
        id: 'createdAt',
        header: t('customer_groups.groups.creditTab.ledger.column.date', 'Date'),
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-muted-foreground">
            {row.original.createdAt ? formatDisplayDateTime(row.original.createdAt, locale) : '—'}
          </span>
        ),
      },
      {
        id: 'entryType',
        header: t('customer_groups.groups.creditTab.ledger.column.type', 'Type'),
        cell: ({ row }) => (
          <StatusBadge variant={ENTRY_TYPE_BADGE_VARIANTS[row.original.entryType] ?? 'neutral'}>
            {entryTypeLabel(t, row.original.entryType)}
          </StatusBadge>
        ),
      },
      {
        id: 'amount',
        header: t('customer_groups.groups.creditTab.ledger.column.amount', 'Amount'),
        cell: ({ row }) => (
          <span className="whitespace-nowrap font-medium text-foreground">{formatMoney(row.original.amount, locale)}</span>
        ),
      },
      {
        id: 'balanceAfter',
        header: t('customer_groups.groups.creditTab.ledger.column.balanceAfter', 'Balance after'),
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {formatMoney(row.original.balanceAfter, locale)}
          </span>
        ),
      },
      {
        id: 'source',
        header: t('customer_groups.groups.creditTab.ledger.column.source', 'Source'),
        cell: ({ row }) => (
          <div className="flex flex-col">
            <span className="text-foreground">{sourceLabel(t, row.original.sourceType)}</span>
            <span className="text-xs text-muted-foreground">{actorLabel(t, row.original.createdByActorType)}</span>
          </div>
        ),
      },
      {
        id: 'note',
        header: t('customer_groups.groups.creditTab.ledger.column.note', 'Note'),
        meta: { truncate: false },
        cell: ({ row }) => {
          const note = noteLabel(t, row.original.note)
          return (
            <div className="flex min-w-0 flex-col gap-1">
              {note ? <span className="break-words text-foreground">{note}</span> : null}
              {canOpenOrders && row.original.orderId ? (
                <Link
                  href={`/backend/sales/orders/${encodeURIComponent(row.original.orderId)}`}
                  className="text-xs font-medium text-primary underline-offset-4 hover:underline"
                >
                  {t('customer_groups.groups.creditTab.ledger.viewOrder', 'View order')}
                </Link>
              ) : null}
            </div>
          )
        },
      },
    ],
    [canOpenOrders, locale, t],
  )

  return (
    <DataTable<CreditLedgerRow>
      embedded
      columns={columns}
      data={ledger.items}
      isLoading={isLoading}
      error={error}
      disableRowClick
      emptyState={
        <p className="text-sm text-muted-foreground">
          {t('customer_groups.groups.creditTab.ledger.empty', 'No ledger entries yet.')}
        </p>
      }
      pagination={{
        page,
        pageSize: CREDIT_LEDGER_PAGE_SIZE,
        total: ledger.total,
        totalPages: ledger.totalPages,
        onPageChange: setPage,
      }}
    />
  )
}
