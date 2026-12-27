"use client"

import * as React from 'react'
import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useQuery } from '@tanstack/react-query'
<<<<<<< HEAD
import { useT } from '@open-mercato/shared/lib/i18n/context'
=======
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'

type RuleExecutionLog = {
  id: string
  ruleId: string
  ruleName?: string | null
  ruleType?: string | null
  rule?: {
    id: string
    ruleId: string
    ruleName: string
    ruleType: string
  } | null
  entityType: string
  entityId: string | null
  eventType: string | null
  executedAt: string
  executionTimeMs: number
  executionResult: 'SUCCESS' | 'FAILURE' | 'ERROR'
  resultValue: any | null
  errorMessage: string | null
  inputContext: any | null
  outputContext: any | null
  executedBy: string | null
  tenantId: string | null
  organizationId: string | null
}

type LogsResponse = {
  items: RuleExecutionLog[]
  total: number
  totalPages: number
  totalIsCapped?: boolean
}

export default function ExecutionLogsPage() {
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(50)
  const t = useT()
<<<<<<< HEAD
=======
  const locale = useLocale()
  const orgScopeVersion = useOrganizationScopeVersion()
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})

  React.useEffect(() => { setPage(1) }, [orgScopeVersion])

  const { data: collection, isLoading, error } = useQuery({
    queryKey: ['business-rules', 'logs', orgScopeVersion, filterValues, page],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams()
      params.set('page', page.toString())
      params.set('pageSize', pageSize.toString())
      params.set('sortField', 'executedAt')
      params.set('sortDir', 'desc')

      if (filterValues.ruleId) params.set('ruleId', filterValues.ruleId as string)
      if (filterValues.entityType) params.set('entityType', filterValues.entityType as string)
      if (filterValues.executionResult) params.set('executionResult', filterValues.executionResult as string)
      if (filterValues.executedBy) params.set('executedBy', filterValues.executedBy as string)
      const range = filterValues.executedAt
      if (typeof range?.from === 'string' && range.from) params.set('executedAtFrom', range.from)
      if (typeof range?.to === 'string' && range.to) {
        const to = /^\d{4}-\d{2}-\d{2}$/.test(range.to) ? range.to + 'T23:59:59.999Z' : range.to
        params.set('executedAtTo', to)
      }

      return readApiResultOrThrow<LogsResponse>(
        '/api/business_rules/logs?' + params.toString(),
        { signal },
        { errorMessage: t('business_rules.logs.messages.loadFailed') },
      )
    },
  })
  const data = collection?.items ?? []
  const total = collection?.total ?? 0
  const totalPages = collection?.totalPages || 1
  const totalIsCapped = collection?.totalIsCapped === true

  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    const next: FilterValues = {}
    Object.entries(values).forEach(([key, value]) => {
      if (value !== undefined) next[key] = value
    })
    setFilterValues(next)
    setPage(1)
  }, [])

  const handleFiltersClear = React.useCallback(() => {
    setFilterValues({})
    setPage(1)
  }, [])

  const filters: FilterDef[] = [
    {
      id: 'entityType',
      type: 'text',
      label: t('business_rules.logs.filters.entityType'),
      placeholder: t('business_rules.logs.filters.entityTypePlaceholder'),
    },
    {
      id: 'executionResult',
      type: 'select',
      label: t('business_rules.logs.filters.result'),
      options: [
        { value: '', label: t('common.all') },
        { value: 'SUCCESS', label: t('business_rules.logs.result.success') },
        { value: 'FAILURE', label: t('business_rules.logs.result.failure') },
        { value: 'ERROR', label: t('business_rules.logs.result.error') },
      ],
    },
    {
      id: 'executedBy',
      type: 'text',
      label: t('business_rules.logs.filters.executedBy'),
      placeholder: t('business_rules.logs.filters.executedByPlaceholder'),
    },
    {
      id: 'executedAt',
      type: 'dateRange',
      label: t('business_rules.logs.columns.timestamp'),
    },
  ]

  const getResultBadgeClass = (result: string) => {
    switch (result) {
      case 'SUCCESS':
        return 'bg-status-success-bg text-status-success-text'
      case 'FAILURE':
        return 'bg-status-warning-bg text-status-warning-text'
      case 'ERROR':
        return 'bg-status-error-bg text-status-error-text'
      default:
        return 'bg-muted text-foreground'
    }
  }

  const columns: ColumnDef<RuleExecutionLog>[] = [
    {
      id: 'executedAt',
      header: t('business_rules.logs.fields.executedAt'),
      accessorKey: 'executedAt',
      cell: ({ row }) => (
        <div className="text-sm">
          {new Date(row.original.executedAt).toLocaleString()}
        </div>
      ),
    },
    {
      id: 'rule',
      header: t('business_rules.logs.fields.rule'),
      cell: ({ row }) => {
        const rule = row.original.rule
          ? {
              id: row.original.rule.id,
              ruleName: row.original.rule.ruleName,
              ruleType: row.original.rule.ruleType,
            }
          : row.original.ruleId && row.original.ruleName
            ? {
                id: row.original.ruleId,
                ruleName: row.original.ruleName,
                ruleType: row.original.ruleType ?? null,
              }
            : null

        return (
          <div>
            {rule ? (
              <Link
                href={`/backend/rules/${rule.id}`}
                className="text-primary hover:underline font-medium"
              >
                {rule.ruleName}
              </Link>
            ) : (
              <span className="text-muted-foreground text-sm">
                {t('business_rules.logs.ruleDeleted')}
              </span>
            )}
            {rule?.ruleType && (
              <div className="text-xs text-muted-foreground mt-0.5">
                {rule.ruleType}
              </div>
            )}
          </div>
        )
      },
    },
    {
      id: 'entity',
      header: t('business_rules.logs.fields.entity'),
      cell: ({ row }) => (
        <div className="text-sm">
          <div className="font-medium">{row.original.entityType}</div>
          {row.original.entityId && (
            <div className="text-xs text-muted-foreground truncate max-w-[200px]" title={row.original.entityId}>
              {row.original.entityId}
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'result',
      header: t('business_rules.logs.fields.result'),
      accessorKey: 'executionResult',
      cell: ({ row }) => (
        <span
          className={`inline-flex items-center px-2 py-1 rounded text-xs font-medium ${getResultBadgeClass(
            row.original.executionResult
          )}`}
        >
          {t(`business_rules.logs.result.${row.original.executionResult.toLowerCase()}`)}
        </span>
      ),
    },
    {
      id: 'executionTime',
      header: t('business_rules.logs.fields.executionTime'),
      accessorKey: 'executionTimeMs',
      cell: ({ row }) => (
        <div className="text-sm text-muted-foreground">
          {row.original.executionTimeMs}ms
        </div>
      ),
    },
    {
      id: 'actions',
      header: '',
      cell: ({ row }) => (
        <Link
          href={`/backend/logs/${row.original.id}`}
          className="text-sm text-primary hover:underline"
        >
          {t('common.details')}
        </Link>
      ),
    },
  ]

  return (
    <Page>
      <PageBody>
        <DataTable
        title={t('business_rules.logs.list.title')}
        titleHeadingLevel={1}
          columns={columns}
          data={data}
          filters={filters}
          filterValues={filterValues}
          onFiltersApply={handleFiltersApply}
          onFiltersClear={handleFiltersClear}
          isLoading={isLoading}
          error={error ? t('business_rules.logs.messages.loadFailed') : undefined}
          pagination={{ page, pageSize, total, totalPages, totalIsCapped, onPageChange: setPage }}
        />
      </PageBody>
    </Page>
  )
}
