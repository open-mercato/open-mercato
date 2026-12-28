"use client"

import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/business_rules/extension-points'
import Link from 'next/link'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { BooleanIcon } from '@open-mercato/ui/backend/ValueIcons'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Button } from '@open-mercato/ui/primitives/button'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useRuleListMutation } from '../../components/useRuleListMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'

type Rule = {
  id: string
  ruleId: string
  ruleName: string
  description: string | null
  ruleType: 'GUARD' | 'VALIDATION' | 'CALCULATION' | 'ACTION' | 'ASSIGNMENT'
  ruleCategory: string | null
  entityType: string
  eventType: string | null
  enabled: boolean
  priority: number
  version: number
  effectiveFrom: string | null
  effectiveTo: string | null
  tenantId: string
  organizationId: string
  createdAt: string
  updatedAt: string
}

type RulesResponse = {
  items: Rule[]
  total: number
  totalPages: number
  totalIsCapped?: boolean
}

export default function RulesListPage() {
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(20)
  const t = useT()
  const chrome = useBackendChromePolicy()
  const canManage = chrome.state === 'ready' && hasFeature(chrome.features ?? [], 'business_rules.manage')
  const queryClient = useQueryClient()
  const orgScopeVersion = useOrganizationScopeVersion()
  const mutateRecord = useRuleListMutation('rules', orgScopeVersion, canManage)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})

  React.useEffect(() => { setPage(1) }, [orgScopeVersion])

  const { data: collection, isLoading, error } = useQuery({
    queryKey: ['business-rules', 'list', orgScopeVersion, filterValues, page],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams()
      params.set('page', page.toString())
      params.set('pageSize', pageSize.toString())
      params.set('sortField', 'priority')
      params.set('sortDir', 'desc')

      if (filterValues.enabled) params.set('enabled', filterValues.enabled as string)
      if (filterValues.ruleType) params.set('ruleType', filterValues.ruleType as string)
      if (filterValues.entityType) params.set('entityType', filterValues.entityType as string)
      if (filterValues.eventType) params.set('eventType', filterValues.eventType as string)
      if (filterValues.search) params.set('search', filterValues.search as string)
      if (typeof filterValues.ruleId === 'string' && filterValues.ruleId.trim()) params.set('ruleId', filterValues.ruleId.trim())

      return readApiResultOrThrow<RulesResponse>(
        '/api/business_rules/rules?' + params.toString(),
        { signal },
        { errorMessage: t('business_rules.messages.loadFailed') },
      )
    },
  })
  const data = collection?.items ?? []
  const total = collection?.total ?? 0
  const totalPages = collection?.totalPages || 1
  const totalIsCapped = collection?.totalIsCapped === true

  const handleDelete = async (id: string, ruleName: string) => {
    if (!canManage) return
    const confirmed = await confirm({
      title: t('business_rules.confirm.delete', { name: ruleName }),
      variant: 'destructive',
    })
    if (!confirmed) return

    const record = data.find((item) => item.id === id)
    if (record) await mutateRecord(record, { action: 'delete' })
  }

  const handleToggleEnabled = async (id: string, currentEnabled: boolean) => {
    if (!canManage) return
    const record = data.find((item) => item.id === id)
    if (record) await mutateRecord(record, { action: 'setEnabled', enabled: !currentEnabled })
  }

  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    const next: FilterValues = {}
    Object.entries(values).forEach(([key, value]) => {
      if (value !== undefined) next[key] = value
    })
    setFilterValues(next)
    setPage(1)
  }, [setFilterValues, setPage])

  const handleFiltersClear = React.useCallback(() => {
    setFilterValues({})
    setPage(1)
  }, [setFilterValues, setPage])

  const filters: FilterDef[] = [
    {
      id: 'search',
      type: 'text',
      label: t('business_rules.filters.search'),
      placeholder: t('business_rules.filters.searchPlaceholder'),
    },
    {
      id: 'ruleId',
      type: 'text',
      label: t('business_rules.fields.ruleId'),
    },
    {
      id: 'enabled',
      type: 'select',
      label: t('business_rules.filters.status'),
      options: [
        { label: t('common.all'), value: '' },
        { label: t('common.enabled'), value: 'true' },
        { label: t('common.disabled'), value: 'false' },
      ],
    },
    {
      id: 'ruleType',
      type: 'select',
      label: t('business_rules.filters.type'),
      options: [
        { label: t('common.all'), value: '' },
        { label: t('business_rules.types.guard'), value: 'GUARD' },
        { label: t('business_rules.types.validation'), value: 'VALIDATION' },
        { label: t('business_rules.types.calculation'), value: 'CALCULATION' },
        { label: t('business_rules.types.action'), value: 'ACTION' },
        { label: t('business_rules.types.assignment'), value: 'ASSIGNMENT' },
      ],
    },
    {
      id: 'entityType',
      type: 'text',
      label: t('business_rules.filters.entityType'),
      placeholder: t('business_rules.filters.entityTypePlaceholder'),
    },
    {
      id: 'eventType',
      type: 'text',
      label: t('business_rules.filters.eventType'),
      placeholder: t('business_rules.filters.eventTypePlaceholder'),
    },
  ]

  const columns: ColumnDef<Rule>[] = [
    {
      id: 'ruleId',
      header: t('business_rules.fields.ruleId'),
      accessorKey: 'ruleId',
      cell: ({ row }) => (
        <span className="font-mono text-sm">{row.original.ruleId}</span>
      ),
    },
    {
      id: 'ruleName',
      header: t('business_rules.fields.ruleName'),
      accessorKey: 'ruleName',
      cell: ({ row }) => (
        <div>
          <div className="font-medium">{row.original.ruleName}</div>
          {row.original.description && (
            <div className="text-xs text-muted-foreground line-clamp-1">
              {row.original.description}
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'ruleType',
      header: t('business_rules.fields.ruleType'),
      accessorKey: 'ruleType',
      cell: ({ row }) => {
        const typeColors = {
          GUARD: 'bg-status-error-bg text-status-error-text',
          VALIDATION: 'bg-status-warning-bg text-status-warning-text',
          CALCULATION: 'bg-status-info-bg text-status-info-text',
          ACTION: 'bg-status-success-bg text-status-success-text',
          ASSIGNMENT: 'bg-brand-violet/10 text-brand-violet',
        }
        const color = typeColors[row.original.ruleType] || 'bg-muted text-foreground'
        return (
          <span className={`inline-flex items-center px-2 py-1 rounded text-xs font-medium ${color}`}>
            {row.original.ruleType}
          </span>
        )
      },
    },
    {
      id: 'entityType',
      header: t('business_rules.fields.entityType'),
      accessorKey: 'entityType',
    },
    {
      id: 'eventType',
      header: t('business_rules.fields.eventType'),
      accessorKey: 'eventType',
      cell: ({ row }) => row.original.eventType || '-',
    },
    {
      id: 'enabled',
      header: t('business_rules.fields.enabled'),
      accessorKey: 'enabled',
      cell: ({ row }) => canManage ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-pressed={row.original.enabled}
          onClick={(event) => {
            event.stopPropagation()
            void handleToggleEnabled(row.original.id, row.original.enabled)
          }}
          className={`inline-flex items-center px-2 py-1 rounded text-xs font-medium cursor-pointer ${
            row.original.enabled
              ? 'bg-status-success-bg text-status-success-text hover:bg-status-success-bg/80'
              : 'bg-muted text-muted-foreground hover:bg-muted/50'
          }`}
          title={t('business_rules.actions.toggleEnabled')}
        >
          {row.original.enabled ? t('common.yes') : t('common.no')}
        </Button>
      ) : (
        <BooleanIcon value={row.original.enabled} trueLabel={t('common.yes')} falseLabel={t('common.no')} />
      ),
    },
    {
      id: 'priority',
      header: t('business_rules.fields.priority'),
      accessorKey: 'priority',
      cell: ({ row }) => (
        <span className="font-mono text-sm">{row.original.priority}</span>
      ),
    },
  ]

  if (canManage) {
    columns.push({
      id: 'actions',
      header: '',
      cell: ({ row }) => (
        <RowActions
          items={[
            {
              id: 'edit',
              label: t('common.edit'),
              href: `/backend/rules/${row.original.id}`,
            },
            {
              id: row.original.enabled ? 'disable' : 'enable',
              label: row.original.enabled ? t('common.disable') : t('common.enable'),
              onSelect: () => handleToggleEnabled(row.original.id, row.original.enabled),
            },
            {
              id: 'duplicate',
              label: t('common.duplicate'),
              onSelect: () => {
                // TODO: Implement duplicate functionality in Step 5.2
                flash(t('business_rules.messages.duplicateNotYetImplemented'), 'info')
              },
            },
            {
              id: 'delete',
              label: t('common.delete'),
              onSelect: () => handleDelete(row.original.id, row.original.ruleName),
              destructive: true,
            },
          ]}
        />
      ),
    })
  }

  if (error) {
    return (
      <Page>
        <PageBody>
          <div className="p-8 text-center">
            <p className="text-status-error-text">{t('business_rules.messages.loadFailed')}</p>
            <Button onClick={() => queryClient.invalidateQueries({ queryKey: ['business-rules'] })} className="mt-4">
              {t('common.retry')}
            </Button>
          </div>
        </PageBody>
        {ConfirmDialogElement}
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <DataTable
          title={t('business_rules.list.title')}
          titleHeadingLevel={1}
          disableRowClick={!canManage}
          actions={canManage ? (
            <Button asChild>
              <Link href="/backend/rules/create">
                {t('business_rules.actions.create')}
              </Link>
            </Button>
          ) : undefined}
          columns={columns}
          data={data}
          isLoading={isLoading}
          filters={filters}
          filterValues={filterValues}
          onFiltersApply={handleFiltersApply}
          onFiltersClear={handleFiltersClear}
          perspective={{
            tableId: extensionPoints.hosts.rulesTable.tableId,
          }}
          emptyState={(
            <ListEmptyState
              entityName={t('business_rules.list.title')}
              createHref={canManage ? '/backend/rules/create' : undefined}
              createLabel={t('business_rules.actions.create')}
            />
          )}
          pagination={{ page, pageSize, total, totalPages, totalIsCapped, onPageChange: setPage }}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
