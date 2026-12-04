"use client"

import * as React from 'react'
import Link from 'next/link'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { DataTable, type PaginationProps } from '@open-mercato/ui/backend/DataTable'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterOverlay'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { ErrorMessage, LoadingMessage, TabEmptyState, type SectionAction } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError, raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import type { AppEventPayload } from '@open-mercato/shared/modules/widgets/injection'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { LinkEntityDialog, type LinkEntityConfirmInput } from '../linking/LinkEntityDialog'
import { createCompanyLinkAdapter } from '../linking/adapters/companyAdapter'
import {
  CompanyLinkDialog,
  CompanyLinkSettingsFields,
  buildCompanyLinkEndpoints,
  type CompanyLinkSettingsValue,
} from './CompanyLinkDialog'
import {
  normalizeCompanyLinkRow,
  normalizeCompanyLinkType,
  type CompanyLinkRow,
  type CompanyLinkTypeOption,
} from './companyLinkTypes'
import { CompanyLinksHierarchySummary } from './CompanyLinksHierarchySummary'

const PAGE_SIZE = 20
const SEARCH_DEBOUNCE_MS = 300
const LINKS_ENDPOINT = '/api/customers/company-links'

function relatedCompanyHref(companyId: string): string {
  return `/backend/customers/companies-v2/${encodeURIComponent(companyId)}?tab=relationships`
}

type GuardedMutationRunner = <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>) => Promise<T>

type LinksPayload = { items?: unknown[]; total?: number; page?: number; pageSize?: number; totalPages?: number }

export type CompanyLinksSectionProps = {
  companyId: string
  companyName: string
  companyOrganizationId?: string | null
  canManage: boolean
  hierarchyRefreshKey?: string | number | null
  onOpenHierarchy: () => void
  onActionChange?: (action: SectionAction | null) => void
  onTotalChange?: (total: number) => void
  runGuardedMutation?: GuardedMutationRunner
}

const runDirect: GuardedMutationRunner = (operation) => operation()

function sameLinkTypes(left: CompanyLinkTypeOption[], right: CompanyLinkTypeOption[]): boolean {
  if (left.length !== right.length) return false
  return left.every((type, index) => {
    const other = right[index]
    return (
      type.id === other.id &&
      type.name === other.name &&
      type.dependencyType === other.dependencyType &&
      type.parentLabel === other.parentLabel &&
      type.childLabel === other.childLabel
    )
  })
}

