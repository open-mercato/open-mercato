"use client"

import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Button } from '@open-mercato/ui/primitives/button'
import { RowActions, type RowActionItem } from '@open-mercato/ui/backend/RowActions'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import {
  confirmOrganizationSwitch,
  emitOrganizationScopeChanged,
  getCurrentOrganizationScope,
  readPersistedTenantId,
  requestOrganizationScopeSync,
} from '@open-mercato/shared/lib/frontend/organizationEvents'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { Tag } from '@open-mercato/ui/primitives/tag'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'

type FormStatus = 'draft' | 'active' | 'archived'

type FormRow = {
  id: string
  organizationId: string
  key: string
  name: string
  description: string | null
  status: FormStatus
  defaultLocale: string
  supportedLocales: string[]
  currentPublishedVersionId: string | null
  currentPublishedVersionNumber: number | null
  draftVersionId: string | null
  createdAt: string
  updatedAt: string
}

type ListResponse = {
  items: FormRow[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  selectedOrganizationId?: string | null
}

type OrganizationMenuNode = {
  id: string
  name: string
  children?: OrganizationMenuNode[]
}

type OrganizationSwitcherResponse = {
  items?: OrganizationMenuNode[]
}

function collectOrganizationNames(
  nodes: OrganizationMenuNode[] | undefined,
  parents: string[] = [],
  out: Record<string, { name: string; path: string }> = {},
): Record<string, { name: string; path: string }> {
  if (!Array.isArray(nodes)) return out
  for (const node of nodes) {
    if (!node || typeof node.id !== 'string' || typeof node.name !== 'string') continue
    const nextPath = [...parents, node.name]
    out[node.id] = { name: node.name, path: nextPath.join(' / ') }
    if (Array.isArray(node.children) && node.children.length > 0) {
      collectOrganizationNames(node.children, nextPath, out)
    }
  }
  return out
}

const logger = createLogger('forms').child({ component: 'forms-list' })

const statusVariantMap: Record<FormStatus, 'success' | 'warning' | 'neutral'> = {
  active: 'success',
  draft: 'warning',
  archived: 'neutral',
}

function formatDate(value: string | null, locale: string): string {
  return formatDisplayDateTime(value, locale) ?? ''
}

export default function FormsListPage() {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation } = useGuardedMutation({ contextId: 'forms.form.archive' })
  const scopeVersion = useOrganizationScopeVersion()

  const [rows, setRows] = React.useState<FormRow[]>([])
  const [total, setTotal] = React.useState(0)
  const [page, setPage] = React.useState(1)
  const [totalPages, setTotalPages] = React.useState(1)
  const [selectedOrganizationId, setSelectedOrganizationId] = React.useState<string | null>(null)
  const [hasLoadedList, setHasLoadedList] = React.useState(false)
  const [organizationLabels, setOrganizationLabels] = React.useState<Record<string, { name: string; path: string }>>({})
  const [search, setSearch] = useUrlSearchState()
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)

  const filters = React.useMemo<FilterDef[]>(() => [
    {
      id: 'status',
      label: t('forms.list.filters.status'),
      type: 'select',
      options: [
        { value: 'draft', label: t('forms.list.filters.statusDraft') },
        { value: 'active', label: t('forms.list.filters.statusActive') },
        { value: 'archived', label: t('forms.list.filters.statusArchived') },
      ],
      multi: true,
    },
  ], [t])

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      const params = new URLSearchParams()
      params.set('page', String(page))
      params.set('pageSize', '20')
      if (search.trim()) params.set('q', search.trim())
      const statusValue = filterValues.status
      if (Array.isArray(statusValue) && statusValue.length > 0) {
        params.set('status', statusValue.join(','))
      } else if (typeof statusValue === 'string' && statusValue) {
        params.set('status', statusValue)
      }
      const fallback: ListResponse = { items: [], total: 0, page, pageSize: 20, totalPages: 1 }
      try {
        const call = await apiCall<ListResponse>(
          `/api/forms?${params.toString()}`,
          undefined,
          { fallback },
        )
        if (!call.ok) {
          const errPayload = call.result as { error?: string } | undefined
          flash(t(errPayload?.error ?? 'forms.errors.internal'), 'error')
          return
        }
        const payload = call.result ?? fallback
        if (!cancelled) {
          setRows(payload.items)
          setTotal(payload.total)
          setTotalPages(payload.totalPages || 1)
          setSelectedOrganizationId(payload.selectedOrganizationId ?? null)
          setHasLoadedList(true)
        }
      } catch {
        if (!cancelled) {
          flash(t('forms.errors.internal'), 'error')
        }
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [filterValues, page, reloadToken, scopeVersion, search, t])

  const showOrganizationColumn = hasLoadedList && (
    selectedOrganizationId === null
    || rows.some((row) => Boolean(row.organizationId) && row.organizationId !== selectedOrganizationId)
  )

  React.useEffect(() => {
    if (!showOrganizationColumn) return
    let cancelled = false
    async function loadOrganizations() {
      try {
        const call = await apiCall<OrganizationSwitcherResponse>('/api/directory/organization-switcher')
        if (!cancelled && call.ok && call.result?.items) {
          setOrganizationLabels(collectOrganizationNames(call.result.items))
        }
      } catch (err) {
        logger.warn('Failed to load organization switcher metadata for forms list', { err })
      }
    }
    void loadOrganizations()
    return () => { cancelled = true }
  }, [scopeVersion, showOrganizationColumn])

  const reload = React.useCallback(() => setReloadToken((token) => token + 1), [])

  const needsOrganizationSwitch = React.useCallback((row: FormRow): boolean => {
    if (!row.organizationId) return false
    return selectedOrganizationId === null || selectedOrganizationId !== row.organizationId
  }, [selectedOrganizationId])

  const resolveOrganizationDisplay = React.useCallback((organizationId: string): { name: string; path: string } => {
    return organizationLabels[organizationId] ?? { name: organizationId, path: organizationId }
  }, [organizationLabels])

  const switchToOrganization = React.useCallback(async (targetOrganizationId: string): Promise<boolean> => {
    const allowed = await confirmOrganizationSwitch()
    if (!allowed) return false
    if (typeof document !== 'undefined') {
      const maxAge = 60 * 60 * 24 * 30
      document.cookie = `${SELECTED_ORGANIZATION_COOKIE}=${encodeURIComponent(targetOrganizationId)}; path=/; max-age=${maxAge}; samesite=lax`
    }
    const tenantId = getCurrentOrganizationScope().tenantId ?? readPersistedTenantId()
    emitOrganizationScopeChanged({ organizationId: targetOrganizationId, tenantId })
    requestOrganizationScopeSync()
    return true
  }, [])

  const openFormRoute = React.useCallback(async (row: FormRow, href: string) => {
    if (needsOrganizationSwitch(row)) {
      const switched = await switchToOrganization(row.organizationId)
      if (!switched) return
    }
    router.push(href)
  }, [needsOrganizationSwitch, router, switchToOrganization])

  const handleArchive = React.useCallback(async (row: FormRow) => {
    if (needsOrganizationSwitch(row)) {
      const orgDisplay = resolveOrganizationDisplay(row.organizationId)
      flash(
        t('forms.list.actions.switchOrgBeforeArchive', 'Switch to {organization} before archiving this form.', {
          organization: orgDisplay.name,
        }),
        'warning',
      )
      return
    }
    const ok = await confirm({
      title: t('forms.list.actions.archive'),
      variant: 'destructive',
    })
    if (!ok) return
    const call = await runMutation({
      operation: () => withScopedApiRequestHeaders(
        buildOptimisticLockHeader(row.updatedAt),
        () => apiCall(`/api/forms/${encodeURIComponent(row.id)}`, { method: 'DELETE' }),
      ),
      context: { formId: row.id },
      mutationPayload: { formId: row.id },
    })
    if (!call.ok) {
      if (surfaceRecordConflict({ status: call.status, body: call.result }, t)) return
      const errPayload = call.result as { error?: string } | undefined
      flash(t(errPayload?.error ?? 'forms.errors.internal'), 'error')
      return
    }
    flash(t('forms.list.actions.archiveSuccess'), 'success')
    reload()
  }, [confirm, needsOrganizationSwitch, reload, resolveOrganizationDisplay, runMutation, t])

  const columns = React.useMemo<ColumnDef<FormRow>[]>(() => {
    const baseColumns: ColumnDef<FormRow>[] = [
      {
        header: t('forms.list.columns.name'),
        accessorKey: 'name',
        cell: ({ row }) => {
          const href = `/backend/forms/${encodeURIComponent(row.original.id)}`
          return (
            <Link
              href={href}
              onClick={(event) => {
                if (
                  !needsOrganizationSwitch(row.original)
                  || event.defaultPrevented
                  || event.button !== 0
                  || event.metaKey
                  || event.ctrlKey
                  || event.shiftKey
                  || event.altKey
                ) {
                  return
                }
                event.preventDefault()
                void openFormRoute(row.original, href)
              }}
              className="font-medium text-foreground hover:underline"
            >
              {row.original.name}
            </Link>
          )
        },
        meta: { truncate: true, maxWidth: 320 },
      },
      {
        header: t('forms.list.columns.key'),
        accessorKey: 'key',
        cell: ({ row }) => (
          <span className="font-mono text-sm text-muted-foreground">{row.original.key}</span>
        ),
      },
    ]

    if (showOrganizationColumn) {
      baseColumns.push({
        header: t('forms.list.columns.organization'),
        accessorKey: 'organizationId',
        cell: ({ row }) => {
          const orgDisplay = resolveOrganizationDisplay(row.original.organizationId)
          return (
            <Tag variant="neutral" title={orgDisplay.path} className="max-w-[220px]">
              <span className="truncate">{orgDisplay.name}</span>
            </Tag>
          )
        },
        meta: { maxWidth: 240 },
      })
    }

    baseColumns.push(
      {
        header: t('forms.list.columns.status'),
        accessorKey: 'status',
        cell: ({ row }) => {
          const status = row.original.status
          const labelKey = `forms.list.filters.status${status.charAt(0).toUpperCase()}${status.slice(1)}`
          return (
            <Tag variant={statusVariantMap[status]} dot>
              {t(labelKey)}
            </Tag>
          )
        },
      },
      {
        header: t('forms.list.columns.publishedVersion'),
        accessorKey: 'currentPublishedVersionNumber',
        cell: ({ row }) => {
          const num = row.original.currentPublishedVersionNumber
          return num ? `v${num}` : '—'
        },
      },
      {
        header: t('forms.list.columns.updatedAt'),
        accessorKey: 'updatedAt',
        cell: ({ row }) => formatDate(row.original.updatedAt, locale),
      },
      {
        id: 'actions',
        header: '',
        cell: ({ row }) => {
          const requiresSwitch = needsOrganizationSwitch(row.original)
          const items: RowActionItem[] = [
            {
              id: 'edit',
              label: t('forms.list.actions.edit'),
              onSelect: () => { void openFormRoute(row.original, `/backend/forms/${encodeURIComponent(row.original.id)}`) },
            },
            {
              id: 'history',
              label: t('forms.list.actions.history'),
              onSelect: () => { void openFormRoute(row.original, `/backend/forms/${encodeURIComponent(row.original.id)}/history`) },
            },
          ]
          if (requiresSwitch) {
            items.push({
              id: 'switch-organization',
              label: t('forms.list.actions.switchOrganization'),
              onSelect: () => { void switchToOrganization(row.original.organizationId) },
            })
          }
          if (row.original.status !== 'archived') {
            items.push({
              id: 'archive',
              label: t('forms.list.actions.archive'),
              destructive: true,
              onSelect: () => { void handleArchive(row.original) },
            })
          }
          return <RowActions items={items} />
        },
      },
    )

    return baseColumns
  }, [handleArchive, locale, needsOrganizationSwitch, openFormRoute, resolveOrganizationDisplay, showOrganizationColumn, switchToOrganization, t])

  return (
    <Page>
      <PageBody>
        <DataTable
          title={t('forms.list.title')}
          actions={(
            <Button asChild>
              <Link href="/backend/forms/create">{t('forms.list.actions.create')}</Link>
            </Button>
          )}
          columns={columns}
          data={rows}
          isLoading={isLoading}
          searchValue={search}
          onSearchChange={setSearch}
          searchPlaceholder={t('forms.list.search.placeholder')}
          filters={filters}
          filterValues={filterValues}
          onFiltersApply={setFilterValues}
          onFiltersClear={() => setFilterValues({})}
          pagination={{
            page,
            pageSize: 20,
            total,
            totalPages,
            onPageChange: setPage,
          }}
          emptyState={t('forms.list.empty')}
        />
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}
