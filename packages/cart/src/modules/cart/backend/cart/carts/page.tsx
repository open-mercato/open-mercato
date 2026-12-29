"use client"

import * as React from 'react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable, withDataTableNamespaces } from '@open-mercato/ui/backend/DataTable'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { formatCurrency } from '@open-mercato/ui/utils/format'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { hasFeature } from '@open-mercato/shared/security/features'
import { E } from '#generated/entities.ids.generated'
import {
  CART_CHANNEL_LABELS,
  CART_KIND_LABELS,
  CART_STATUS_LABELS,
  CART_STATUS_VARIANTS,
  approvalBadgeState,
  cartCustomerText,
  isCartCustomerIdFilter,
  resolveCartCustomerLabel,
  toLastActivityRange,
  translateCartEnum,
  type CartApprovalBadgeState,
  type CartTranslate,
} from '@open-mercato/cart/modules/cart/components/adminCartDisplay'

const logger = createLogger('cart').child({ component: 'admin-cart-list' })

const PAGE_SIZE = 50
const PROPOSALS_VIEW_FEATURE = 'cart.proposals.view'

type CartAdminRow = {
  id: string
  kind: string
  status: string
  channel: string
  customerId: string | null
  customerName: string | null
  email: string | null
  currencyCode: string | null
  grandTotalGrossAmount: string | null
  requiresApproval: boolean
  approvalId: string | null
  awaitingApprovalSince: string | null
  lineCount: number
  lastActivityAt: string | null
  expiresAt: string | null
}

type CartAdminListResponse = {
  items?: Array<Record<string, unknown>>
  total?: number
  totalPages?: number
  totalIsCapped?: boolean
}

