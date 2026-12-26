"use client"

import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/core/modules/resources/extension-points'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { markdownToPlainText } from '@open-mercato/ui/backend/markdown/markdownToPlainText'
import { DataTable, withDataTableNamespaces } from '@open-mercato/ui/backend/DataTable'
import { Button } from '@open-mercato/ui/primitives/button'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { useResourcePermissions } from '../../../components/useResourcePermissions'
import { buildCrudExportUrl, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { renderDictionaryColor, renderDictionaryIcon } from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { Package } from 'lucide-react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDateTime } from '@open-mercato/shared/lib/time'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('resources').child({ component: 'resource-types-page' })

const PAGE_SIZE = 50
const DESCRIPTION_CLASSNAME = 'line-clamp-3 whitespace-pre-line text-sm text-foreground'
const SUBTEXT_CLASSNAME = 'line-clamp-2 text-xs text-muted-foreground'
const RESOURCE_TYPES_MUTATION_CONTEXT_ID = 'resources.resource-types.list'

type ResourceTypeRow = {
  id: string
  name: string
  description: string | null
  appearanceIcon: string | null
  appearanceColor: string | null
  updatedAt: string | null
  resourceCount: number
}

type ResourceTypesResponse = {
  items?: Array<Record<string, unknown>>
  total?: number
  totalPages?: number
  totalIsCapped?: boolean
}

type ResourceTypesMutationContext = {
  formId: string
  resourceKind: string
  resourceId?: string
  retryLastMutation: () => Promise<boolean>
}

export default function ResourcesResourceTypesPage() {
  const translate = useT()
  const { canManage } = useResourcePermissions()
  const dictionariesEnabled = useModuleEnabled('dictionaries')
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const [rows, setRows] = React.useState<ResourceTypeRow[]>([])
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'name', desc: false }])
  const [search, setSearch] = useUrlSearchState()
  const [isLoading, setIsLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)
  const { runMutation, retryLastMutation } = useGuardedMutation<ResourceTypesMutationContext>({
    contextId: RESOURCE_TYPES_MUTATION_CONTEXT_ID,
    blockedMessage: translate('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const runResourceTypeMutation = React.useCallback(
    async <T,>(
      operation: () => Promise<T>,
      mutationPayload: Record<string, unknown>,
      resourceId?: string,
    ): Promise<T> => runMutation({
      operation,
      mutationPayload,
      context: {
        formId: RESOURCE_TYPES_MUTATION_CONTEXT_ID,
        resourceKind: 'resources.resourceType',
        resourceId,
        retryLastMutation,
      },
    }),
    [retryLastMutation, runMutation],
  )

  const translations = React.useMemo(() => ({
    title: translate('resources.resourceTypes.page.title', 'Resource types'),
    description: translate('resources.resourceTypes.page.description', 'Organize shared resources by category.'),
    table: {
      name: translate('resources.resourceTypes.table.name', 'Name'),
      description: translate('resources.resourceTypes.table.description', 'Description'),
      appearance: translate('resources.resourceTypes.table.appearance', 'Appearance'),
      resources: translate('resources.resourceTypes.table.resources', 'Resources'),
      updatedAt: translate('resources.resourceTypes.table.updatedAt', 'Updated'),
      empty: translate('resources.resourceTypes.table.empty', 'No resource types yet.'),
      search: translate('resources.resourceTypes.table.search', 'Search resource types…'),
    },
    actions: {
      add: translate('resources.resourceTypes.actions.add', 'Add resource type'),
      edit: translate('resources.resourceTypes.actions.edit', 'Edit'),
      delete: translate('resources.resourceTypes.actions.delete', 'Delete'),
      deleteConfirm: translate('resources.resourceTypes.actions.deleteConfirm', 'Delete resource type "{{name}}"?'),
      showResources: translate('resources.resourceTypes.actions.showResources', 'Show resources ({{count}})'),
      refresh: translate('resources.resourceTypes.actions.refresh', 'Refresh'),
    },
    form: {
      createTitle: translate('resources.resourceTypes.form.createTitle', 'Add resource type'),
      editTitle: translate('resources.resourceTypes.form.editTitle', 'Edit resource type'),
      name: translate('resources.resourceTypes.form.name', 'Name'),
      description: translate('resources.resourceTypes.form.description', 'Description'),
      save: translate('resources.resourceTypes.form.save', 'Save'),
      cancel: translate('resources.resourceTypes.form.cancel', 'Cancel'),
    },
    messages: {
      saved: translate('resources.resourceTypes.messages.saved', 'Resource type saved.'),
      deleted: translate('resources.resourceTypes.messages.deleted', 'Resource type deleted.'),
    },
    errors: {
      load: translate('resources.resourceTypes.errors.load', 'Failed to load resource types.'),
      save: translate('resources.resourceTypes.errors.save', 'Failed to save resource type.'),
      delete: translate('resources.resourceTypes.errors.delete', 'Failed to delete resource type.'),
      deleteAssigned: translate('resources.resourceTypes.errors.deleteAssigned', 'Resource type has assigned resources.'),
    },
  }), [translate])

  const columns = React.useMemo<ColumnDef<ResourceTypeRow>[]>(() => [
    {
      accessorKey: 'name',
      header: translations.table.name,
      meta: { priority: 1, sticky: true },
      cell: ({ row }) => (
        <div className="flex flex-col">
          <span className="font-medium">{row.original.name}</span>
          {row.original.description ? (
            <span className={SUBTEXT_CLASSNAME}>
              {markdownToPlainText(row.original.description)}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      accessorKey: 'appearance',
      enableSorting: false,
      header: translations.table.appearance,
      meta: { priority: 2 },
      cell: ({ row }) => {
        const icon = row.original.appearanceIcon
        const color = row.original.appearanceColor
        if (dictionariesEnabled === false || (!icon && !color)) {
          return <span className="text-xs text-muted-foreground">—</span>
        }
        return (
          <div className="flex items-center gap-2">
            {color ? renderDictionaryColor(color) : null}
            {icon ? renderDictionaryIcon(icon) : null}
          </div>
        )
      },
    },
    {
      accessorKey: 'resourceCount',
      enableSorting: false,
      header: translations.table.resources,
      meta: { priority: 3 },
      cell: ({ row }) => (
        <Link
          className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
          href={`/backend/resources/resources?resourceTypeId=${encodeURIComponent(row.original.id)}`}
          onClick={(event) => event.stopPropagation()}
        >
          <Package className="h-4 w-4" aria-hidden />
          {translations.actions.showResources.replace('{{count}}', String(row.original.resourceCount))}
        </Link>
      ),
    },
    {
      accessorKey: 'description',
      header: translations.table.description,
      meta: { priority: 5 },
      cell: ({ row }) => row.original.description ? (
        <span className={DESCRIPTION_CLASSNAME}>
          {markdownToPlainText(row.original.description)}
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">—</span>
      ),
    },
    {
      accessorKey: 'updatedAt',
      header: translations.table.updatedAt,
      meta: { priority: 4 },
      cell: ({ row }) => row.original.updatedAt
        ? <span className="text-xs text-muted-foreground">{formatDateTime(row.original.updatedAt)}</span>
        : <span className="text-xs text-muted-foreground">—</span>,
    },
  ], [
    dictionariesEnabled,
    translations.actions.showResources,
    translations.table.appearance,
    translations.table.description,
    translations.table.name,
    translations.table.resources,
    translations.table.updatedAt,
  ])

  const loadResourceTypes = React.useCallback(async () => {
    setIsLoading(true)
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(PAGE_SIZE),
        withResourceCounts: 'true',
      })
      const sort = sorting[0]
      if (sort?.id) {
        params.set('sortField', sort.id)
        params.set('sortDir', sort.desc ? 'desc' : 'asc')
      }
      if (search.trim()) {
        params.set('search', search.trim())
      }
      const payload = await readApiResultOrThrow<ResourceTypesResponse>(
        `/api/resources/resource-types?${params.toString()}`,
        undefined,
        { errorMessage: translations.errors.load, fallback: { items: [], total: 0, totalPages: 1 } },
      )
      const items = Array.isArray(payload.items) ? payload.items : []
      setRows(items.map(mapApiResourceType))
      setTotal(typeof payload.total === 'number' ? payload.total : items.length)
      setTotalPages(typeof payload.totalPages === 'number' ? payload.totalPages : Math.max(1, Math.ceil(items.length / PAGE_SIZE)))
      setTotalIsCapped(payload?.totalIsCapped === true)
    } catch (error) {
      reportTelemetryError(error, { module: 'resources', code: 'resources.types_list_failed' })
      logger.error('Failed to list resource types', { err: error })
      flash(translations.errors.load, 'error')
    } finally {
      setIsLoading(false)
    }
  }, [page, search, sorting, translations.errors.load])

  React.useEffect(() => {
    void loadResourceTypes()
  }, [loadResourceTypes, scopeVersion, reloadToken])

  const handleSearchChange = React.useCallback((value: string) => {
    setSearch(value)
    setPage(1)
  }, [setSearch])

  const handleRefresh = React.useCallback(() => {
    setReloadToken((token) => token + 1)
  }, [])

  const handleDelete = React.useCallback(async (entry: ResourceTypeRow) => {
    if (entry.resourceCount > 0) {
      flash(translations.errors.deleteAssigned, 'error')
      return
    }
    const message = translations.actions.deleteConfirm.replace('{{name}}', entry.name)
    const confirmed = await confirm({
      title: message,
      variant: 'destructive',
    })
    if (!confirmed) return
    try {
      const headers = buildOptimisticLockHeader(entry.updatedAt)
      await runResourceTypeMutation(
        () => withScopedApiRequestHeaders(headers, () => (
          deleteCrud('resources/resource-types', entry.id, { errorMessage: translations.errors.delete })
        )),
        { operation: 'deleteResourceType', id: entry.id, updatedAt: entry.updatedAt ?? null },
        entry.id,
      )
      flash(translations.messages.deleted, 'success')
      handleRefresh()
    } catch (error) {
      if (surfaceRecordConflict(error, translate)) return
      reportTelemetryError(error, { module: 'resources', code: 'resources.types_delete_failed' })
      logger.error('Failed to delete resource type', { err: error })
      flash(normalizeCrudServerError(error).message ?? translations.errors.delete, 'error')
    }
  }, [confirm, handleRefresh, runResourceTypeMutation, translate, translations.actions.deleteConfirm, translations.errors.delete, translations.errors.deleteAssigned, translations.messages.deleted])

  return (
    <Page>
      <PageBody>
        <DataTable<ResourceTypeRow>
          title={translations.title}
          titleHeadingLevel={1}
          data={rows}
          columns={columns}
          isLoading={isLoading}
          searchValue={search}
          onSearchChange={handleSearchChange}
          searchPlaceholder={translations.table.search}
          emptyState={<ListEmptyState title={translations.table.empty} />}
          exporter={{
            view: { getUrl: (format) => buildCrudExportUrl('resources/resource-types', {
              page, pageSize: PAGE_SIZE, search, sortField: sorting[0]?.id,
              sortDir: sorting[0]?.desc ? 'desc' : 'asc', exportScope: 'view',
            }, format) },
            full: { getUrl: (format) => buildCrudExportUrl('resources/resource-types', { exportScope: 'full', all: 'true' }, format) },
          }}
          actions={canManage ? (
            <Button asChild size="sm">
              <Link href="/backend/resources/resource-types/create">
                {translations.actions.add}
              </Link>
            </Button>
          ) : null}
          refreshButton={{
            label: translations.actions.refresh,
            onRefresh: handleRefresh,
            isRefreshing: isLoading,
          }}
          sortable
          sorting={sorting}
          onSortingChange={setSorting}
          pagination={{ page, pageSize: PAGE_SIZE, total, totalPages, totalIsCapped, onPageChange: setPage }}
          rowActions={canManage ? (row) => (
            <RowActions
              items={[
                { id: 'edit', label: translations.actions.edit, href: `/backend/resources/resource-types/${row.id}/edit` },
                ...(row.resourceCount > 0
                  ? []
                  : [{ id: 'delete', label: translations.actions.delete, destructive: true, onSelect: () => handleDelete(row) }]),
              ]}
            />
          ) : undefined}
          onRowClick={canManage ? (row) => router.push(`/backend/resources/resource-types/${row.id}/edit`) : undefined}
          perspective={{ tableId: extensionPoints.hosts.resourceTypesTable.tableId }}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}

function mapApiResourceType(item: Record<string, unknown>): ResourceTypeRow {
  const id = typeof item.id === 'string' ? item.id : ''
  const name = typeof item.name === 'string' && item.name.length ? item.name : id
  const description = typeof item.description === 'string' && item.description.length
    ? item.description
    : typeof item.description === 'string'
      ? item.description
      : null
  const appearanceIcon = typeof item.appearanceIcon === 'string'
    ? item.appearanceIcon
    : typeof item.appearance_icon === 'string'
      ? item.appearance_icon
      : null
  const appearanceColor = typeof item.appearanceColor === 'string'
    ? item.appearanceColor
    : typeof item.appearance_color === 'string'
      ? item.appearance_color
      : null
  const updatedAt = typeof item.updatedAt === 'string'
    ? item.updatedAt
    : typeof item.updated_at === 'string'
      ? item.updated_at
      : null
  const resourceCount = typeof item.resourceCount === 'number'
    ? item.resourceCount
    : typeof item.resource_count === 'number'
      ? item.resource_count
      : 0
  return withDataTableNamespaces({ id, name, description, appearanceIcon, appearanceColor, updatedAt, resourceCount }, item)
}
