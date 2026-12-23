"use client"
import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/checkout/modules/checkout/extension-points'
import Link from 'next/link'
import { Plus } from 'lucide-react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Button } from '@open-mercato/ui/primitives/button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import { countDecimalPlaces, resolveExactDecimal, toDecimal } from '@open-mercato/shared/lib/decimal'

type LinkRow = {
  id: string
  name: string
  slug: string
  checkoutType?: 'pay_link' | 'simple_checkout'
  pricingMode: 'fixed' | 'custom_amount' | 'price_list'
  fixedPriceAmount?: number | null
  fixedPriceAmountExact?: string | null
  fixedPriceCurrencyCode?: string | null
  customAmountMin?: number | null
  customAmountMinExact?: string | null
  customAmountMax?: number | null
  customAmountMaxExact?: string | null
  customAmountCurrencyCode?: string | null
  status: 'draft' | 'active' | 'inactive'
  completionCount: number
  maxCompletions?: number | null
  createdAt?: string | null
}

function formatLinkAmount(exact: string | null | undefined, legacy: number | null | undefined): string {
  const amount = resolveExactDecimal(exact, legacy)
  if (amount === null) return '0.00'
  return toDecimal(amount).toFixed(Math.max(2, countDecimalPlaces(amount)))
}

type ListResponse = {
  items: LinkRow[]
  total: number
  totalPages: number
  totalIsCapped?: boolean
}

function formatDate(value: string | null | undefined, locale: string): string {
  if (!value) return '—'
  return formatDisplayDate(value, locale) ?? value
}

