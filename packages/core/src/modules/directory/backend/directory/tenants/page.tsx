"use client"
import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/core/modules/directory/extension-points'
import Link from 'next/link'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { BooleanIcon } from '@open-mercato/ui/backend/ValueIcons'
import type { FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Button } from '@open-mercato/ui/primitives/button'
import { apiCall, apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'

type TenantRow = {
  id: string
  name: string
  isActive: boolean
  createdAt: string | null
  updatedAt: string | null
}

type TenantsResponse = {
  items: TenantRow[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  totalIsCapped?: boolean
}


export default function DirectoryTenantsPage() {
  const queryClient = useQueryClient()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'name', desc: false }])
  const [page, setPage] = React.useState(1)
  const [search, setSearch] = useUrlSearchState()
  const [filters, setFilters] = React.useState<FilterValues>({})
  const [canManage, setCanManage] = React.useState(false)
  const scopeVersion = useOrganizationScopeVersion()
  const t = useT()
  const columns = React.useMemo<ColumnDef<TenantRow>[]>(() => [
    { accessorKey: 'name', header: t('directory.tenants.list.columns.tenant', 'Tenant'), meta: { priority: 1 } },
    {
      accessorKey: 'isActive',
      header: t('directory.tenants.list.columns.active', 'Active'),
      enableSorting: false,
      meta: { priority: 2 },
      cell: ({ getValue }) => <BooleanIcon value={Boolean(getValue())} />,
    },
    {
      accessorKey: 'createdAt',
      header: t('directory.tenants.list.columns.created', 'Created'),
      meta: { priority: 3 },
      cell: ({ getValue }) => {
        const timestamp = getValue() as string | null
        if (!timestamp) return <span className="text-xs text-muted-foreground">—</span>
        const date = new Date(timestamp)
        if (Number.isNaN(date.getTime())) return <span className="text-xs text-muted-foreground">—</span>
        return <span>{date.toLocaleString()}</span>
      },
    },
  ], [t])

  React.useEffect(() => {
    let cancelled = false
    async function loadFeature() {
      try {
        const call = await apiCall<{ ok?: boolean; granted?: string[] }>('/api/auth/feature-check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ features: ['directory.tenants.manage'] }),
        })
        if (!cancelled) {
          const granted = Array.isArray(call.result?.granted) ? call.result!.granted! : []
          setCanManage(call.result?.ok === true || granted.includes('directory.tenants.manage'))
        }
      } catch {
        if (!cancelled) setCanManage(false)
      }
    }
    loadFeature()
    return () => { cancelled = true }
  }, [])

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams()
    params.set('page', String(page))
    params.set('pageSize', '20')
    if (sorting.length > 0) {
      params.set('sortField', sorting[0]?.id || 'name')
      params.set('sortDir', sorting[0]?.desc ? 'desc' : 'asc')
    }
    if (search) params.set('search', search)
    if (filters.active !== undefined && filters.active !== '') params.set('isActive', String(filters.active))
    return params.toString()
  }, [page, sorting, search, filters])

  const { data, isLoading, isError } = useQuery({
    queryKey: ['directory-tenants', queryParams, scopeVersion],
    queryFn: async (): Promise<TenantsResponse> => {
      return readApiResultOrThrow<TenantsResponse>(
        `/api/directory/tenants?${queryParams}`,
        undefined,
        { errorMessage: t('directory.tenants.list.error.load', 'Failed to load tenants') },
      )
    },
  })

  const rows = data?.items ?? []
  const total = data?.total ?? 0
  const totalPages = data?.totalPages ?? 0
  const totalIsCapped = data?.totalIsCapped === true

  const deleteMutationContextId = 'directory-tenants-list:single-delete'
  const { runMutation: runDeleteMutation, retryLastMutation: retryDeleteMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: deleteMutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const handleDelete = React.useCallback(async (tenant: TenantRow) => {
    const confirmMessage = t('directory.tenants.list.confirmDelete', 'Delete tenant "{{name}}"? This will archive it.').replace('{{name}}', tenant.name)
    const confirmed = await confirm({
      title: t('common.delete', 'Delete'),
      text: confirmMessage,
      variant: 'destructive',
    })
    if (!confirmed) return

    try {
      await runDeleteMutation({
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(tenant.updatedAt),
          () => apiCallOrThrow(
            `/api/directory/tenants?id=${encodeURIComponent(tenant.id)}`,
            { method: 'DELETE' },
            { errorMessage: t('directory.tenants.list.error.delete', 'Failed to delete tenant') },
          ),
        ),
        context: {
          formId: deleteMutationContextId,
          resourceKind: 'directory.tenant',
          resourceId: tenant.id,
          retryLastMutation: retryDeleteMutation,
        },
      })
      await queryClient.invalidateQueries({ queryKey: ['directory-tenants'] })
      flash(t('directory.tenants.list.success.delete', 'Tenant deleted'), 'success')
    } catch (err: unknown) {
      // A stale delete surfaces the unified conflict bar (via the guarded
      // mutation) — skip the generic error flash to avoid a double message.
      if (surfaceRecordConflict(err, t)) {
        await queryClient.invalidateQueries({ queryKey: ['directory-tenants'] })
        return
      }
      const message = err instanceof Error ? err.message : t('directory.tenants.list.error.delete', 'Failed to delete tenant')
      flash(message, 'error')
    }
  }, [confirm, deleteMutationContextId, queryClient, retryDeleteMutation, runDeleteMutation, t])

  return (
    <Page>
      <PageBody>
        <DataTable
        title={t('directory.tenants.list.title', 'Tenants')}
        titleHeadingLevel={1}
          actions={canManage ? (
            <Button asChild>
              <Link href="/backend/directory/tenants/create">{t('directory.tenants.list.actions.create', 'Create')}</Link>
            </Button>
          ) : undefined}
          columns={columns}
          data={rows}
          searchValue={search}
          onSearchChange={(value) => { setSearch(value); setPage(1) }}
          filters={[{ id: 'active', label: t('directory.tenants.list.filters.status', 'Status'), type: 'select', options: [
            { value: 'true', label: t('directory.tenants.list.filters.active', 'Active') },
            { value: 'false', label: t('directory.tenants.list.filters.inactive', 'Inactive') },
          ] }]}
          filterValues={filters}
          onFiltersApply={(vals) => { setFilters(vals); setPage(1) }}
          onFiltersClear={() => { setFilters({}); setPage(1) }}
          sortable
          sorting={sorting}
          onSortingChange={(state) => { setSorting(state); setPage(1) }}
          perspective={{ tableId: extensionPoints.hosts.tenantsTable.tableId }}
          rowActions={(row) => (
            canManage ? (
              <RowActions
                items={[
                  { id: 'edit', label: t('common.edit', 'Edit'), href: `/backend/directory/tenants/${row.id}/edit` },
                  { id: 'delete', label: t('common.delete', 'Delete'), destructive: true, onSelect: () => handleDelete(row) },
                ]}
              />
            ) : null
          )}
          emptyState={(
            <ListEmptyState
              entityName={t('directory.tenants.list.title', 'Tenants')}
              createHref="/backend/directory/tenants/create"
              createLabel={t('directory.tenants.list.actions.create', 'Create')}
            />
          )}
          pagination={{ page, pageSize: 20, total, totalPages, totalIsCapped, onPageChange: setPage }}
          error={isError ? t('directory.tenants.list.error.load', 'Failed to load tenants') : null}
          isLoading={isLoading}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
