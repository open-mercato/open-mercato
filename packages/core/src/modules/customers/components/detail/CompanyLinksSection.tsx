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
import { useLiveRefetch } from '@open-mercato/ui/backend/injection/useLiveRefetch'
import type { AppEventPayload } from '@open-mercato/shared/modules/widgets/injection'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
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
  companyLinkTypeSettingsHref,
  isCompanyLinkRuleRejection,
  normalizeCompanyLinkRow,
  readCompanyLinkErrorCode,
  reportCompanyLinkFailure,
  type CompanyLinkRow,
  type CompanyLinkTypeOption,
} from './companyLinkTypes'
import { loadAllCompanyLinkTypes } from './loadCompanyLinkTypes'

const PAGE_SIZE = 20
const MAX_SEARCH_LENGTH = 200
const LIVE_REFRESH_WINDOW_MS = 500
const LINKS_ENDPOINT = '/api/customers/company-links'
const ALL_LINK_TYPES = 'all'
const DEFAULT_SORTING: SortingState = [{ id: 'relatedCompany', desc: false }]

function relatedCompanyHref(companyId: string): string {
  return `/backend/customers/companies-v2/${encodeURIComponent(companyId)}?tab=relationships`
}

type GuardedMutationRunner = <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>) => Promise<T>

type LinksPayload = { items?: unknown[]; total?: number; page?: number; pageSize?: number; totalPages?: number; organizationInScope?: boolean }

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
      type.updatedAt === other.updatedAt &&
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
  const [totalIsFiltered, setTotalIsFiltered] = React.useState(false)
  const [page, setPage] = React.useState(1)
  const [search, setSearch] = React.useState('')
  const [linkTypeFilter, setLinkTypeFilter] = React.useState<string | null>(null)
  const [sorting, setSorting] = React.useState<SortingState>(DEFAULT_SORTING)
  const [loading, setLoading] = React.useState(true)
  const [loaded, setLoaded] = React.useState(false)
  const [organizationInScope, setOrganizationInScope] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [dialog, setDialog] = React.useState<LinkDialogState>({ open: false, link: null })
  const unnamedCompanyLabel = t('customers.deals.list.unnamedCompany', 'Unnamed company')
  const loadErrorLabel = t('customers.companyLinks.errors.loadFailed', 'Failed to load the company relationships.')
  const typesLoadErrorLabel = t('customers.companyLinkTypes.errors.loadFailed', 'Failed to load relationship types.')
  const appliedSearch = search.trim().slice(0, MAX_SEARCH_LENGTH)
  const sortParam = sorting[0]?.desc ? 'name-desc' : 'name-asc'

  const reload = React.useCallback(() => setReloadToken((value) => value + 1), [])
  const onTotalChangeRef = React.useRef(onTotalChange)
  React.useEffect(() => {
    onTotalChangeRef.current = onTotalChange
  }, [onTotalChange])
  const unfilteredTotalRef = React.useRef<number | null>(null)
  React.useEffect(() => {
    unfilteredTotalRef.current = null
  }, [companyId])
  const reportTotal = React.useCallback((next: number) => {
    unfilteredTotalRef.current = next
    onTotalChangeRef.current?.(next)
  }, [])
  const adjustTotal = React.useCallback(
    (delta: number) => {
      if (unfilteredTotalRef.current !== null) reportTotal(Math.max(0, unfilteredTotalRef.current + delta))
    },
    [reportTotal],
  )
  const closeDialog = React.useCallback(() => setDialog((current) => ({ ...current, open: false })), [])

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
      .catch((err: unknown) => {
        if (cancelled) return
        reportCompanyLinkFailure('customers.company_link_types_load_failed', err)
        setTypesStatus('failed')
      })
    return () => {
      cancelled = true
    }
  }, [companyOrganizationId, reloadToken, typesLoadErrorLabel])

  React.useEffect(() => {
    if (!linkTypeFilter || typesStatus === 'loading') return
    if (types.length <= 1 || !types.some((type) => type.id === linkTypeFilter)) setLinkTypeFilter(null)
  }, [linkTypeFilter, types, typesStatus])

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
        setRows(items.map((item) => normalizeCompanyLinkRow(item as Record<string, unknown>, unnamedCompanyLabel)).filter((row): row is CompanyLinkRow => row !== null))
        const nextTotal = typeof payload?.total === 'number' ? payload.total : 0
        setTotal(nextTotal)
        setTotalIsFiltered(Boolean(appliedSearch || linkTypeFilter))
        setOrganizationInScope(payload?.organizationInScope !== false)
        if (typeof payload?.page === 'number' && payload.page !== page) setPage(payload.page)
        if (!appliedSearch && !linkTypeFilter) reportTotal(nextTotal)
        setLoaded(true)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        reportCompanyLinkFailure('customers.company_links_load_failed', err)
        setError(err instanceof Error ? err.message : loadErrorLabel)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [appliedSearch, companyId, linkTypeFilter, loadErrorLabel, page, reloadToken, reportTotal, sortParam, unnamedCompanyLabel])

  const involvesCompany = React.useCallback(
    (event: AppEventPayload) => {
      const payload = event.payload as { sourceCompanyEntityId?: unknown; targetCompanyEntityId?: unknown } | null | undefined
      return payload?.sourceCompanyEntityId === companyId || payload?.targetCompanyEntityId === companyId
    },
    [companyId],
  )

  useLiveRefetch('customers.company_link.*', reload, { filter: involvesCompany, deps: [involvesCompany, reload], coalesceMs: LIVE_REFRESH_WINDOW_MS })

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
      const displayedType = {
        linkTypeId: input.type.id,
        ...(input.type.updatedAt ? { linkTypeUpdatedAt: input.type.updatedAt } : {}),
      }
      const body: Record<string, unknown> = link
        ? { id: link.id, ...displayedType, ...(directed ? endpoints : {}) }
        : { ...(companyOrganizationId ? { organizationId: companyOrganizationId } : {}), ...displayedType, ...endpoints }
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
        const refreshAfterConflict = () => {
          closeDialog()
          reload()
        }
        if (surfaceRecordConflict(err, t, { onRefresh: refreshAfterConflict })) return { ok: false }
        if (!isCompanyLinkRuleRejection(err)) reportCompanyLinkFailure('customers.company_link_save_failed', err)
        const errorCode = readCompanyLinkErrorCode(err)
        if (errorCode === 'company_link_type_changed') {
          reload()
          return {
            ok: false,
            directionOutdated: true,
            message: t(
              'customers.companyLinks.errors.typeChanged',
              'This relationship type changed while the form was open. Check the type and the direction, then save again.',
            ),
          }
        }
        if (errorCode === 'company_link_type_not_found') reload()
        if (errorCode === 'company_link_parent_exists') {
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
      if (!link) adjustTotal(1)
      reload()
      return { ok: true }
    },
    [adjustTotal, closeDialog, companyId, companyName, companyOrganizationId, reload, runGuardedMutation, t],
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
        if (!isCompanyLinkRuleRejection(err)) reportCompanyLinkFailure('customers.company_link_delete_failed', err)
        flash(err instanceof Error && err.message.trim() ? err.message : failure, 'error')
        return
      }
      flash(t('customers.companyLinks.flash.deleted', 'Relationship removed'), 'success')
      adjustTotal(-1)
      reload()
    },
    [adjustTotal, confirm, reload, runGuardedMutation, t],
  )

  const canEdit = canManage && types.length > 0
  const renderRowActions = React.useCallback(
    (row: CompanyLinkRow) => (
      <RowActions
        items={[
          ...(canEdit
            ? [{ id: 'edit', label: t('customers.companyLinks.actions.edit', 'Edit'), onSelect: () => setDialog({ open: true, link: row }) }]
            : []),
          { id: 'delete', label: t('customers.companyLinks.actions.remove', 'Remove'), destructive: true, onSelect: () => void handleRemove(row) },
        ]}
      />
    ),
    [canEdit, handleRemove, t],
  )

  const columns = React.useMemo<ColumnDef<CompanyLinkRow>[]>(
    () => [
      {
        id: 'relatedCompany',
        accessorFn: (row) => row.relatedCompany.displayName,
        header: t('customers.companyLinks.columns.company', 'Company'),
        enableSorting: true,
        meta: { truncate: false },
        cell: (info) => {
          const row = info.row.original
          return (
            <div className="flex items-center gap-2">
              <div className="min-w-40 max-w-56 md:min-w-0 md:max-w-md">
                <Link
                  href={relatedCompanyHref(row.relatedCompany.id)}
                  className="whitespace-normal break-words font-medium text-foreground hover:underline"
                  onClick={(event) => event.stopPropagation()}
                >
                  {row.relatedCompany.displayName}
                </Link>
              </div>
              {canManage ? (
                <div className="md:hidden" data-actions-cell data-testid="company-link-row-actions-inline">
                  {renderRowActions(row)}
                </div>
              ) : null}
            </div>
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
    [canManage, renderRowActions, t],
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
            <SelectTrigger aria-label={typeFilterLabel} className="w-32 sm:w-56" data-testid="company-links-type-filter">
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

  const organizationOutOfScopeLabel = t(
    'customers.companyLinks.organizationOutOfScope',
    'This company belongs to an organization outside the current selection. Switch to its organization to add or edit relationships.',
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
      {canManage && !organizationInScope && !error && rows.length > 0 ? (
        <Alert status="information">
          <AlertDescription>{organizationOutOfScopeLabel}</AlertDescription>
        </Alert>
      ) : null}
      {!loaded && loading ? (
        <LoadingMessage label={t('customers.companyLinks.loading', 'Loading relationships…')} />
      ) : error ? (
        <ErrorMessage label={error} action={retryButton} />
      ) : total === 0 && !isFiltered && !totalIsFiltered ? (
        typesStatus === 'failed' ? null : canManage && !organizationInScope ? (
          <TabEmptyState
            title={t('customers.companyLinks.emptyTitle', 'No relationships yet')}
            description={organizationOutOfScopeLabel}
          />
        ) : typesStatus === 'ready' && types.length === 0 ? (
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
                <Link href={companyLinkTypeSettingsHref(companyOrganizationId)} data-testid="company-links-open-settings">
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
          onSortingChange={(next) => setSorting(next.length ? next : DEFAULT_SORTING)}
          toolbar={toolbar}
          stickyActionsColumn
          emptyState={<p className="py-6 text-center text-sm text-muted-foreground">{t('customers.companyLinks.noMatches', 'No relationships match the filters.')}</p>}
          rowActions={canManage ? renderRowActions : undefined}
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
          onOpenChange={(open) => { if (!open) closeDialog() }}
          onSubmit={handleSubmit}
        />
      ) : null}
      {ConfirmDialogElement}
    </section>
  )
}

export default CompanyLinksSection