export default function CheckoutPayLinksPage() {
  const t = useT()
  const locale = useLocale()
  const [rows, setRows] = React.useState<LinkRow[]>([])
  const [page, setPage] = React.useState(1)
  const [search, setSearch] = useUrlSearchState()
  const [filters, setFilters] = React.useState<FilterValues>({})
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const scopeVersion = useOrganizationScopeVersion()
  const { runMutation } = useGuardedMutation<{
    entityType: string
    entityId?: string
  }>({
    contextId: 'checkout:pay-links-list',
  })

  const filterDefs = React.useMemo<FilterDef[]>(() => [
    {
      id: 'status',
      label: t('checkout.admin.payLinks.filters.status'),
      type: 'select',
      options: [
        { value: 'draft', label: t('checkout.common.status.draft') },
        { value: 'active', label: t('checkout.common.status.active') },
        { value: 'inactive', label: t('checkout.common.status.inactive') },
      ],
    },
    {
      id: 'pricingMode',
      label: t('checkout.admin.payLinks.filters.pricing'),
      type: 'select',
      options: [
        { value: 'fixed', label: t('checkout.linkTemplateForm.pricing.modes.fixed') },
        { value: 'custom_amount', label: t('checkout.linkTemplateForm.pricing.modes.customAmount') },
        { value: 'price_list', label: t('checkout.linkTemplateForm.pricing.modes.priceList') },
      ],
    },
  ], [t])

  const loadRows = React.useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    const params = new URLSearchParams({
      page: String(page),
      pageSize: '25',
      search,
    })
    if (typeof filters.status === 'string' && filters.status) params.set('status', filters.status)
    if (typeof filters.pricingMode === 'string' && filters.pricingMode) params.set('pricingMode', filters.pricingMode)
    try {
      const result = await readApiResultOrThrow<ListResponse>(`/api/checkout/links?${params.toString()}`)
      setRows(result.items ?? [])
      setTotal(result.total ?? 0)
      setTotalPages(result.totalPages ?? 1)
      setTotalIsCapped(result?.totalIsCapped === true)
    } catch (error) {
      setRows([])
      setTotal(0)
      setTotalPages(1)
      setTotalIsCapped(false)
      const { message } = normalizeCrudServerError(error)
      const resolvedMessage = message || t('checkout.admin.payLinks.flash.loadError')
      setLoadError(resolvedMessage)
      flash(resolvedMessage, 'error')
    } finally {
      setLoading(false)
    }
  }, [filters.pricingMode, filters.status, page, search, t])

  React.useEffect(() => {
    void loadRows()
  }, [loadRows, scopeVersion])

  const runRowMutation = React.useCallback(async ({
    row,
    operation,
    successMessage,
    fallbackErrorMessage,
    mutationPayload,
  }: {
    row: LinkRow
    operation: () => Promise<void>
    successMessage: string
    fallbackErrorMessage: string
    mutationPayload?: Record<string, unknown>
  }) => {
    try {
      await runMutation({
        operation,
        mutationPayload,
        context: {
          entityType: 'checkout:checkout_link',
          entityId: row.id,
        },
      })
      flash(successMessage, 'success')
      void loadRows()
    } catch (error) {
      const { message, fieldErrors } = normalizeCrudServerError(error)
      const fieldMessage = Object.values(fieldErrors ?? {})[0]
      flash(fieldMessage ? t(fieldMessage, fallbackErrorMessage) : message || fallbackErrorMessage, 'error')
    }
  }, [loadRows, runMutation, t])

  const columns = React.useMemo<ColumnDef<LinkRow>[]>(() => [
    { accessorKey: 'name', header: t('checkout.admin.payLinks.columns.name') },
    {
      accessorKey: 'slug',
      header: t('checkout.admin.payLinks.columns.slug'),
      cell: ({ row }) => <span className="font-mono text-xs">/pay/{row.original.slug}</span>,
    },
    {
      accessorKey: 'pricingMode',
      header: t('checkout.admin.payLinks.columns.pricing'),
      cell: ({ row }) => {
        if (row.original.pricingMode === 'fixed') {
          return t('checkout.admin.payLinks.pricing.fixed', {
            amount: formatLinkAmount(row.original.fixedPriceAmountExact, row.original.fixedPriceAmount),
            currency: row.original.fixedPriceCurrencyCode ?? '',
          }).trim()
        }
        if (row.original.pricingMode === 'custom_amount') {
          return t('checkout.admin.payLinks.pricing.customAmount', {
            min: formatLinkAmount(row.original.customAmountMinExact, row.original.customAmountMin),
            max: formatLinkAmount(row.original.customAmountMaxExact, row.original.customAmountMax),
            currency: row.original.customAmountCurrencyCode ?? '',
          }).trim()
        }
        return t('checkout.linkTemplateForm.pricing.modes.priceList')
      },
    },
    {
      accessorKey: 'status',
      header: t('checkout.admin.payLinks.columns.status'),
      cell: ({ row }) => (
        <Badge variant={row.original.status === 'active' ? 'default' : 'secondary'}>
          {t(`checkout.common.status.${row.original.status}`)}
        </Badge>
      ),
    },
    {
      accessorKey: 'completionCount',
      header: t('checkout.admin.payLinks.columns.uses'),
      cell: ({ row }) => `${row.original.completionCount} / ${row.original.maxCompletions ?? '∞'}`,
    },
    {
      accessorKey: 'createdAt',
      header: t('checkout.admin.payLinks.columns.created'),
      cell: ({ row }) => formatDate(row.original.createdAt, locale),
    },
  ], [locale, t])

  return (
    <Page>
      <PageBody>
        <DataTable
        title={t('checkout.admin.payLinks.title')}
        titleHeadingLevel={1}
          columns={columns}
          data={rows}
          searchValue={search}
          onSearchChange={(value) => { setSearch(value); setPage(1) }}
          searchPlaceholder={t('checkout.admin.payLinks.searchPlaceholder')}
          filters={filterDefs}
          filterValues={filters}
          onFiltersApply={(next) => { setFilters(next); setPage(1) }}
          onFiltersClear={() => { setFilters({}); setPage(1) }}
          pagination={{ page, pageSize: 25, total, totalPages, totalIsCapped, onPageChange: setPage }}
          isLoading={loading}
          error={loadError}
          perspective={{ tableId: extensionPoints.hosts.linksTable.tableId }}
          actions={(
            <Button asChild>
              <Link href="/backend/checkout/pay-links/create">
                <Plus className="mr-2 h-4 w-4" />
                {t('checkout.admin.payLinks.actions.create')}
              </Link>
            </Button>
          )}
          emptyState={(
            <ListEmptyState
              entityName={t('checkout.admin.payLinks.title')}
              createHref="/backend/checkout/pay-links/create"
              createLabel={t('checkout.admin.payLinks.actions.create')}
            />
          )}
          rowActions={(row) => (
            <RowActions items={[
              { id: 'edit', label: t('checkout.common.actions.edit'), href: `/backend/checkout/pay-links/${encodeURIComponent(row.id)}` },
              ...(row.checkoutType === 'simple_checkout' ? [] : [
                {
                  id: 'preview',
                  label: t('checkout.common.actions.preview'),
                  onSelect: () => window.open(`/pay/${encodeURIComponent(row.slug)}?preview=true`, '_blank', 'noopener,noreferrer'),
                },
                ...(row.status === 'active'
                  ? [{
                    id: 'view',
                    label: t('checkout.admin.payLinks.actions.viewPayPage'),
                    onSelect: () => window.open(`/pay/${encodeURIComponent(row.slug)}`, '_blank', 'noopener,noreferrer'),
                  }]
                  : []),
                {
                  id: 'copy',
                  label: t('checkout.admin.payLinks.actions.copyUrl'),
                  onSelect: async () => {
                    await navigator.clipboard.writeText(`${window.location.origin}/pay/${row.slug}`)
                  },
                },
              ]),
              { id: 'transactions', label: t('checkout.admin.payLinks.actions.showTransactions'), href: `/backend/checkout/transactions?linkId=${encodeURIComponent(row.id)}` },
              ...(row.status !== 'active'
                ? [{
                  id: 'publish',
                  label: t('checkout.admin.payLinks.actions.publish'),
                  onSelect: async () => {
                    await runRowMutation({
                      row,
                      successMessage: t('checkout.admin.payLinks.flash.published'),
                      fallbackErrorMessage: t('checkout.admin.payLinks.flash.publishError'),
                      mutationPayload: { status: 'active' },
                      operation: async () => {
                        await apiCallOrThrow(`/api/checkout/links/${encodeURIComponent(row.id)}`, {
                          method: 'PUT',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status: 'active' }),
                        })
                      },
                    })
                  },
                }]
                : [{
                  id: 'deactivate',
                  label: t('checkout.admin.payLinks.actions.deactivate'),
                  onSelect: async () => {
                    await runRowMutation({
                      row,
                      successMessage: t('checkout.admin.payLinks.flash.deactivated'),
                      fallbackErrorMessage: t('checkout.admin.payLinks.flash.deactivateError'),
                      mutationPayload: { status: 'inactive' },
                      operation: async () => {
                        await apiCallOrThrow(`/api/checkout/links/${encodeURIComponent(row.id)}`, {
                          method: 'PUT',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status: 'inactive' }),
                        })
                      },
                    })
                  },
                }]),
              {
                id: 'delete',
                label: t('checkout.common.actions.delete'),
                onSelect: async () => {
                  await runRowMutation({
                    row,
                    successMessage: t('checkout.admin.payLinks.flash.deleted'),
                    fallbackErrorMessage: t('checkout.admin.payLinks.flash.deleteError'),
                    operation: async () => {
                      await apiCallOrThrow(`/api/checkout/links/${encodeURIComponent(row.id)}`, { method: 'DELETE' })
                    },
                  })
                },
              },
            ]} />
          )}
        />
      </PageBody>
    </Page>
  )
}
