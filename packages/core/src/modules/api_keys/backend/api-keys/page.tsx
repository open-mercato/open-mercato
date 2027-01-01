"use client"
import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/core/modules/api_keys/extension-points'
import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Button } from '@open-mercato/ui/primitives/button'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatApiKeyExpiry } from '@open-mercato/core/modules/api_keys/lib/expiryDisplay'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'

type RoleSummary = { id: string; name: string | null }

type Row = {
  id: string
  name: string
  description: string | null
  keyPrefix: string
  organizationId: string | null
  organizationName: string | null
  createdAt: string
  lastUsedAt: string | null
  expiresAt: string | null
  roles: RoleSummary[]
  updatedAt?: string | null
}

type ResponsePayload = {
  items: Row[]
  total: number
  page: number
  totalPages: number
  totalIsCapped?: boolean
}

function formatDate(value: string | null, t: (key: string, params?: Record<string, string | number>) => string) {
  if (!value) return t('api_keys.list.noDate')
  try {
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return t('api_keys.list.noDate')
    return date.toLocaleString()
  } catch {
    return t('api_keys.list.noDate')
  }
}

export default function ApiKeysListPage() {
  const [page, setPage] = React.useState(1)
  const [search, setSearch] = useUrlSearchState()
  const [reloadToken, setReloadToken] = React.useState(0)
  const scopeVersion = useOrganizationScopeVersion()
  const t = useT()
  const locale = useLocale()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const query = React.useMemo(() => ({ page, search, scopeVersion, reloadToken }), [page, search, scopeVersion, reloadToken])
  const [result, setResult] = React.useState<{ query: typeof query; data?: ResponsePayload; error?: string }>()
  const current = result?.query === query ? result : undefined
  const { items = [], total = 0, totalPages = 1, totalIsCapped = false } = current?.data ?? {}
  const reload = React.useCallback(() => setReloadToken((token) => token + 1), [])
  const contextId = 'api-keys-list:single-delete'
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId,
    blockedMessage: t('ui.forms.flash.saveBlocked'),
  })

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const params = new URLSearchParams()
        params.set('page', String(query.page))
        params.set('pageSize', '20')
        if (query.search) params.set('search', query.search)
        const call = await apiCall<ResponsePayload & { error?: string }>(
          `/api/api_keys/keys?${params.toString()}`,
          undefined,
          { fallback: null },
        )
        if (cancelled) return
        if (!call.ok || !call.result || !Array.isArray(call.result.items)) {
          const message = typeof call.result?.error === 'string' && call.result.error || t('api_keys.list.error.loadFailed')
          setResult({ query, error: message })
          flash(message, 'error')
          return
        }
        setResult({ query, data: call.result })
      } catch {
        if (!cancelled) {
          const message = t('api_keys.list.error.loadFailed')
          setResult({ query, error: message })
          flash(message, 'error')
        }
      }
    }
    load()
    return () => { cancelled = true }
  }, [query, t])

  const handleDelete = React.useCallback(async (row: Row) => {
    const confirmed = await confirm({
      title: t('api_keys.list.confirmDelete', { name: row.name }),
      variant: 'destructive',
    })
    if (!confirmed) return
    try {
      await runMutation({
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(row.updatedAt),
          () => apiCallOrThrow(
            `/api/api_keys/keys?id=${encodeURIComponent(row.id)}`,
            { method: 'DELETE' },
            { errorMessage: t('api_keys.list.error.deleteFailed') },
          ),
        ),
        context: { formId: contextId, resourceKind: 'api_keys.key', resourceId: row.id, retryLastMutation },
        onSuccess: () => {
          flash(t('api_keys.list.success.deleted'), 'success')
          reload()
        },
      })
    } catch (error) {
      if (surfaceRecordConflict(error, t, { onRefresh: reload })) return
      const message = error instanceof Error ? error.message : t('api_keys.list.error.deleteFailed')
      flash(message, 'error')
    }
  }, [confirm, reload, retryLastMutation, runMutation, t])

  const columns = React.useMemo<ColumnDef<Row>[]>(() => [
    { accessorKey: 'name', header: t('api_keys.list.columns.name') },
    {
      accessorKey: 'keyPrefix',
      header: t('api_keys.list.columns.key'),
      cell: ({ row }) => <code className="text-xs">{row.original.keyPrefix}…</code>,
    },
    {
      accessorKey: 'organizationName',
      header: t('api_keys.list.columns.organization'),
      cell: ({ row }) => row.original.organizationName || t('api_keys.list.noDate'),
    },
    {
      accessorKey: 'roles',
      header: t('api_keys.list.columns.roles'),
      cell: ({ row }) => (
        <div className="flex flex-wrap gap-1">
          {row.original.roles.length === 0 && <span className="text-muted-foreground text-xs">{t('api_keys.list.noRoles')}</span>}
          {row.original.roles.map((role) => (
            <span
              key={role.id}
              className="inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium"
            >
              {role.name || role.id}
            </span>
          ))}
        </div>
      ),
    },
    {
      accessorKey: 'lastUsedAt',
      header: t('api_keys.list.columns.lastUsed'),
      cell: ({ row }) => formatDate(row.original.lastUsedAt, t),
    },
    {
      accessorKey: 'expiresAt',
      header: t('api_keys.list.columns.expires'),
      cell: ({ row }) => formatApiKeyExpiry(row.original.expiresAt, locale) ?? t('api_keys.list.noDate'),
    },
  ], [locale, t])

  return (
    <Page>
      <PageBody>
        <DataTable
        title={t('api_keys.list.title')}
        titleHeadingLevel={1}
          actions={(
            <Button asChild>
              <Link href="/backend/api-keys/create">{t('api_keys.list.actions.create')}</Link>
            </Button>
          )}
          columns={columns}
          data={items}
          searchValue={search}
          onSearchChange={(value) => { setSearch(value); setPage(1) }}
          perspective={{ tableId: extensionPoints.hosts.apiKeysTable.tableId }}
          rowActions={(row) => (
            <RowActions items={[
              { id: 'delete', label: t('common.delete'), destructive: true, onSelect: () => { void handleDelete(row) } },
            ]} />
          )}
          emptyState={(
            <ListEmptyState
              entityName={t('api_keys.list.title')}
              createHref="/backend/api-keys/create"
              createLabel={t('api_keys.list.actions.create')}
            />
          )}
          pagination={{ page, pageSize: 20, total, totalPages, totalIsCapped, onPageChange: setPage }}
          isLoading={!current}
          error={current?.error ? (
            <ErrorMessage
              label={current.error}
              action={<Button type="button" variant="outline" onClick={reload}>{t('ui.forms.actions.retry')}</Button>}
            />
          ) : null}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
