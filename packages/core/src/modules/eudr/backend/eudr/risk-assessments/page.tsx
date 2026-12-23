"use client"

import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { useRefusedUndoTokens } from '@open-mercato/ui/backend/operations/store'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Plus } from 'lucide-react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useEudrPermissions } from '../../../components/useEudrPermissions'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { Button } from '@open-mercato/ui/primitives/button'
import { DatePicker } from '@open-mercato/ui/primitives/date-picker'
import { resolveDateFnsLocale } from '@open-mercato/ui/primitives/date-locale'
import { Label } from '@open-mercato/ui/primitives/label'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { SortingState } from '@tanstack/react-table'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { formatDisplayDate, formatDisplayDateTime, toDateInputValue, toUtcDateInputValue } from '@open-mercato/ui/primitives/date-format'
import {
  riskConclusionBadgeVariant,
  riskTierBadgeVariant,
} from '../../../components/StatementRiskSection'
import {
  EUDR_RISK_CONCLUSIONS,
  EUDR_RISK_TIERS,
  type EudrRiskConclusion,
  type EudrRiskTier,
} from '../../../data/validators'

type RiskAssessmentRow = {
  id: string
  statementId: string | null
  statementTitle: string | null
  conclusion: EudrRiskConclusion | null
  overallTier: EudrRiskTier | null
  assessedAt: string | null
  reviewDueAt: string | null
  updatedAt: string
}

type RiskAssessmentsResponse = {
  items: RiskAssessmentRow[]
  total: number
  totalPages: number
  totalIsCapped?: boolean
}

type MutationContext = {
  formId: string
  resourceKind: string
  resourceId: string
  retryLastMutation: () => Promise<boolean>
}

function formatDateTime(value: string | null | undefined, emptyLabel: string, locale: string): string {
  if (!value) return emptyLabel
  return formatDisplayDateTime(value, locale || undefined) ?? emptyLabel
}

function formatDate(value: string | null | undefined, emptyLabel: string, locale: string): string {
  if (!value) return emptyLabel
  return formatDisplayDate(toUtcDateInputValue(value), locale || undefined) ?? emptyLabel
}

function isOverdue(value: string | null | undefined): boolean {
  if (!value) return false
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.getTime() < Date.now()
}

function conclusionOptions(translate: ReturnType<typeof useT>) {
  return EUDR_RISK_CONCLUSIONS.map((conclusion) => ({
    value: conclusion,
    label: translate(`eudr.conclusion.${conclusion}`),
  }))
}

function tierOptions(translate: ReturnType<typeof useT>) {
  return EUDR_RISK_TIERS.map((tier) => ({
    value: tier,
    label: translate(`eudr.riskTier.${tier}`),
  }))
}

