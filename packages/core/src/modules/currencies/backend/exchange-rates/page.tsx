'use client'

import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/core/modules/currencies/extension-points'
import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { Button } from '@open-mercato/ui/primitives/button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { BooleanIcon } from '@open-mercato/ui/backend/ValueIcons'
import { Plus } from 'lucide-react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useIsomorphicLayoutEffect } from '@open-mercato/ui/hooks/useIsomorphicLayoutEffect'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { formatRateForDisplay } from '../../lib/exchangeRateFormConfig'
import { surfaceForbiddenMutationError } from '../../lib/mutationErrors'

type ExchangeRateRow = {
  id: string
  fromCurrencyCode: string
  toCurrencyCode: string
  rate: string
  date: string
  source: string | null
  type: string | null
  externalReference: string | null
  isActive: boolean
  organizationId: string
  tenantId: string
  createdAt: string
  updatedAt: string
}

type ResponsePayload = {
  items: ExchangeRateRow[]
  total: number
  page: number
  totalPages: number
  totalIsCapped?: boolean
}

export default function ExchangeRatesPage() {
  const t = useT()
  const locale = useLocale()
  const { state: policyState, features } = useBackendChromePolicy()
  const canManage = policyState === 'ready' && hasFeature(features, 'currencies.rates.manage')
  const canManageRef = React.useRef(canManage)
  const { confirm: confirmDialog, ConfirmDialogElement } = useConfirmDialog()
  const [rows, setRows] = React.useState<ExchangeRateRow[]>([])
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [search, setSearch] = useUrlSearchState()
  const [filters, setFilters] = React.useState<FilterValues>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)
  const scopeVersion = useOrganizationScopeVersion()
  const mountedRef = React.useRef(true)
  const scopeVersionRef = React.useRef(scopeVersion)
  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useIsomorphicLayoutEffect(() => {
    canManageRef.current = canManage
    scopeVersionRef.current = scopeVersion
  }, [canManage, scopeVersion])
  const mutationContextId = 'currencies-exchange-rates-list:mutation'
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      try {
        const params = new URLSearchParams()
        params.set('page', String(page))
        params.set('pageSize', '50')
        if (search) params.set('search', search)
        if (filters.fromCurrencyCode) params.set('fromCurrencyCode', String(filters.fromCurrencyCode))
        if (filters.toCurrencyCode) params.set('toCurrencyCode', String(filters.toCurrencyCode))
        if (filters.source) params.set('source', String(filters.source))
        if (filters.type) params.set('type', String(filters.type))
        if (filters.isActive === 'true') params.set('isActive', 'true')
        if (filters.isActive === 'false') params.set('isActive', 'false')

        const fallback: ResponsePayload = { items: [], total: 0, page, totalPages: 1 }
        const call = await apiCall<ResponsePayload>(
          `/api/currencies/exchange-rates?${params.toString()}`,
          undefined,
          { fallback }
        )

        if (!call.ok) {
          flash(t('exchangeRates.list.error.load'), 'error')
          return
        }

        const payload = call.result ?? fallback
        if (!cancelled) {
          setRows(Array.isArray(payload.items) ? payload.items : [])
          setTotal(payload.total || 0)
          setTotalPages(payload.totalPages || 1)
          setTotalIsCapped(payload?.totalIsCapped === true)
        }
      } catch (error) {
        if (!cancelled) {
          flash(t('exchangeRates.list.error.load'), 'error')
        }
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [page, search, filters, reloadToken, scopeVersion, t])

  const handleDelete = React.useCallback(
    async (row: ExchangeRateRow) => {
      if (!mountedRef.current || !canManageRef.current) return
      const requestScopeVersion = scopeVersion
      const requestLiveScopeVersion = getCurrentOrganizationScopeVersion()
      const isCurrent = () => (
        mountedRef.current
        && canManageRef.current
        && scopeVersionRef.current === requestScopeVersion
        && getCurrentOrganizationScopeVersion() === requestLiveScopeVersion
      )
      const confirmed = await confirmDialog({
        title: t('exchangeRates.list.confirmDelete', { pair: `${row.fromCurrencyCode}/${row.toCurrencyCode}` }),
        variant: 'destructive',
      })
      if (!confirmed || !isCurrent()) return

      try {
        await runMutation({
          isCurrent,
          operation: async () => {
            const call = await withScopedApiRequestHeaders(
              buildOptimisticLockHeader(row.updatedAt),
              () => apiCall(`/api/currencies/exchange-rates`, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: row.id, organizationId: row.organizationId, tenantId: row.tenantId }),
              }),
            )
            if (!call.ok) {
              throw Object.assign(new Error('[internal] currencies.exchangeRate.delete failed'), {
                status: call.status,
                ...((call.result as Record<string, unknown> | null) ?? {}),
              })
            }
            return call
          },
          context: {
            formId: mutationContextId,
            resourceKind: 'currencies.exchange_rate',
            resourceId: row.id,
            retryLastMutation,
          },
          mutationPayload: { id: row.id },
        })

        if (!isCurrent()) return
        flash(t('exchangeRates.flash.deleted'), 'success')
        setReloadToken((token) => token + 1)
      } catch (error) {
        if (!isCurrent()) return
        if (surfaceRecordConflict(error, t, { onRefresh: () => setReloadToken((token) => token + 1) })) return
        if (surfaceForbiddenMutationError(error, t)) return
        flash(t('exchangeRates.flash.deleteError'), 'error')
      }
    },
    [t, confirmDialog, mutationContextId, retryLastMutation, runMutation, scopeVersion]
  )

  const columns = React.useMemo<ColumnDef<ExchangeRateRow>[]>(
    () => [
      {
        accessorKey: 'currencyPair',
        header: t('exchangeRates.list.columns.currencyPair'),
        cell: ({ row }) => (
          <span className="font-mono font-medium">
            {row.original.fromCurrencyCode} → {row.original.toCurrencyCode}
          </span>
        ),
      },
      {
        accessorKey: 'rate',
        header: t('exchangeRates.list.columns.rate'),
        cell: ({ row }) => (
          <span className="block text-right font-mono tabular-nums">
            {formatRateForDisplay(row.original.rate, locale)}
          </span>
        ),
      },
    {
      accessorKey: 'date',
      header: t('exchangeRates.list.columns.date'),
      cell: ({ row }) => formatDisplayDateTime(row.original.date, locale) ?? '—',
    },
      {
        accessorKey: 'source',
        header: t('exchangeRates.list.columns.source'),
        cell: ({ row }) => row.original.source || '—',
      },
      {
        accessorKey: 'externalReference',
        header: t('exchangeRates.list.columns.externalReference'),
        cell: ({ row }) => row.original.externalReference || '—',
      },
      {
        accessorKey: 'type',
        header: t('exchangeRates.list.columns.type'),
        cell: ({ row }) => {
          const type = row.original.type
          if (!type) return '—'
          if (type === 'buy') return <Badge variant="success">{t('exchangeRates.list.type.buy')}</Badge>
          if (type === 'sell') return <Badge variant="info">{t('exchangeRates.list.type.sell')}</Badge>
          if (type === 'average') return <Badge variant="info">{t('exchangeRates.list.type.average')}</Badge>
          return type
        },
      },
      {
        accessorKey: 'isActive',
        header: t('exchangeRates.list.columns.active'),
        enableSorting: false,
        cell: ({ getValue }) => <BooleanIcon value={Boolean(getValue())} />,
      },
      {
        accessorKey: 'createdAt',
        header: t('exchangeRates.list.columns.createdAt'),
        cell: ({ row }) => {
          const date = row.original.createdAt
          return formatDisplayDateTime(date, locale) ?? '—'
        },
      },
      {
        accessorKey: 'updatedAt',
        header: t('exchangeRates.list.columns.updatedAt'),
        cell: ({ row }) => {
          const date = row.original.updatedAt
          return formatDisplayDateTime(date, locale) ?? '—'
        },
      },
    ],
    [locale, t]
  )

  const filterDefs = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'fromCurrencyCode',
        label: t('exchangeRates.list.filters.fromCurrency'),
        type: 'text',
      },
      {
        id: 'toCurrencyCode',
        label: t('exchangeRates.list.filters.toCurrency'),
        type: 'text',
      },
      {
        id: 'source',
        label: t('exchangeRates.list.filters.source'),
        type: 'text',
      },
      {
        id: 'type',
        label: t('exchangeRates.list.filters.type'),
        type: 'select',
        options: [
          { label: t('exchangeRates.list.filters.all'), value: '' },
          { label: t('exchangeRates.list.type.buy'), value: 'buy' },
          { label: t('exchangeRates.list.type.sell'), value: 'sell' },
          { label: t('exchangeRates.list.type.average'), value: 'average' },
        ],
      },
      {
        id: 'isActive',
        label: t('exchangeRates.list.filters.status'),
        type: 'select',
        options: [
          { label: t('exchangeRates.list.filters.all'), value: '' },
          { label: t('exchangeRates.list.filters.active'), value: 'true' },
          { label: t('exchangeRates.list.filters.inactive'), value: 'false' },
        ],
      },
    ],
    [t]
  )

  return (
    <Page>
      <PageBody>
        <DataTable
        title={t('exchangeRates.list.title')}
        titleHeadingLevel={1}
          columns={columns}
          data={rows}
          searchValue={search}
          onSearchChange={(value) => {
            setSearch(value)
            setPage(1)
          }}
          searchPlaceholder={t('exchangeRates.list.searchPlaceholder')}
          filters={filterDefs}
          filterValues={filters}
          onFiltersApply={(values) => {
            setFilters(values)
            setPage(1)
          }}
          onFiltersClear={() => {
            setFilters({})
            setPage(1)
          }}
          actions={
            canManage ? (
              <Button asChild>
                <Link href="/backend/exchange-rates/create">
                  <Plus className="mr-2 h-4 w-4" />
                  {t('exchangeRates.list.actions.create')}
                </Link>
              </Button>
            ) : undefined
          }
          rowActions={
            canManage
              ? (row) => (
                  <RowActions
                    items={[
                      {
                        id: 'edit',
                        label: t('common.edit'),
                        href: `/backend/exchange-rates/${row.id}`,
                      },
                      {
                        id: 'delete',
                        label: t('common.delete'),
                        destructive: true,
                        onSelect: () => handleDelete(row),
                      },
                    ]}
                  />
                )
              : undefined
          }
          emptyState={(
            <ListEmptyState
              entityName={t('exchangeRates.list.title')}
              createHref={canManage ? '/backend/exchange-rates/create' : undefined}
              createLabel={canManage ? t('exchangeRates.list.actions.create') : undefined}
            />
          )}
          pagination={{ page, pageSize: 50, total, totalPages, totalIsCapped, onPageChange: setPage }}
          isLoading={isLoading}
          perspective={{ tableId: extensionPoints.hosts.exchangeRatesTable.tableId }}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
