"use client"

import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { useRefusedUndoTokens } from '@open-mercato/ui/backend/operations/store'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import { RowActions, type RowActionItem } from '@open-mercato/ui/backend/RowActions'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Plus } from 'lucide-react'
import type { SortingState } from '@tanstack/react-table'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { EudrActivityType, EudrCommodity, EudrRiskConclusion, EudrRiskTier, EudrStatementStatus } from '../../../data/validators'
import { commodityOptions, statementStatusOptions, statusBadgeVariant, translateEudrErrorMessage } from '../../../components/formConfig'
import { canDeleteStatement } from '../../../lib/statement-lifecycle'
import { useEudrPermissions } from '../../../components/useEudrPermissions'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import {
  riskConclusionBadgeVariant,
  riskTierBadgeVariant,
} from '../../../components/StatementRiskSection'

type StatementRow = {
  id: string
  title: string
  commodity: EudrCommodity
  referenceNumber: string | null
  verificationNumber: string | null
  status: EudrStatementStatus
  activityType: EudrActivityType | null
  quantityKg: number | string | null
  orderId: string | null
  notes: string | null
  latestRisk: {
    conclusion: EudrRiskConclusion
    overallTier: EudrRiskTier
    reviewDueAt: string | null
  } | null
  createdAt: string
  updatedAt: string
}

type StatementsResponse = {
  items: StatementRow[]
  total: number
  totalPages: number
  totalIsCapped?: boolean
}

function formatDateTime(value: string | null | undefined, emptyLabel: string, locale: string): string {
  if (!value) return emptyLabel
  return formatDisplayDateTime(value, locale || undefined) ?? emptyLabel
}

