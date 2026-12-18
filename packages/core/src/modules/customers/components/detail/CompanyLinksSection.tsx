"use client"

import * as React from 'react'
import Link from 'next/link'
import type { SortingState } from '@tanstack/react-table'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { DataTable, type PaginationProps } from '@open-mercato/ui/backend/DataTable'
import { FilterBar } from '@open-mercato/ui/backend/FilterBar'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { ErrorMessage, LoadingMessage, TabEmptyState, type SectionAction } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import type { AppEventPayload } from '@open-mercato/shared/modules/widgets/injection'
import { Button } from '@open-mercato/ui/primitives/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Tag } from '@open-mercato/ui/primitives/tag'
import {
  CompanyLinkDialog,
  buildCompanyLinkEndpoints,
  type CompanyLinkSubmitInput,
  type CompanyLinkSubmitResult,
} from './CompanyLinkDialog'
import {
  COMPANY_LINK_TYPE_SETTINGS_ANCHOR,
  normalizeCompanyLinkRow,
  type CompanyLinkRow,
  type CompanyLinkTypeOption,
} from './companyLinkTypes'
import { loadAllCompanyLinkTypes } from './loadCompanyLinkTypes'

const PAGE_SIZE = 20
const LINKS_ENDPOINT = '/api/customers/company-links'
const ALL_LINK_TYPES = 'all'
const DEFAULT_SORTING: SortingState = [{ id: 'relatedCompany', desc: false }]

const COMPANY_LINK_TYPE_SETTINGS_HREF = `/backend/config/customers#${COMPANY_LINK_TYPE_SETTINGS_ANCHOR}`

function relatedCompanyHref(companyId: string): string {
  return `/backend/customers/companies-v2/${encodeURIComponent(companyId)}?tab=relationships`
}

type GuardedMutationRunner = <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>) => Promise<T>

type LinksPayload = { items?: unknown[]; total?: number; page?: number; pageSize?: number; totalPages?: number }

type LinkDialogState = { open: boolean; link: CompanyLinkRow | null }

type LinkTypesStatus = 'loading' | 'ready' | 'failed'