function readString(item: Record<string, unknown>, field: string): string | null {
  const value = item[field]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readAmount(item: Record<string, unknown>, field: string): string | null {
  const value = item[field]
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function mapApiCart(item: Record<string, unknown>): CartAdminRow {
  return withDataTableNamespaces({
    id: readString(item, 'id') ?? '',
    kind: readString(item, 'kind') ?? 'basket',
    status: readString(item, 'status') ?? '',
    channel: readString(item, 'channel') ?? '',
    customerId: readString(item, 'customerId'),
    customerName: readString(item, 'customerName'),
    email: readString(item, 'email'),
    currencyCode: readString(item, 'currencyCode'),
    grandTotalGrossAmount: readAmount(item, 'grandTotalGrossAmount'),
    requiresApproval: item.requiresApproval === true,
    approvalId: readString(item, 'approvalId'),
    awaitingApprovalSince: readString(item, 'awaitingApprovalSince'),
    lineCount: typeof item.lineCount === 'number' ? item.lineCount : 0,
    lastActivityAt: readString(item, 'lastActivityAt'),
    expiresAt: readString(item, 'expiresAt'),
  }, item)
}

type ListBadge = { variant: StatusBadgeVariant; label: string }

function listApprovalBadge(state: CartApprovalBadgeState, t: CartTranslate): ListBadge | null {
  if (state === 'awaiting') return { variant: 'warning', label: t('cart.admin.list.badges.awaiting', 'Awaiting approval') }
  if (state === 'required') return { variant: 'info', label: t('cart.admin.list.badges.required', 'Approval required') }
  if (state === 'none') return null
  return { variant: 'neutral', label: t('cart.admin.list.badges.decided', 'Approval decided') }
}

function rowApprovalBadge(row: CartAdminRow, t: CartTranslate): ListBadge | null {
  return listApprovalBadge(
    approvalBadgeState({
      requiresApproval: row.requiresApproval,
      approvalId: row.approvalId,
      awaitingApprovalSince: row.awaitingApprovalSince,
    }),
    t,
  )
}

function readErrorStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : null
}

export default function CartAdminListPage() {
  const t = useT()
  const locale = useLocale()
  const scopeVersion = useOrganizationScopeVersion()
  const { payload: backendChromePayload, isReady: backendChromeReady } = useBackendChrome()
  const canViewProposals = backendChromeReady && hasFeature(backendChromePayload?.grantedFeatures, PROPOSALS_VIEW_FEATURE)

  const [rows, setRows] = React.useState<CartAdminRow[]>([])
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'lastActivityAt', desc: true }])
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)

  const requestedKind = canViewProposals && filterValues.kind === 'proposal' ? 'proposal' : 'basket'

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      const loadError = t('cart.admin.list.errors.load', 'Failed to load carts.')
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) })
      const sort = sorting[0]
      if (sort?.id) {
        params.set('sortField', sort.id)
        params.set('sortDir', sort.desc ? 'desc' : 'asc')
      }
      if (requestedKind === 'proposal') params.set('kind', 'proposal')
      if (typeof filterValues.status === 'string' && filterValues.status) params.set('status', filterValues.status)
      if (typeof filterValues.channel === 'string' && filterValues.channel) params.set('channel', filterValues.channel)
      if (typeof filterValues.customerId === 'string' && filterValues.customerId.trim()) {
        params.set('customerId', filterValues.customerId.trim())
      }
      if (typeof filterValues.requiresApproval === 'boolean') params.set('requiresApproval', String(filterValues.requiresApproval))
      if (typeof filterValues.awaitingApproval === 'boolean') params.set('awaitingApproval', String(filterValues.awaitingApproval))
      const { lastActivityFrom, lastActivityTo } = toLastActivityRange(filterValues.lastActivity)
      if (lastActivityFrom) params.set('lastActivityFrom', lastActivityFrom)
      if (lastActivityTo) params.set('lastActivityTo', lastActivityTo)
      try {
        const payload = await readApiResultOrThrow<CartAdminListResponse>(
          `/api/cart/carts?${params.toString()}`,
          undefined,
          { errorMessage: loadError },
        )
        if (cancelled) return
        const items = Array.isArray(payload.items) ? payload.items : []
        setRows(items.map(mapApiCart))
        setTotal(typeof payload.total === 'number' ? payload.total : items.length)
        setTotalPages(typeof payload.totalPages === 'number' && payload.totalPages > 0 ? payload.totalPages : 1)
        setTotalIsCapped(payload.totalIsCapped === true)
      } catch (error) {
        if (cancelled) return
        if (requestedKind === 'proposal' && readErrorStatus(error) === 403) {
          flash(t('cart.admin.list.errors.proposalsForbidden', 'You cannot view proposal carts. Showing baskets instead.'), 'warning')
          setFilterValues((current) => ({ ...current, kind: 'basket' }))
          setPage(1)
          return
        }
        const status = readErrorStatus(error)
        if (status === null || status >= 500) {
          logger.error('Admin cart list failed to load', { err: error })
          reportTelemetryError(error, { module: 'cart', code: 'cart.admin_list_load_failed' })
        }
        setRows([])
        flash(loadError, 'error')
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [page, sorting, filterValues, requestedKind, scopeVersion, reloadToken, t])

  const handleRefresh = React.useCallback(() => setReloadToken((token) => token + 1), [])

  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    const customerId = typeof values.customerId === 'string' ? values.customerId.trim() : ''
    if (customerId && !isCartCustomerIdFilter(customerId)) {
      flash(t('cart.admin.list.errors.customerIdInvalid', 'Enter a full customer ID (UUID).'), 'warning')
      const withoutCustomerId: FilterValues = { ...values }
      delete withoutCustomerId.customerId
      setFilterValues(withoutCustomerId)
    } else {
      setFilterValues(values)
    }
    setPage(1)
  }, [t])

  const filters = React.useMemo<FilterDef[]>(() => {
    const defs: FilterDef[] = []
    if (canViewProposals) {
      defs.push({
        id: 'kind',
        label: t('cart.admin.list.filters.kind', 'Kind'),
        type: 'select',
        options: Object.keys(CART_KIND_LABELS).map((value) => ({
          value,
          label: translateCartEnum(CART_KIND_LABELS, value, t),
        })),
      })
    }
    defs.push(
      {
        id: 'status',
        label: t('cart.admin.list.filters.status', 'Status'),
        type: 'select',
        options: Object.keys(CART_STATUS_LABELS).map((value) => ({
          value,
          label: translateCartEnum(CART_STATUS_LABELS, value, t),
        })),
      },
      {
        id: 'channel',
        label: t('cart.admin.list.filters.channel', 'Channel'),
        type: 'select',
        options: Object.keys(CART_CHANNEL_LABELS).map((value) => ({
          value,
          label: translateCartEnum(CART_CHANNEL_LABELS, value, t),
        })),
      },
      { id: 'customerId', label: t('cart.admin.list.filters.customerId', 'Customer ID'), type: 'text' },
      { id: 'requiresApproval', label: t('cart.admin.list.filters.requiresApproval', 'Requires approval'), type: 'checkbox' },
      { id: 'awaitingApproval', label: t('cart.admin.list.filters.awaitingApproval', 'Awaiting approval'), type: 'checkbox' },
      { id: 'lastActivity', label: t('cart.admin.list.filters.lastActivity', 'Last activity between'), type: 'dateRange' },
    )
    return defs
  }, [canViewProposals, t])

  const columns = React.useMemo<ColumnDef<CartAdminRow>[]>(() => {
    const defs: ColumnDef<CartAdminRow>[] = []
    if (canViewProposals) {
      defs.push({
        accessorKey: 'kind',
        header: t('cart.admin.list.table.kind', 'Kind'),
        enableSorting: false,
        meta: { priority: 3 },
        cell: ({ row }) => (
          <span className="text-sm text-foreground">{translateCartEnum(CART_KIND_LABELS, row.original.kind, t)}</span>
        ),
      })
    }
    defs.push(
      {
        accessorKey: 'status',
        header: t('cart.admin.list.table.status', 'Status'),
        enableSorting: false,
        meta: { priority: 1 },
        cell: ({ row }) => (
          <StatusBadge variant={CART_STATUS_VARIANTS[row.original.status as keyof typeof CART_STATUS_VARIANTS] ?? 'neutral'} dot>
            {translateCartEnum(CART_STATUS_LABELS, row.original.status, t)}
          </StatusBadge>
        ),
      },
      {
        accessorKey: 'channel',
        header: t('cart.admin.list.table.channel', 'Channel'),
        enableSorting: false,
        meta: { priority: 2 },
        cell: ({ row }) => (
          <span className="text-sm text-foreground">{translateCartEnum(CART_CHANNEL_LABELS, row.original.channel, t)}</span>
        ),
      },
      {
        id: 'customer',
        header: t('cart.admin.list.table.customer', 'Customer'),
        enableSorting: false,
        meta: {
          priority: 2,
          tooltipContent: (row: CartAdminRow) => cartCustomerText(resolveCartCustomerLabel(row), t),
        },
        cell: ({ row }) => {
          const label = resolveCartCustomerLabel(row.original)
          return (
            <div className="flex flex-col">
              <span className={label.type === 'guest' || label.type === 'unknown' ? 'text-sm text-muted-foreground' : 'text-sm text-foreground'}>
                {cartCustomerText(label, t)}
              </span>
              {label.type === 'name' && label.email ? (
                <span className="text-xs text-muted-foreground">{label.email}</span>
              ) : null}
            </div>
          )
        },
      },
      {
        accessorKey: 'grandTotalGrossAmount',
        header: () => <span className="block text-right">{t('cart.admin.list.table.total', 'Total')}</span>,
        meta: { priority: 1 },
        cell: ({ row }) => (
          <span className="block text-right text-sm tabular-nums text-foreground">
            {formatCurrency(row.original.grandTotalGrossAmount, row.original.currencyCode, locale) ?? '—'}
          </span>
        ),
      },
      {
        accessorKey: 'lineCount',
        header: () => <span className="block text-right">{t('cart.admin.list.table.lines', 'Lines')}</span>,
        enableSorting: false,
        meta: { priority: 3 },
        cell: ({ row }) => (
          <span className="block text-right text-sm tabular-nums text-foreground">{row.original.lineCount}</span>
        ),
      },
      {
        id: 'approval',
        header: t('cart.admin.list.table.approval', 'Approval'),
        enableSorting: false,
        meta: {
          priority: 4,
          truncate: false,
          tooltipContent: (row: CartAdminRow) => rowApprovalBadge(row, t)?.label,
        },
        cell: ({ row }) => {
          const badge = rowApprovalBadge(row.original, t)
          if (!badge) return <span className="text-xs text-muted-foreground">—</span>
          return (
            <SimpleTooltip content={badge.label}>
              <span className="inline-flex" data-testid="cart-approval-badge">
                <StatusBadge variant={badge.variant} dot>
                  {badge.label}
                </StatusBadge>
              </span>
            </SimpleTooltip>
          )
        },
      },
      {
        accessorKey: 'lastActivityAt',
        header: t('cart.admin.list.table.lastActivity', 'Last activity'),
        meta: { priority: 2, truncate: false },
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {formatDisplayDateTime(row.original.lastActivityAt, locale) ?? '—'}
          </span>
        ),
      },
      {
        accessorKey: 'expiresAt',
        header: t('cart.admin.list.table.expiresAt', 'Expires'),
        enableSorting: false,
        meta: { priority: 5, truncate: false },
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-xs text-muted-foreground">{formatDisplayDateTime(row.original.expiresAt, locale) ?? '—'}</span>
        ),
      },
    )
    return defs
  }, [canViewProposals, locale, t])

  return (
    <Page>
      <PageBody>
        <DataTable<CartAdminRow>
          entityId={E.cart.cart}
          extensionTableId="cart.carts"
          title={t('cart.admin.list.pageTitle', 'Carts')}
          titleHeadingLevel={1}
          data={rows}
          columns={columns}
          isLoading={isLoading}
          filters={filters}
          filterValues={filterValues}
          onFiltersApply={handleFiltersApply}
          onFiltersClear={() => handleFiltersApply({})}
          emptyState={
            <ListEmptyState
              entityName={t('cart.admin.list.pageTitle', 'Carts')}
              title={t('cart.admin.list.table.empty', 'No carts match these filters.')}
              description={t('cart.admin.list.table.emptyDescription', 'Buyer carts appear here as soon as shopping starts.')}
            />
          }
          refreshButton={{ label: t('cart.admin.list.actions.refresh', 'Refresh'), onRefresh: handleRefresh, isRefreshing: isLoading }}
          sortable
          manualSorting
          sorting={sorting}
          onSortingChange={(next) => {
            setSorting(next)
            setPage(1)
          }}
          pagination={{ page, pageSize: PAGE_SIZE, total, totalPages, totalIsCapped, onPageChange: setPage }}
          rowActions={(row) => (
            <RowActions
              items={[
                {
                  id: 'open',
                  label: t('cart.admin.list.actions.viewDetails', 'View details'),
                  href: `/backend/cart/carts/${row.id}`,
                },
              ]}
            />
          )}
        />
      </PageBody>
    </Page>
  )
}