export default function EudrRiskAssessmentsPage() {
  const translate = useT()
  const locale = useLocale()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const { canManageRisk, canManageStatements } = useEudrPermissions()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [rows, setRows] = React.useState<RiskAssessmentRow[]>([])
  const [page, setPage] = React.useState(1)
  const [pageSize, setPageSize] = React.useState(20)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'assessedAt', desc: true }])
  const [filters, setFilters] = React.useState<FilterValues>({})
  const [reviewDueBefore, setReviewDueBefore] = React.useState<Date | null>(null)
  const [search, setSearch] = useUrlSearchState()
  const [loading, setLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)
  const refusedUndoTokens = useRefusedUndoTokens()
  const mutationContextId = 'eudr-risk-assessments-list:delete'
  const { runMutation, retryLastMutation } = useGuardedMutation<MutationContext>({
    contextId: mutationContextId,
    blockedMessage: translate('ui.forms.flash.saveBlocked'),
  })

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams()
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    if (typeof filters.conclusion === 'string' && filters.conclusion.trim()) {
      params.set('conclusion', filters.conclusion.trim())
    }
    if (typeof filters.overallTier === 'string' && filters.overallTier.trim()) {
      params.set('overallTier', filters.overallTier.trim())
    }
    const throughDay = toDateInputValue(reviewDueBefore)
    if (throughDay) params.set('reviewDueBefore', `${throughDay}T23:59:59.999Z`)
    if (search.trim()) params.set('search', search.trim())
    const firstSort = sorting[0]
    if (firstSort) {
      params.set('sortField', firstSort.id)
      params.set('sortDir', firstSort.desc ? 'desc' : 'asc')
    }
    return params.toString()
  }, [filters.conclusion, filters.overallTier, reviewDueBefore, page, pageSize, search, sorting])

  React.useEffect(() => {
    let cancelled = false
    async function loadRows() {
      setLoading(true)
      try {
        const fallback: RiskAssessmentsResponse = { items: [], total: 0, totalPages: 1 }
        const call = await apiCall<RiskAssessmentsResponse>(
          `/api/eudr/risk-assessments?${queryParams}`,
          undefined,
          { fallback },
        )
        if (!call.ok) {
          flash(translate('eudr.riskAssessments.list.loadError'), 'error')
          return
        }
        const payload = call.result ?? fallback
        if (cancelled) return
        setRows(Array.isArray(payload.items) ? payload.items : [])
        setTotal(typeof payload.total === 'number' ? payload.total : 0)
        setTotalPages(typeof payload.totalPages === 'number' ? payload.totalPages : 1)
        setTotalIsCapped(payload?.totalIsCapped === true)
      } catch {
        if (!cancelled) flash(translate('eudr.riskAssessments.list.loadError'), 'error')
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

  const handleDelete = React.useCallback(async (row: RiskAssessmentRow) => {
    const confirmed = await confirm({
      title: translate('eudr.riskAssessments.list.confirmDelete', {
        statement: row.statementTitle ?? translate('eudr.common.recordUnavailable'),
      }),
      variant: 'destructive',
    })
    if (!confirmed) return

    try {
      await runMutation({
        operation: async () => {
          const call = await withScopedApiRequestHeaders(
            buildOptimisticLockHeader(row.updatedAt),
            () => apiCall(
              `/api/eudr/risk-assessments?id=${encodeURIComponent(row.id)}`,
              { method: 'DELETE' },
            ),
          )
          if (!call.ok) {
            throw Object.assign(new Error('[internal] eudr risk assessment delete failed'), {
              status: call.status,
              ...((call.result as Record<string, unknown> | null) ?? {}),
            })
          }
          return call
        },
        context: {
          formId: mutationContextId,
          resourceKind: 'eudr.risk_assessment',
          resourceId: row.id,
          retryLastMutation,
        },
        mutationPayload: { id: row.id },
      })
      flash(translate('eudr.riskAssessments.list.deleteSuccess'), 'success')
      refreshRows()
    } catch (error) {
      if (surfaceRecordConflict(error, translate, { onRefresh: refreshRows })) return
      flash(translate('eudr.riskAssessments.list.deleteError'), 'error')
    }
  }, [confirm, mutationContextId, refreshRows, retryLastMutation, runMutation, translate])

  const columns = React.useMemo<ColumnDef<RiskAssessmentRow>[]>(() => [
    {
      accessorKey: 'statementId',
      header: translate('eudr.riskAssessments.list.columns.statement'),
      enableSorting: false,
      cell: ({ row }) => {
        const { statementId, statementTitle } = row.original
        if (!statementId) return translate('eudr.common.empty')
        const label = (
          <span className="line-clamp-2 w-36 max-w-full whitespace-normal font-medium md:block md:w-60 md:truncate" title={statementTitle ?? undefined}>
            {statementTitle ?? translate('eudr.common.recordUnavailable')}
          </span>
        )
        return canManageStatements ? (
          <Link href={`/backend/eudr/statements/${statementId}`} className="hover:underline" onClick={(event) => event.stopPropagation()}>
            {label}
          </Link>
        ) : label
      },
      meta: { truncate: false },
    },
    {
      accessorKey: 'conclusion',
      header: translate('eudr.riskAssessments.list.columns.conclusion'),
      cell: ({ row }) => row.original.conclusion ? (
        <StatusBadge variant={riskConclusionBadgeVariant(row.original.conclusion)} dot>
          {translate(`eudr.conclusion.${row.original.conclusion}`)}
        </StatusBadge>
      ) : translate('eudr.common.empty'),
    },
    {
      accessorKey: 'overallTier',
      header: translate('eudr.riskAssessments.list.columns.overallTier'),
      cell: ({ row }) => row.original.overallTier ? (
        <StatusBadge variant={riskTierBadgeVariant(row.original.overallTier)}>
          {translate(`eudr.riskTier.${row.original.overallTier}`)}
        </StatusBadge>
      ) : translate('eudr.common.empty'),
    },
    {
      accessorKey: 'assessedAt',
      header: translate('eudr.riskAssessments.list.columns.assessedAt'),
      cell: ({ row }) => formatDateTime(row.original.assessedAt, translate('eudr.common.empty'), locale),
    },
    {
      accessorKey: 'reviewDueAt',
      header: translate('eudr.riskAssessments.list.columns.reviewDueAt'),
      cell: ({ row }) => (
        <span className={isOverdue(row.original.reviewDueAt) ? 'text-status-warning-text' : undefined}>
          {formatDate(row.original.reviewDueAt, translate('eudr.common.empty'), locale)}
        </span>
      ),
    },
    {
      accessorKey: 'updatedAt',
      header: translate('eudr.riskAssessments.list.columns.updatedAt'),
      cell: ({ row }) => formatDateTime(row.original.updatedAt, translate('eudr.common.empty'), locale),
    },
  ], [canManageStatements, locale, translate])

  const filterDefs = React.useMemo<FilterDef[]>(() => [
    {
      id: 'conclusion',
      label: translate('eudr.riskAssessments.list.filters.conclusion'),
      type: 'select',
      options: [
        { value: '', label: translate('eudr.riskAssessments.list.filters.allConclusions') },
        ...conclusionOptions(translate),
      ],
    },
    {
      id: 'overallTier',
      label: translate('eudr.riskAssessments.list.filters.overallTier'),
      type: 'select',
      options: [
        { value: '', label: translate('eudr.riskAssessments.list.filters.allTiers') },
        ...tierOptions(translate),
      ],
    },
  ], [translate])

  return (
    <Page>
      <PageBody>
        <DataTable<RiskAssessmentRow>
          title={translate('eudr.riskAssessments.list.title')}
          titleHeadingLevel={1}
          stickyFirstColumn
          columns={columns}
          data={rows}
          searchValue={search}
          onSearchChange={(nextSearch) => {
            setSearch(nextSearch)
            setPage(1)
          }}
          searchPlaceholder={translate('eudr.riskAssessments.list.searchPlaceholder')}
          filters={filterDefs}
          filterValues={filters}
          onFiltersApply={(nextFilters) => {
            setFilters(nextFilters)
            setPage(1)
          }}
          onFiltersClear={() => {
            setFilters({})
            setReviewDueBefore(null)
            setPage(1)
          }}
          actions={(
            <>
              <Label htmlFor="eudr-review-due-before">{translate('eudr.riskAssessments.list.filters.reviewDueBefore')}</Label>
              <DatePicker
                id="eudr-review-due-before"
                locale={resolveDateFnsLocale(locale)}
                className="w-auto"
                value={reviewDueBefore}
                footer="today-clear"
                onChange={(nextDate) => {
                  setReviewDueBefore(nextDate)
                  setPage(1)
                }}
              />
              {canManageRisk ? (
                <Button asChild>
                  <Link href="/backend/eudr/risk-assessments/create">
                    <Plus className="size-4" aria-hidden />
                    {translate('eudr.riskAssessments.list.actions.create')}
                  </Link>
                </Button>
              ) : null}
            </>
          )}
          rowActions={canManageRisk ? (row) => (
            <RowActions
              items={[
                {
                  id: 'edit',
                  label: translate('eudr.riskAssessments.list.actions.edit'),
                  href: `/backend/eudr/risk-assessments/${row.id}`,
                },
                {
                  id: 'delete',
                  label: translate('eudr.riskAssessments.list.actions.delete'),
                  destructive: true,
                  onSelect: () => {
                    void handleDelete(row)
                  },
                },
              ]}
            />
          ) : undefined}
          onRowClick={canManageRisk ? (row) => router.push(`/backend/eudr/risk-assessments/${row.id}`) : undefined}
          rowClickActionIds={['edit']}
          emptyState={(
            <ListEmptyState
              entityName={translate('eudr.riskAssessments.list.entityName')}
              createHref={canManageRisk ? '/backend/eudr/risk-assessments/create' : undefined}
              createLabel={canManageRisk ? translate('eudr.riskAssessments.list.actions.create') : undefined}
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
          perspective={{ tableId: 'eudr.risk_assessments.list' }}
          stickyActionsColumn
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
