"use client"

import * as React from 'react'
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
import { useQuery } from '@tanstack/react-query'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'

type RuleSet = {
  id: string
  setId: string
  setName: string
  description: string | null
  enabled: boolean
  tenantId: string
  organizationId: string
  createdBy: string | null
  updatedBy: string | null
  createdAt: string
  updatedAt: string
}

type RuleSetsResponse = {
  items: RuleSet[]
  total: number
  totalPages: number
  totalIsCapped?: boolean
}

export default function RuleSetsListPage() {
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(20)
  const t = useT()
  const chrome = useBackendChromePolicy()
  const canManage = chrome.state === 'ready' && hasFeature(chrome.features ?? [], 'business_rules.manage_sets')
  const orgScopeVersion = useOrganizationScopeVersion()
  const mutateRecord = useRuleListMutation('sets', orgScopeVersion, canManage)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})

  React.useEffect(() => { setPage(1) }, [orgScopeVersion])

  const { data: collection, isLoading, error } = useQuery({
    queryKey: ['business-rules', 'sets', orgScopeVersion, filterValues, page],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams()
      params.set('page', page.toString())
      params.set('pageSize', pageSize.toString())
      params.set('sortField', 'setName')
      params.set('sortDir', 'asc')

      if (filterValues.enabled) params.set('enabled', filterValues.enabled as string)
      if (filterValues.search) params.set('search', filterValues.search as string)
      if (typeof filterValues.setId === 'string' && filterValues.setId.trim()) params.set('setId', filterValues.setId.trim())

      return readApiResultOrThrow<RuleSetsResponse>(
        '/api/business_rules/sets?' + params.toString(),
        { signal },
        { errorMessage: t('business_rules.sets.messages.loadFailed') },
      )
    },
  })
  const data = collection?.items ?? []
  const total = collection?.total ?? 0
  const totalPages = collection?.totalPages || 1
  const totalIsCapped = collection?.totalIsCapped === true

  const handleDelete = async (id: string, setName: string) => {
    if (!canManage) return
    const confirmed = await confirm({
      title: t('business_rules.sets.confirm.delete', { name: setName }),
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
      placeholder: t('business_rules.sets.filters.searchPlaceholder'),
    },
    {
      id: 'setId',
      type: 'text',
      label: t('business_rules.sets.fields.setId'),
    },
    {
      id: 'enabled',
      type: 'select',
      label: t('business_rules.filters.status'),
      options: [
        { value: '', label: t('common.all') },
        { value: 'true', label: t('common.enabled') },
        { value: 'false', label: t('common.disabled') },
      ],
    },
  ]

  const columns: ColumnDef<RuleSet>[] = [
    {
      id: 'setId',
      header: t('business_rules.sets.fields.setId'),
      accessorKey: 'setId',
      cell: ({ row }) => canManage ? (
        <Link
          href={`/backend/sets/${row.original.id}`}
          className="font-mono text-sm text-primary hover:underline"
        >
          {row.original.setId}
        </Link>
      ) : (
        <span className="font-mono text-sm">{row.original.setId}</span>
      ),
    },
    {
      id: 'setName',
      header: t('business_rules.sets.fields.setName'),
      accessorKey: 'setName',
      cell: ({ row }) => (
        <div>
          <div className="font-medium">{row.original.setName}</div>
          {row.original.description && (
            <div className="text-xs text-muted-foreground mt-0.5 line-clamp-1">
              {row.original.description}
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'enabled',
      header: t('business_rules.sets.fields.enabled'),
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
          title={t('business_rules.sets.actions.toggleEnabled')}
        >
          {row.original.enabled ? t('common.yes') : t('common.no')}
        </Button>
      ) : (
        <BooleanIcon value={row.original.enabled} trueLabel={t('common.yes')} falseLabel={t('common.no')} />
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
              href: `/backend/sets/${row.original.id}`,
            },
            {
              id: row.original.enabled ? 'disable' : 'enable',
              label: row.original.enabled ? t('common.disable') : t('common.enable'),
              onSelect: () => handleToggleEnabled(row.original.id, row.original.enabled),
            },
            {
              id: 'delete',
              label: t('common.delete'),
              onSelect: () => handleDelete(row.original.id, row.original.setName),
              destructive: true,
            },
          ]}
        />
      ),
    })
  }

  return (
    <Page>
      <PageBody>
        <DataTable
          title={t('business_rules.sets.list.title')}
          titleHeadingLevel={1}
          disableRowClick={!canManage}
          actions={canManage ? (
            <Button asChild>
              <Link href="/backend/sets/create">
                {t('business_rules.sets.actions.create')}
              </Link>
            </Button>
          ) : undefined}
          columns={columns}
          data={data}
          filters={filters}
          filterValues={filterValues}
          onFiltersApply={handleFiltersApply}
          onFiltersClear={handleFiltersClear}
          isLoading={isLoading}
          error={error ? t('business_rules.sets.messages.loadFailed') : undefined}
          emptyState={(
            <ListEmptyState
              entityName={t('business_rules.sets.list.title')}
              createHref={canManage ? '/backend/sets/create' : undefined}
              createLabel={t('business_rules.sets.actions.create')}
            />
          )}
          pagination={{ page, pageSize, total, totalPages, totalIsCapped, onPageChange: setPage }}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