export default function EudrStatementsPage() {
  const translate = useT()
  const locale = useLocale()
  const router = useRouter()
  const { canManageStatements } = useEudrPermissions()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [rows, setRows] = React.useState<StatementRow[]>([])
  const [page, setPage] = React.useState(1)
  const [pageSize, setPageSize] = React.useState(20)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [search, setSearch] = useUrlSearchState()
  const [sorting, setSorting] = React.useState<SortingState>([])
  const [statusParam, setStatusParam] = useUrlSearchState({ paramName: 'status' })
  const [otherFilters, setOtherFilters] = React.useState<FilterValues>({})
  const statuses = React.useMemo(() => statementStatusOptions(translate), [translate])
  const status = statuses.find((option) => option.value === statusParam)?.value
  const filters = React.useMemo<FilterValues>(() => status ? { ...otherFilters, status } : otherFilters, [otherFilters, status])
  const applyFilters = React.useCallback(({ status: nextStatus, ...rest }: FilterValues) => {
    setOtherFilters(rest)
    setStatusParam(typeof nextStatus === 'string' ? nextStatus : '')
    setPage(1)
  }, [setStatusParam])
  const weightFormat = React.useMemo(() => new Intl.NumberFormat(locale, { style: 'unit', unit: 'kilogram', maximumFractionDigits: 3 }), [locale])
  const massFormat = React.useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }), [locale])
  const [loading, setLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)
  const refusedUndoTokens = useRefusedUndoTokens()
  const mutationContextId = 'eudr-statements-list:delete'
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: translate('ui.forms.flash.saveBlocked'),
  })

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams()
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    if (search.trim()) params.set('search', search.trim())
    if (typeof filters.commodity === 'string' && filters.commodity.trim()) {
      params.set('commodity', filters.commodity.trim())
    }
    if (typeof filters.status === 'string' && filters.status.trim()) {
      params.set('status', filters.status.trim())
    }
    const firstSort = sorting[0]
    if (firstSort) {
      params.set('sortField', firstSort.id)
      params.set('sortDir', firstSort.desc ? 'desc' : 'asc')
    }
    return params.toString()
  }, [filters.commodity, filters.status, page, pageSize, search, sorting])

  React.useEffect(() => {
    let cancelled = false
    async function loadRows() {
      setLoading(true)
      try {
        const fallback: StatementsResponse = { items: [], total: 0, totalPages: 1 }
        const call = await apiCall<StatementsResponse>(
          `/api/eudr/statements?${queryParams}`,
          undefined,
          { fallback },
        )
        if (!call.ok) {
          flash(translate('eudr.statements.list.loadError'), 'error')
          return
        }
        const payload = call.result ?? fallback
        if (cancelled) return
        setRows(Array.isArray(payload.items) ? payload.items : [])
        setTotal(typeof payload.total === 'number' ? payload.total : 0)
        setTotalPages(typeof payload.totalPages === 'number' ? payload.totalPages : 1)
        setTotalIsCapped(payload?.totalIsCapped === true)
      } catch {
        if (!cancelled) flash(translate('eudr.statements.list.loadError'), 'error')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    loadRows()
    return () => {
      cancelled = true
    }
  }, [queryParams, reloadToken, scopeVersion, translate, refusedUndoTokens])

  const refreshRows = React.useCallback(() => {
    setReloadToken((currentToken) => currentToken + 1)
  }, [])

  const handleDelete = React.useCallback(async (row: StatementRow) => {
    const confirmed = await confirm({
      title: translate('eudr.statements.list.confirmDelete', { title: row.title }),
      variant: 'destructive',
    })
    if (!confirmed) return

    try {
      await runMutation({
        operation: async () => {
          const call = await withScopedApiRequestHeaders(
            buildOptimisticLockHeader(row.updatedAt),
            () => apiCall(
              `/api/eudr/statements?id=${encodeURIComponent(row.id)}`,
              { method: 'DELETE' },
            ),
          )
          if (!call.ok) {
            throw Object.assign(new Error('[internal] eudr statement delete failed'), {
              status: call.status,
              ...((call.result as Record<string, unknown> | null) ?? {}),
            })
          }
          return call
        },
        context: {
          formId: mutationContextId,
          resourceKind: 'eudr.due_diligence_statement',
          resourceId: row.id,
          retryLastMutation,
        },
        mutationPayload: { id: row.id },
      })
      flash(translate('eudr.statements.list.deleteSuccess'), 'success')
      refreshRows()
    } catch (error) {
      if (surfaceRecordConflict(error, translate, { onRefresh: refreshRows })) return
      flash(
        translateEudrErrorMessage(error, translate, translate('eudr.statements.list.deleteError')),
        'error',
      )
      refreshRows()
    }
  }, [confirm, mutationContextId, refreshRows, retryLastMutation, runMutation, translate])

  const columns = React.useMemo<ColumnDef<StatementRow>[]>(() => [
    {
      accessorKey: 'title',
      meta: { truncate: false },
      header: translate('eudr.statements.list.columns.title'),
      cell: ({ row }) => {
        const content = (
          <>
            <span className="line-clamp-2 whitespace-normal font-medium md:block md:truncate" title={row.original.title}>{row.original.title}</span>
            {row.original.quantityKg != null ? (
              <span className="block text-xs tabular-nums text-muted-foreground md:hidden">{weightFormat.format(Number(row.original.quantityKg))}</span>
            ) : null}
            {row.original.referenceNumber ? (
              <span className="block truncate text-xs text-muted-foreground">{row.original.referenceNumber}</span>
            ) : null}
          </>
        )
        return canManageStatements ? (
          <Link
            href={`/backend/eudr/statements/${row.original.id}`}
            className="block w-40 max-w-full hover:underline md:w-60"
            onClick={(event) => event.stopPropagation()}
          >
            {content}
          </Link>
        ) : (
          <div className="block w-40 max-w-full md:w-60">{content}</div>
        )
      },
    },
    {
      accessorKey: 'status',
      header: translate('eudr.statements.list.columns.status'),
      cell: ({ row }) => (
        <StatusBadge variant={statusBadgeVariant(row.original.status)} dot>
          {translate(`eudr.statementStatus.${row.original.status}`)}
        </StatusBadge>
      ),
    },
    {
      accessorKey: 'commodity',
      header: translate('eudr.statements.list.columns.commodity'),
      cell: ({ row }) => (
        <>
          {translate(`eudr.commodity.${row.original.commodity}`)}
          {row.original.activityType ? (
            <span className="block text-xs text-muted-foreground">{translate(`eudr.activityType.${row.original.activityType}`)}</span>
          ) : null}
        </>
      ),
    },
    {
      accessorKey: 'quantityKg',
      header: translate('eudr.statements.list.columns.quantityKg'),
      cell: ({ row }) => (
        <span className="block text-right tabular-nums">
          {row.original.quantityKg == null ? translate('eudr.common.empty') : massFormat.format(Number(row.original.quantityKg))}
        </span>
      ),
    },
    {
      accessorKey: 'activityType',
      meta: { hidden: true },
      header: translate('eudr.statements.list.columns.activityType'),
      cell: ({ row }) => row.original.activityType
        ? translate(`eudr.activityType.${row.original.activityType}`)
        : translate('eudr.common.empty'),
    },
    {
      id: 'latestRiskConclusion',
      enableSorting: false,
      header: translate('eudr.statements.list.columns.latestRiskConclusion'),
      cell: ({ row }) => row.original.latestRisk ? (
        <StatusBadge variant={riskConclusionBadgeVariant(row.original.latestRisk.conclusion)}>
          {translate(`eudr.conclusion.${row.original.latestRisk.conclusion}`)}
        </StatusBadge>
      ) : translate('eudr.common.empty'),
    },
    {
      id: 'latestRiskTier',
      enableSorting: false,
      header: translate('eudr.statements.list.columns.latestRiskTier'),
      cell: ({ row }) => row.original.latestRisk ? (
        <StatusBadge variant={riskTierBadgeVariant(row.original.latestRisk.overallTier)}>
          {translate(`eudr.riskTier.${row.original.latestRisk.overallTier}`)}
        </StatusBadge>
      ) : translate('eudr.common.empty'),
    },
    {
      accessorKey: 'referenceNumber',
      meta: { hidden: true },
      header: translate('eudr.statements.list.columns.referenceNumber'),
      cell: ({ row }) => row.original.referenceNumber || translate('eudr.common.empty'),
    },
    {
      accessorKey: 'updatedAt',
      meta: { hidden: true },
      header: translate('eudr.statements.list.columns.updatedAt'),
      cell: ({ row }) => formatDateTime(row.original.updatedAt, translate('eudr.common.empty'), locale),
    },
  ], [canManageStatements, locale, massFormat, translate, weightFormat])

  const filterDefs = React.useMemo<FilterDef[]>(() => [
    {
      id: 'commodity',
      label: translate('eudr.statements.list.filters.commodity'),
      type: 'select',
      options: [
        { value: '', label: translate('eudr.statements.list.filters.allCommodities') },
        ...commodityOptions(translate),
      ],
    },
    {
      id: 'status',
      label: translate('eudr.statements.list.filters.status'),
      type: 'select',
      options: [
        { value: '', label: translate('eudr.statements.list.filters.allStatuses') },
        ...statuses,
      ],
    },
  ], [statuses, translate])

  return (
    <Page>
      <PageBody>
        <DataTable<StatementRow>
          stickyFirstColumn
          title={translate('eudr.statements.list.title')}
          titleHeadingLevel={1}
          columns={columns}
          data={rows}
          searchValue={search}
          onSearchChange={(nextSearch) => {
            setSearch(nextSearch)
            setPage(1)
          }}
          searchPlaceholder={translate('eudr.statements.list.searchPlaceholder')}
          filters={filterDefs}
          filterValues={filters}
          onFiltersApply={applyFilters}
          onFiltersClear={() => applyFilters({})}
          actions={(
            <>
              <SegmentedControl
                className="h-auto max-w-full flex-wrap whitespace-nowrap"
                size="sm"
                aria-label={translate('eudr.statements.list.filters.status')}
                value={status ?? 'all'}
                onValueChange={(next) => applyFilters({ ...otherFilters, status: next === 'all' ? '' : next })}
              >
                <SegmentedControlItem value="all">{translate('eudr.statements.list.filters.allStatuses')}</SegmentedControlItem>
                {statuses.map((option) => (
                  <SegmentedControlItem key={option.value} value={option.value}>{option.label}</SegmentedControlItem>
                ))}
              </SegmentedControl>
              {canManageStatements ? (
                <Button asChild>
                  <Link href="/backend/eudr/statements/create">
                    <Plus className="size-4" aria-hidden />
                    {translate('eudr.statements.list.actions.create')}
                  </Link>
                </Button>
              ) : null}
            </>
          )}
          rowActions={canManageStatements ? (row) => {
            const items: RowActionItem[] = [
              {
                id: 'edit',
                label: translate(row.status === 'draft' ? 'eudr.statements.list.actions.edit' : 'eudr.statements.list.actions.view'),
                href: `/backend/eudr/statements/${row.id}`,
              },
              {
                id: 'duplicate',
                label: translate('eudr.statements.duplicateAction'),
                href: `/backend/eudr/statements/create?duplicateFrom=${encodeURIComponent(row.id)}`,
              },
            ]
            if (canDeleteStatement(row.status)) {
              items.push({
                id: 'delete',
                label: translate('eudr.statements.list.actions.delete'),
                destructive: true,
                onSelect: () => {
                  void handleDelete(row)
                },
              })
            }
            return <RowActions items={items} />
          } : undefined}
          onRowClick={canManageStatements ? (row) => router.push(`/backend/eudr/statements/${row.id}`) : undefined}
          rowClickActionIds={['edit']}
          emptyState={(
            <ListEmptyState
              entityName={translate('eudr.statements.list.entityName')}
              createHref={canManageStatements ? '/backend/eudr/statements/create' : undefined}
              createLabel={canManageStatements ? translate('eudr.statements.list.actions.create') : undefined}
            />
          )}
          sortable
          manualSorting
          sorting={sorting}
          onSortingChange={(nextSorting) => {
            setSorting(nextSorting)
            setPage(1)
          }}
          pagination={{
            page,
            pageSize,
            total,
            totalPages,
            totalIsCapped,
            onPageChange: setPage,
            pageSizeOptions: [20, 50, 100],
            onPageSizeChange: (nextPageSize) => {
              setPageSize(nextPageSize)
              setPage(1)
            },
          }}
          isLoading={loading}
          perspective={{ tableId: 'eudr.statements.list' }}
          stickyActionsColumn
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