export function CompanyLinksSection({
  companyId,
  companyName,
  companyOrganizationId = null,
  canManage,
  hierarchyRefreshKey,
  onOpenHierarchy,
  onActionChange,
  onTotalChange,
  runGuardedMutation = runDirect,
}: CompanyLinksSectionProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [types, setTypes] = React.useState<CompanyLinkTypeOption[]>([])
  const [rows, setRows] = React.useState<CompanyLinkRow[]>([])
  const [total, setTotal] = React.useState(0)
  const [page, setPage] = React.useState(1)
  const [search, setSearch] = React.useState('')
  const [debouncedSearch, setDebouncedSearch] = React.useState('')
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [loading, setLoading] = React.useState(true)
  const [loaded, setLoaded] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [addOpen, setAddOpen] = React.useState(false)
  const [editing, setEditing] = React.useState<CompanyLinkRow | null>(null)
  const loadErrorLabel = t('customers.companyLinks.errors.loadFailed', 'Failed to load the company relationships.')
  const linkTypeFilter = typeof filterValues.linkTypeId === 'string' && filterValues.linkTypeId ? filterValues.linkTypeId : null

  const reload = React.useCallback(() => setReloadToken((value) => value + 1), [])
  const onTotalChangeRef = React.useRef(onTotalChange)
  React.useEffect(() => {
    onTotalChangeRef.current = onTotalChange
  }, [onTotalChange])

  React.useEffect(() => {
    const handle = setTimeout(() => setDebouncedSearch(search.trim()), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(handle)
  }, [search])

  React.useEffect(() => {
    setPage(1)
  }, [companyId, debouncedSearch, linkTypeFilter])

  React.useEffect(() => {
    let cancelled = false
    readApiResultOrThrow<{ items?: unknown[] }>('/api/customers/company-link-types?pageSize=100', undefined, {
      errorMessage: t('customers.companyLinkTypes.errors.loadFailed', 'Failed to load relationship types.'),
      fallback: { items: [] },
    })
      .then((data) => {
        if (cancelled) return
        const items = Array.isArray(data?.items) ? data.items : []
        const next = items
          .map((item) => normalizeCompanyLinkType(item as Record<string, unknown>))
          .filter((type) => !companyOrganizationId || !type.organizationId || type.organizationId === companyOrganizationId)
        setTypes((current) => (sameLinkTypes(current, next) ? current : next))
      })
      .catch(() => {
        if (!cancelled) setTypes((current) => (current.length ? [] : current))
      })
    return () => {
      cancelled = true
    }
  }, [companyOrganizationId, reloadToken, t])

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) })
    if (debouncedSearch) params.set('search', debouncedSearch)
    if (linkTypeFilter) params.set('linkTypeId', linkTypeFilter)
    readApiResultOrThrow<LinksPayload>(
      `/api/customers/companies/${encodeURIComponent(companyId)}/links?${params.toString()}`,
      undefined,
      { errorMessage: loadErrorLabel },
    )
      .then((payload) => {
        if (cancelled) return
        const items = Array.isArray(payload?.items) ? payload.items : []
        setRows(items.map((item) => normalizeCompanyLinkRow(item as Record<string, unknown>)).filter((row): row is CompanyLinkRow => row !== null))
        const nextTotal = typeof payload?.total === 'number' ? payload.total : 0
        setTotal(nextTotal)
        if (typeof payload?.page === 'number' && payload.page !== page) setPage(payload.page)
        if (!debouncedSearch && !linkTypeFilter) onTotalChangeRef.current?.(nextTotal)
        setLoaded(true)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : loadErrorLabel)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [companyId, debouncedSearch, linkTypeFilter, loadErrorLabel, page, reloadToken])

  const reloadOnCompanyLinkEvent = React.useCallback(
    (event: AppEventPayload) => {
      const payload = event.payload as { sourceCompanyEntityId?: unknown; targetCompanyEntityId?: unknown } | null | undefined
      if (payload?.sourceCompanyEntityId === companyId || payload?.targetCompanyEntityId === companyId) reload()
    },
    [companyId, reload],
  )

  useAppEvent('customers.company_link.*', reloadOnCompanyLinkEvent, [reloadOnCompanyLinkEvent])

  React.useEffect(() => {
    if (!onActionChange) return
    onActionChange(
      canManage
        ? {
            label: t('customers.companyLinks.actions.add', 'Add relationship'),
            onClick: () => setAddOpen(true),
            disabled: types.length === 0,
          }
        : null,
    )
  }, [canManage, onActionChange, t, types.length])

  const reportError = React.useCallback(
    (err: unknown, fallback: string) => {
      if (surfaceRecordConflict(err, t, { onRefresh: reload })) return
      flash(err instanceof Error && err.message.trim() ? err.message : fallback, 'error')
    },
    [reload, t],
  )

  const companyAdapter = React.useMemo(
    () =>
      createCompanyLinkAdapter({
        dialogTitle: t('customers.companyLinks.dialog.addTitle', 'Add relationship'),
        dialogSubtitle: t('customers.companyLinks.dialog.addSubtitle', 'Relate other companies to {{name}}', { name: companyName }),
        sectionLabel: t('customers.linking.company.sectionLabel', 'MATCHING COMPANIES'),
        searchPlaceholder: t('customers.linking.company.searchPlaceholder', 'Search all companies…'),
        searchEmptyHint: t('customers.linking.company.searchEmpty', 'No matching companies found.'),
        selectedEmptyHint: t('customers.linking.company.selectedEmpty', 'No companies selected.'),
        confirmButtonLabel: t('customers.companyLinks.dialog.addConfirm', 'Add relationship'),
        excludeIds: [companyId],
        organizationId: companyOrganizationId,
      }),
    [companyId, companyName, companyOrganizationId, t],
  )

  const addAdapter = React.useMemo(
    () => ({
      ...companyAdapter,
      initialLinkSettings: { linkTypeId: types[0]?.id ?? null, relatedRole: 'parent' } as CompanyLinkSettingsValue,
      renderLinkSettings: (settings: CompanyLinkSettingsValue, onChange: (next: CompanyLinkSettingsValue) => void) => (
        <CompanyLinkSettingsFields
          types={types}
          value={settings}
          onChange={onChange}
          idPrefix="company-link-add"
          directionLabel={t('customers.companyLinks.form.selectedIs', 'Selected company is the')}
        />
      ),
    }),
    [companyAdapter, t, types],
  )

  const handleAddConfirm = React.useCallback(
    async ({ addedIds, linkSettings, optionsById }: LinkEntityConfirmInput<CompanyLinkSettingsValue>) => {
      const type = types.find((entry) => entry.id === linkSettings?.linkTypeId) ?? null
      if (!type) {
        const message = t('customers.companyLinks.errors.typeRequired', 'Choose a relationship type.')
        flash(message, 'error')
        throw createCrudFormError(message)
      }
      const relatedRole = linkSettings?.relatedRole ?? 'parent'
      if (type.dependencyType === 'parent_child' && relatedRole === 'parent' && addedIds.length > 1) {
        const message = t('customers.companyLinks.errors.singleParent', 'A company can have only one parent of this type. Select one company.')
        flash(message, 'error')
        throw createCrudFormError(message)
      }
      const failure = t('customers.companyLinks.errors.createFailed', 'Failed to add the relationship.')
      let created = 0
      let lastError: unknown = null
      for (const relatedId of addedIds) {
        const body = {
          ...(companyOrganizationId ? { organizationId: companyOrganizationId } : {}),
          linkTypeId: type.id,
          ...buildCompanyLinkEndpoints(companyId, relatedId, type, relatedRole),
        }
        try {
          await runGuardedMutation(async () => {
            const res = await apiCall(LINKS_ENDPOINT, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
            if (!res.ok) await raiseCrudError(res.response, failure)
          }, { action: 'create', ...body })
          created += 1
        } catch (err) {
          lastError = err
          const reason = err instanceof Error && err.message.trim() ? err.message : failure
          const name = optionsById?.[relatedId]?.label ?? relatedId
          flash(t('customers.companyLinks.errors.createFailedFor', '{{name}}: {{reason}}', { name, reason }), 'error')
        }
      }
      if (created > 0) {
        flash(
          created === 1
            ? t('customers.companyLinks.flash.created', 'Relationship added')
            : t('customers.companyLinks.flash.createdCount', '{{count}} relationships added', { count: created }),
          'success',
        )
        reload()
      }
      if (created === 0 && lastError) throw lastError
    },
    [companyId, companyOrganizationId, reload, runGuardedMutation, t, types],
  )

  const handleEditSubmit = React.useCallback(
    async (link: CompanyLinkRow, value: CompanyLinkSettingsValue) => {
      const type = types.find((entry) => entry.id === value.linkTypeId)
      if (!type) throw new Error('[internal] relationship type missing')
      const body: Record<string, unknown> = { id: link.id, linkTypeId: type.id }
      if (type.dependencyType === 'parent_child') {
        Object.assign(body, buildCompanyLinkEndpoints(companyId, link.relatedCompany.id, type, value.relatedRole))
      }
      const failure = t('customers.companyLinks.errors.updateFailed', 'Failed to update the relationship.')
      try {
        await runGuardedMutation(async () => {
          const res = await withScopedApiRequestHeaders(buildOptimisticLockHeader(link.updatedAt), () =>
            apiCall(LINKS_ENDPOINT, {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }),
          )
          if (!res.ok) await raiseCrudError(res.response, failure)
        }, { action: 'update', ...body })
      } catch (err) {
        reportError(err, failure)
        throw err
      }
      flash(t('customers.companyLinks.flash.updated', 'Relationship updated'), 'success')
      reload()
    },
    [companyId, reload, reportError, runGuardedMutation, t, types],
  )

  const handleRemove = React.useCallback(
    async (link: CompanyLinkRow) => {
      const confirmed = await confirm({
        title: t('customers.companyLinks.confirm.removeTitle', 'Remove relationship'),
        text: t('customers.companyLinks.confirm.removeText', 'Remove the relationship with {{name}}?', { name: link.relatedCompany.displayName }),
        confirmText: t('customers.companyLinks.confirm.removeConfirm', 'Remove'),
        variant: 'destructive',
      })
      if (!confirmed) return
      const failure = t('customers.companyLinks.errors.deleteFailed', 'Failed to remove the relationship.')
      try {
        await runGuardedMutation(async () => {
          const res = await withScopedApiRequestHeaders(buildOptimisticLockHeader(link.updatedAt), () =>
            apiCall(LINKS_ENDPOINT, {
              method: 'DELETE',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: link.id }),
            }),
          )
          if (!res.ok) await raiseCrudError(res.response, failure)
        }, { action: 'delete', id: link.id })
      } catch (err) {
        reportError(err, failure)
        return
      }
      flash(t('customers.companyLinks.flash.deleted', 'Relationship removed'), 'success')
      reload()
    },
    [confirm, reload, reportError, runGuardedMutation, t],
  )

  const columns = React.useMemo<ColumnDef<CompanyLinkRow>[]>(
    () => [
      {
        accessorKey: 'label',
        header: t('customers.companyLinks.columns.relationship', 'Relationship'),
        cell: (info) => {
          const row = info.row.original
          return <Tag variant="neutral">{row.label}</Tag>
        },
      },
      {
        id: 'relatedCompany',
        header: t('customers.companyLinks.columns.company', 'Company'),
        meta: { truncate: true, maxWidth: '24rem' },
        cell: (info) => {
          const row = info.row.original
          return (
            <Link
              href={relatedCompanyHref(row.relatedCompany.id)}
              className="font-medium text-foreground hover:underline"
              onClick={(event) => event.stopPropagation()}
            >
              {row.relatedCompany.displayName}
            </Link>
          )
        },
      },
      {
        id: 'linkType',
        header: t('customers.companyLinks.columns.type', 'Type'),
        cell: (info) => <span className="text-sm text-muted-foreground">{info.row.original.linkType.name}</span>,
      },
    ],
    [t],
  )

  const filters = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'linkTypeId',
        label: t('customers.companyLinks.filters.type', 'Relationship type'),
        type: 'select',
        options: types.map((type) => ({ value: type.id, label: type.name })),
      },
    ],
    [t, types],
  )

  const pagination: PaginationProps = {
    page,
    pageSize: PAGE_SIZE,
    total,
    totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    onPageChange: setPage,
  }
  const isFiltered = Boolean(debouncedSearch || linkTypeFilter)

  return (
    <div className="space-y-6" data-testid="company-links-section">
      <CompanyLinksHierarchySummary companyId={companyId} refreshKey={hierarchyRefreshKey} onOpenHierarchy={onOpenHierarchy} />
      <section aria-labelledby="company-links-title" className="space-y-2">
        <h3 id="company-links-title" className="text-sm font-semibold text-foreground">
          {t('customers.companyLinks.title', 'Relationships')}
        </h3>
        {!loaded && loading ? (
          <LoadingMessage label={t('customers.companyLinks.loading', 'Loading relationships…')} />
        ) : error ? (
          <ErrorMessage
            label={error}
            action={(
              <Button type="button" variant="outline" onClick={reload}>
                {t('customers.companyLinks.retry', 'Retry')}
              </Button>
            )}
          />
        ) : total === 0 && !isFiltered ? (
          <TabEmptyState
            title={t('customers.companyLinks.emptyTitle', 'No relationships yet')}
            description={
              types.length === 0
                ? t('customers.companyLinks.emptyNoTypes', 'Add a relationship type in the customer settings first.')
                : t('customers.companyLinks.emptyDescription', 'Record partners, franchise networks and other links between companies.')
            }
            actionLabel={canManage && types.length > 0 ? t('customers.companyLinks.actions.add', 'Add relationship') : undefined}
            onAction={canManage && types.length > 0 ? () => setAddOpen(true) : undefined}
          />
        ) : (
          <DataTable<CompanyLinkRow>
            embedded
            data={rows}
            columns={columns}
            isLoading={loading}
            pagination={pagination}
            searchValue={search}
            onSearchChange={setSearch}
            searchPlaceholder={t('customers.companyLinks.searchPlaceholder', 'Search relationships…')}
            filters={filters}
            filterValues={filterValues}
            onFiltersApply={setFilterValues}
            onFiltersClear={() => setFilterValues({})}
            emptyState={<p className="py-6 text-center text-sm text-muted-foreground">{t('customers.companyLinks.noMatches', 'No relationships match the filters.')}</p>}
            rowActions={
              canManage
                ? (row) => (
                    <RowActions
                      items={[
                        { id: 'edit', label: t('customers.companyLinks.actions.edit', 'Edit'), onSelect: () => setEditing(row) },
                        { id: 'delete', label: t('customers.companyLinks.actions.remove', 'Remove'), destructive: true, onSelect: () => void handleRemove(row) },
                      ]}
                    />
                  )
                : undefined
            }
          />
        )}
      </section>
      {canManage ? (
        <LinkEntityDialog
          open={addOpen}
          onOpenChange={setAddOpen}
          adapter={addAdapter}
          initialSelectedIds={[]}
          onConfirm={handleAddConfirm}
          runGuardedMutation={runGuardedMutation}
        />
      ) : null}
      <CompanyLinkDialog
        open={editing !== null}
        link={editing}
        types={types}
        onOpenChange={(open) => { if (!open) setEditing(null) }}
        onSubmit={handleEditSubmit}
      />
      {ConfirmDialogElement}
    </div>
  )
}

export default CompanyLinksSection
