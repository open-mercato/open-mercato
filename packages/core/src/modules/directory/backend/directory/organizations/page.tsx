"use client"
import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/core/modules/directory/extension-points'
import Link from 'next/link'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import type { FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { BooleanIcon } from '@open-mercato/ui/backend/ValueIcons'
import { Button } from '@open-mercato/ui/primitives/button'
import { apiCall, apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'

type OrganizationRow = {
  id: string
  name: string
  tenantId: string
  tenantName?: string | null
  parentId: string | null
  parentName: string | null
  depth: number
  rootId: string
  treePath: string
  pathLabel: string
  ancestorIds: string[]
  childIds: string[]
  descendantIds: string[]
  childrenCount: number
  descendantsCount: number
  isActive: boolean
  updatedAt?: string | null
}

type OrganizationsResponse = {
  items: OrganizationRow[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  totalIsCapped?: boolean
  isSuperAdmin?: boolean
}

const TREE_BASE_INDENT = 18
const TREE_STEP_INDENT = 14

function formatTreeLabel(name: string, depth: number): string {
  if (depth <= 0) return name
  return `${'\u00A0'.repeat(Math.max(0, (depth - 1) * 2))}↳ ${name}`
}

function computeIndent(depth: number): number {
  if (depth <= 0) return 0
  return TREE_BASE_INDENT + (depth - 1) * TREE_STEP_INDENT
}

export default function DirectoryOrganizationsPage() {
  const queryClient = useQueryClient()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [page, setPage] = React.useState(1)
  const [status, setStatus] = React.useState<string>('all')
  const [search, setSearch] = useUrlSearchState()
  const [canManage, setCanManage] = React.useState(false)
  const scopeVersion = useOrganizationScopeVersion()
  const t = useT()

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const call = await apiCall<{ granted?: string[]; ok?: boolean }>('/api/auth/feature-check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ features: ['directory.organizations.manage'] }),
        })
        if (!cancelled) {
          const granted = Array.isArray(call.result?.granted) ? call.result?.granted : []
          setCanManage(call.result?.ok === true || granted.includes('directory.organizations.manage'))
        }
      } catch {
        if (!cancelled) setCanManage(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [])

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams()
    params.set('view', 'manage')
    params.set('page', String(page))
    params.set('pageSize', '50')
    params.set('status', status)
    if (status !== 'active') params.set('includeInactive', 'true')
    if (search) params.set('search', search)
    return params.toString()
  }, [page, status, search])

  const { data, isLoading, isError, isFetching, refetch } = useQuery<OrganizationsResponse>({
    queryKey: ['directory-organizations', queryParams, scopeVersion],
    queryFn: async () => {
      return readApiResultOrThrow<OrganizationsResponse>(
        `/api/directory/organizations?${queryParams}`,
        undefined,
        { errorMessage: t('directory.organizations.list.error.load', 'Failed to load organizations') },
      )
    },
  })

  const rows = data?.items ?? []
  const isSuperAdmin = data?.isSuperAdmin ?? false
  const columns = React.useMemo<ColumnDef<OrganizationRow>[]>(() => {
    const base: ColumnDef<OrganizationRow>[] = [
      {
        accessorKey: 'name',
        header: t('directory.organizations.list.columns.organization', 'Organization'),
        cell: ({ row }) => {
          const depth = row.original.depth ?? 0
          return (
            <div className="flex items-center text-sm font-medium leading-none text-foreground">
              <span
                style={{ marginLeft: computeIndent(depth), whiteSpace: 'pre' }}
              >
                {formatTreeLabel(row.original.name, depth)}
              </span>
            </div>
          )
        },
        meta: { priority: 1 },
      },
      {
        accessorKey: 'pathLabel',
        header: t('directory.organizations.list.columns.path', 'Path'),
        meta: { priority: 3 },
        cell: ({ getValue }) => {
          const value = getValue<string>()
          return <span className="text-xs text-muted-foreground">{value}</span>
        },
      },
      {
        accessorKey: 'parentName',
        header: t('directory.organizations.list.columns.parent', 'Parent'),
        meta: { priority: 4 },
        cell: ({ getValue }) => getValue<string>() || t('directory.organizations.common.none', '—'),
      },
      {
        accessorKey: 'childrenCount',
        header: t('directory.organizations.list.columns.children', 'Children'),
        meta: { priority: 5 },
      },
      {
        accessorKey: 'isActive',
        header: t('directory.organizations.list.columns.active', 'Active'),
        enableSorting: false,
        meta: { priority: 2 },
        cell: ({ getValue }) => <BooleanIcon value={Boolean(getValue())} />, 
      },
    ]
    if (isSuperAdmin) {
      base.splice(1, 0, {
        accessorKey: 'tenantName',
        header: t('directory.organizations.list.columns.tenant', 'Tenant'),
        meta: { priority: 2 },
        cell: ({ row }) => {
          const value = row.original.tenantName ?? row.original.tenantId
          return <span className="text-xs text-muted-foreground">{value}</span>
        },
      })
    }
    return base
  }, [isSuperAdmin, t])
  const total = data?.total ?? 0
  const totalPages = data?.totalPages ?? 0
  const totalIsCapped = data?.totalIsCapped === true

  const deleteMutationContextId = 'directory-organizations-list:single-delete'
  const { runMutation: runDeleteMutation, retryLastMutation: retryDeleteMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    operation: 'delete'
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: deleteMutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const handleDelete = React.useCallback(async (org: OrganizationRow) => {
    const confirmLabel = t('directory.organizations.list.confirmDelete', 'Archive organization "{{name}}"?', { name: org.name })
    const confirmed = await confirm({
      title: t('directory.organizations.list.actions.delete', 'Delete'),
      text: confirmLabel,
      variant: 'destructive',
    })
    if (!confirmed) return

    try {
      await runDeleteMutation({
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(org.updatedAt),
          () => apiCallOrThrow(
            `/api/directory/organizations?id=${encodeURIComponent(org.id)}`,
            { method: 'DELETE' },
            { errorMessage: t('directory.organizations.list.error.delete', 'Failed to delete organization') },
          ),
        ),
        context: {
          formId: `${deleteMutationContextId}:${org.id}`,
          resourceKind: 'directory.organization',
          resourceId: org.id,
          operation: 'delete',
          retryLastMutation: retryDeleteMutation,
        },
      })
      await queryClient.invalidateQueries({ queryKey: ['directory-organizations'] })
      flash(t('directory.organizations.flash.deleted', 'Organization deleted'), 'success')
    } catch (err: unknown) {
      // A stale delete surfaces the unified conflict bar (via the guarded
      // mutation) — skip the generic error flash to avoid a double message.
      if (surfaceRecordConflict(err, t)) {
        await queryClient.invalidateQueries({ queryKey: ['directory-organizations'] })
        return
      }
      const fallback = t('directory.organizations.list.error.delete', 'Failed to delete organization')
      const message = err instanceof Error ? err.message : fallback
      flash(message, 'error')
    }
  }, [confirm, deleteMutationContextId, queryClient, retryDeleteMutation, runDeleteMutation, t])

  return (
    <Page>
      <PageBody>
        <DataTable
        title={t('directory.organizations.list.title', 'Organizations')}
        titleHeadingLevel={1}
          actions={canManage ? (
            <Button asChild>
              <Link href="/backend/directory/organizations/create">
                {t('directory.organizations.list.actions.create', 'Create')}
              </Link>
            </Button>
          ) : undefined}
          columns={columns}
          data={rows}
          searchValue={search}
          searchPlaceholder={t('directory.organizations.list.searchPlaceholder', 'Search organizations')}
          onSearchChange={(value) => { setSearch(value); setPage(1) }}
          filters={[
            {
              id: 'status',
              label: t('directory.organizations.list.filters.status', 'Status'),
              type: 'select',
              options: [
                { value: 'all', label: t('directory.organizations.list.filters.all', 'All') },
                { value: 'active', label: t('directory.organizations.list.filters.active', 'Active') },
                { value: 'inactive', label: t('directory.organizations.list.filters.inactive', 'Inactive') },
              ],
            },
          ]}
          filterValues={status === 'all' ? {} : { status }}
          onFiltersApply={(vals: FilterValues) => {
            const nextStatus = (vals.status as string) || 'all'
            setStatus(nextStatus)
            setPage(1)
          }}
          onFiltersClear={() => {
            setStatus('all')
            setPage(1)
          }}
          sortable={false}
          perspective={{ tableId: extensionPoints.hosts.organizationsTable.tableId }}
          rowActions={(row) => (
            canManage ? (
              <RowActions
                items={[
                  { id: 'edit', label: t('directory.organizations.list.actions.edit', 'Edit'), href: `/backend/directory/organizations/${row.id}/edit` },
                  { id: 'delete', label: t('directory.organizations.list.actions.delete', 'Delete'), destructive: true, onSelect: () => handleDelete(row) },
                ]}
              />
            ) : null
          )}
          emptyState={(
            <ListEmptyState
              entityName={t('directory.organizations.list.title', 'Organizations')}
              createHref="/backend/directory/organizations/create"
              createLabel={t('directory.organizations.list.actions.create', 'Create')}
            />
          )}
          pagination={{ page, pageSize: 50, total, totalPages, totalIsCapped, onPageChange: setPage }}
          error={isError ? t('directory.organizations.list.error.load', 'Failed to load organizations') : null}
          isLoading={isLoading}
          refreshButton={isError ? {
            onRefresh: () => { void refetch() },
            label: t('directory.organizations.list.actions.retry', 'Retry'),
            isRefreshing: isFetching,
          } : undefined}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