export type CompanyLinksSectionProps = {
  companyId: string
  companyName: string
  companyOrganizationId?: string | null
  canManage: boolean
  canOpenSettings?: boolean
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

function readErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

export function CompanyLinksSection({
  companyId,
  companyName,
  companyOrganizationId = null,
  canManage,
  canOpenSettings = false,
  onActionChange,
  onTotalChange,
  runGuardedMutation = runDirect,
}: CompanyLinksSectionProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [types, setTypes] = React.useState<CompanyLinkTypeOption[]>([])
  const [typesStatus, setTypesStatus] = React.useState<LinkTypesStatus>('loading')
  const [rows, setRows] = React.useState<CompanyLinkRow[]>([])
  const [total, setTotal] = React.useState(0)
  const [page, setPage] = React.useState(1)
  const [search, setSearch] = React.useState('')
  const [linkTypeFilter, setLinkTypeFilter] = React.useState<string | null>(null)
  const [sorting, setSorting] = React.useState<SortingState>(DEFAULT_SORTING)
  const [loading, setLoading] = React.useState(true)
  const [loaded, setLoaded] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [dialog, setDialog] = React.useState<LinkDialogState>({ open: false, link: null })
  const loadErrorLabel = t('customers.companyLinks.errors.loadFailed', 'Failed to load the company relationships.')
  const typesLoadErrorLabel = t('customers.companyLinkTypes.errors.loadFailed', 'Failed to load relationship types.')
  const appliedSearch = search.trim()
  const sortParam = sorting[0]?.desc ? 'name-desc' : 'name-asc'

  const reload = React.useCallback(() => setReloadToken((value) => value + 1), [])
  const onTotalChangeRef = React.useRef(onTotalChange)
  React.useEffect(() => {
    onTotalChangeRef.current = onTotalChange
  }, [onTotalChange])

  React.useEffect(() => {
    setPage(1)
  }, [companyId, appliedSearch, linkTypeFilter, sortParam])

  React.useEffect(() => {
    let cancelled = false
    loadAllCompanyLinkTypes({ organizationId: companyOrganizationId, errorMessage: typesLoadErrorLabel })
      .then((loadedTypes) => {
        if (cancelled) return
        const next = loadedTypes.filter(
          (type) => !companyOrganizationId || !type.organizationId || type.organizationId === companyOrganizationId,
        )
        setTypes((current) => (sameLinkTypes(current, next) ? current : next))
        setTypesStatus('ready')
      })
      .catch(() => {
        if (cancelled) return
        setTypes((current) => (current.length ? [] : current))
        setTypesStatus('failed')
      })
    return () => {
      cancelled = true
    }
  }, [companyOrganizationId, reloadToken, typesLoadErrorLabel])

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), sort: sortParam })
    if (appliedSearch) params.set('search', appliedSearch)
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
        if (!appliedSearch && !linkTypeFilter) onTotalChangeRef.current?.(nextTotal)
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
  }, [appliedSearch, companyId, linkTypeFilter, loadErrorLabel, page, reloadToken, sortParam])

  const reloadOnCompanyLinkEvent = React.useCallback(
    (event: AppEventPayload) => {
      const payload = event.payload as { sourceCompanyEntityId?: unknown; targetCompanyEntityId?: unknown } | null | undefined
      if (payload?.sourceCompanyEntityId === companyId || payload?.targetCompanyEntityId === companyId) reload()
    },
    [companyId, reload],
  )

  useAppEvent('customers.company_link.*', reloadOnCompanyLinkEvent, [reloadOnCompanyLinkEvent])

  const canAdd = canManage && types.length > 0
  const openAdd = React.useCallback(() => setDialog({ open: true, link: null }), [])

  React.useEffect(() => {
    if (!onActionChange) return
    onActionChange(canAdd ? { label: t('customers.companyLinks.actions.add', 'Add relationship'), onClick: openAdd } : null)
  }, [canAdd, onActionChange, openAdd, t])

  const handleSubmit = React.useCallback(
    async (input: CompanyLinkSubmitInput, link: CompanyLinkRow | null): Promise<CompanyLinkSubmitResult> => {
      const endpoints = buildCompanyLinkEndpoints(companyId, input.relatedCompany.id, input.type, input.relatedRole)
      const directed = input.type.dependencyType === 'parent_child'
      const body: Record<string, unknown> = link
        ? { id: link.id, linkTypeId: input.type.id, ...(directed ? endpoints : {}) }
        : { ...(companyOrganizationId ? { organizationId: companyOrganizationId } : {}), linkTypeId: input.type.id, ...endpoints }
      const failure = link
        ? t('customers.companyLinks.errors.updateFailed', 'Failed to update the relationship.')
        : t('customers.companyLinks.errors.createFailed', 'Failed to add the relationship.')
      try {
        await runGuardedMutation(async () => {
          const request = () =>
            apiCall(LINKS_ENDPOINT, {
              method: link ? 'PUT' : 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
          const res = link
            ? await withScopedApiRequestHeaders(buildOptimisticLockHeader(link.updatedAt), request)
            : await request()
          if (!res.ok) await raiseCrudError(res.response, failure)
        }, { action: link ? 'update' : 'create', ...body })
      } catch (err) {
        if (surfaceRecordConflict(err, t, { onRefresh: reload })) return { ok: false }
        if (readErrorCode(err) === 'company_link_parent_exists') {
          return {
            ok: false,
            message: t('customers.companyLinks.errors.parentExistsFor', '{{name}} already has a parent of this relationship type.', {
              name: input.relatedRole === 'parent' ? companyName : input.relatedCompany.displayName,
            }),
          }
        }
        return { ok: false, message: err instanceof Error && err.message.trim() ? err.message : failure }
      }
      flash(
        link
          ? t('customers.companyLinks.flash.updated', 'Relationship updated')
          : t('customers.companyLinks.flash.created', 'Relationship added'),
        'success',
      )
      reload()
      return { ok: true }
    },
    [companyId, companyName, companyOrganizationId, reload, runGuardedMutation, t],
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
        if (surfaceRecordConflict(err, t, { onRefresh: reload })) return
        flash(err instanceof Error && err.message.trim() ? err.message : failure, 'error')
        return
      }
      flash(t('customers.companyLinks.flash.deleted', 'Relationship removed'), 'success')
      reload()
    },
    [confirm, reload, runGuardedMutation, t],
  )

  const columns = React.useMemo<ColumnDef<CompanyLinkRow>[]>(
    () => [
      {
        id: 'relatedCompany',
        accessorFn: (row) => row.relatedCompany.displayName,
        header: t('customers.companyLinks.columns.company', 'Company'),
        enableSorting: true,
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
        id: 'relationship',
        accessorFn: (row) => row.label,
        header: t('customers.companyLinks.columns.relationship', 'Relationship'),
        enableSorting: false,
        meta: { truncate: false },
        cell: (info) => {
          const row = info.row.original
          const typeName = row.linkType.name
          return (
            <div className="flex max-w-sm flex-col items-start gap-1 whitespace-normal break-words">
              <Tag variant="neutral" shape="square" className="h-auto min-h-6 py-0.5 text-left">
                {row.label}
              </Tag>
              {typeName && typeName !== row.label ? (
                <span className="text-xs text-muted-foreground">{typeName}</span>
              ) : null}
            </div>
          )
        },
      },
    ],
    [t],
  )

  const pagination: PaginationProps = {
    page,
    pageSize: PAGE_SIZE,
    total,
    totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    onPageChange: setPage,
  }
  const isFiltered = Boolean(appliedSearch || linkTypeFilter)
  const typeFilterLabel = t('customers.companyLinks.filters.type', 'Relationship type')

  const toolbar = (
    <FilterBar
      searchValue={search}
      onSearchChange={setSearch}
      searchPlaceholder={t('customers.companyLinks.searchPlaceholder', 'Search relationships…')}
      searchTrailing={
        types.length > 1 ? (
          <Select
            value={linkTypeFilter ?? ALL_LINK_TYPES}
            onValueChange={(next) => setLinkTypeFilter(next === ALL_LINK_TYPES ? null : next)}
          >
            <SelectTrigger aria-label={typeFilterLabel} className="w-44 sm:w-56" data-testid="company-links-type-filter">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_LINK_TYPES}>
                {t('customers.companyLinks.filters.allTypes', 'All relationship types')}
              </SelectItem>
              {types.map((type) => (
                <SelectItem key={type.id} value={type.id}>
                  {type.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null
      }
    />
  )

  const retryButton = (
    <Button type="button" variant="outline" onClick={reload}>
      {t('customers.companyLinks.retry', 'Retry')}
    </Button>
  )

  return (
    <section
      aria-label={t('customers.companyLinks.title', 'Relationships')}
      className="space-y-4"
      data-testid="company-links-section"
    >
      {typesStatus === 'failed' ? (
        <div data-testid="company-links-types-error">
          <ErrorMessage label={typesLoadErrorLabel} action={retryButton} />
        </div>
      ) : null}
      {!loaded && loading ? (
        <LoadingMessage label={t('customers.companyLinks.loading', 'Loading relationships…')} />
      ) : error ? (
        <ErrorMessage label={error} action={retryButton} />
      ) : total === 0 && !isFiltered ? (
        typesStatus === 'failed' ? null : typesStatus === 'ready' && types.length === 0 ? (
          <TabEmptyState
            title={t('customers.companyLinks.emptyTitle', 'No relationships yet')}
            description={
              canOpenSettings
                ? t('customers.companyLinks.emptyNoTypesSettings', 'No relationship types are defined yet. Add one in the customer settings to start relating companies.')
                : t('customers.companyLinks.emptyNoTypesAdmin', 'No relationship types are defined yet. Ask an administrator to add one in the customer settings.')
            }
          >
            {canOpenSettings ? (
              <Button asChild variant="outline" size="sm">
                <Link href={COMPANY_LINK_TYPE_SETTINGS_HREF} data-testid="company-links-open-settings">
                  {t('customers.companyLinks.actions.openSettings', 'Open customer settings')}
                </Link>
              </Button>
            ) : null}
          </TabEmptyState>
        ) : (
          <TabEmptyState
            title={t('customers.companyLinks.emptyTitle', 'No relationships yet')}
            description={t('customers.companyLinks.emptyDescription', 'Record partners, franchise networks and other links between companies.')}
            actionLabel={canAdd ? t('customers.companyLinks.actions.add', 'Add relationship') : undefined}
            onAction={canAdd ? openAdd : undefined}
          />
        )
      ) : (
        <DataTable<CompanyLinkRow>
          embedded
          data={rows}
          columns={columns}
          isLoading={loading}
          pagination={pagination}
          sortable
          manualSorting
          sorting={sorting}
          onSortingChange={setSorting}
          toolbar={toolbar}
          stickyActionsColumn
          emptyState={<p className="py-6 text-center text-sm text-muted-foreground">{t('customers.companyLinks.noMatches', 'No relationships match the filters.')}</p>}
          rowActions={
            canManage
              ? (row) => (
                  <RowActions
                    items={[
                      { id: 'edit', label: t('customers.companyLinks.actions.edit', 'Edit'), onSelect: () => setDialog({ open: true, link: row }) },
                      { id: 'delete', label: t('customers.companyLinks.actions.remove', 'Remove'), destructive: true, onSelect: () => void handleRemove(row) },
                    ]}
                  />
                )
              : undefined
          }
        />
      )}
      {canManage ? (
        <CompanyLinkDialog
          open={dialog.open}
          companyId={companyId}
          companyName={companyName}
          organizationId={companyOrganizationId}
          link={dialog.link}
          types={types}
          onOpenChange={(open) => { if (!open) setDialog((current) => ({ ...current, open: false })) }}
          onSubmit={handleSubmit}
        />
      ) : null}
      {ConfirmDialogElement}
    </section>
  )
}

export default CompanyLinksSection
