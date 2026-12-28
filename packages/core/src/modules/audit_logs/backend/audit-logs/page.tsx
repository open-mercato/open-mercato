'use client'

import React from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tabs, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { ActionLogItem } from '../../components/AuditLogsActions'
import { AuditLogsActions } from '../../components/AuditLogsActions'
import { ActionLogDetailsDialog } from '../../components/ActionLogDetailsDialog'
import type { AccessLogItem, AccessLogRetentionPolicy } from '../../components/AccessLogsTable'
import { AccessLogsTable } from '../../components/AccessLogsTable'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import type { DataTableExportConfig } from '@open-mercato/ui/backend/DataTable'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('audit_logs').child({ component: 'audit-logs-page' })

type ActionLogResponse = {
  items: ActionLogItem[]
  canViewTenant: boolean
  page: number
  pageSize: number
  total: number
  totalPages: number
  totalIsCapped?: boolean
}

type AccessLogResponse = {
  items: AccessLogItem[]
  canViewTenant: boolean
  page: number
  pageSize: number
  total: number
  totalPages: number
  totalIsCapped?: boolean
  retention?: AccessLogRetentionPolicy
}

type TabOption = 'actions' | 'access'

const DEFAULT_PAGE_SIZE = 50
const ACCESS_ACTOR_SCOPE_ALL = 'all'
const ACCESS_ACTOR_SCOPE_SELF = 'self'

function readFilterText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}
const LOG_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export default function AuditLogsPage() {
  const t = useT()
  const [tab, setTab] = React.useState<TabOption>('actions')
  const [actions, setActions] = React.useState<ActionLogItem[]>([])
  const [accessLogs, setAccessLogs] = React.useState<AccessLogItem[]>([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [undoableOnly, setUndoableOnly] = React.useState(false)
  const [actionsPage, setActionsPage] = React.useState(1)
  const [actionsPageSize, setActionsPageSize] = React.useState(DEFAULT_PAGE_SIZE)
  const [actionsTotal, setActionsTotal] = React.useState(0)
  const [actionsTotalPages, setActionsTotalPages] = React.useState(1)
  const [actionsTotalIsCapped, setActionsTotalIsCapped] = React.useState(false)
  const actionsPageSizeRef = React.useRef(DEFAULT_PAGE_SIZE)
  const [accessPage, setAccessPage] = React.useState(1)
  const [accessPageSize, setAccessPageSize] = React.useState(DEFAULT_PAGE_SIZE)
  const [accessTotal, setAccessTotal] = React.useState(0)
  const [accessTotalPages, setAccessTotalPages] = React.useState(1)
  const [accessTotalIsCapped, setAccessTotalIsCapped] = React.useState(false)
  const accessPageSizeRef = React.useRef(DEFAULT_PAGE_SIZE)
  const [accessFilters, setAccessFilters] = React.useState<FilterValues>({})
  const [canViewTenantAccess, setCanViewTenantAccess] = React.useState(false)
  const [accessRetention, setAccessRetention] = React.useState<AccessLogRetentionPolicy | null>(null)
  const searchParams = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const requestedLogId = searchParams?.get('logId') ?? null
  const [linkedEntry, setLinkedEntry] = React.useState<ActionLogItem | null>(null)

  React.useEffect(() => {
    if (!requestedLogId || !LOG_ID_PATTERN.test(requestedLogId)) {
      setLinkedEntry(null)
      return
    }
    let cancelled = false
    const params = new URLSearchParams({ ids: requestedLogId, pageSize: '1' })
    readApiResultOrThrow<ActionLogResponse>(
      `/api/audit_logs/audit-logs/actions?${params.toString()}`,
      undefined,
      { errorMessage: t('audit_logs.error.load') },
    )
      .then((result) => {
        if (cancelled) return
        const entry = (result.items ?? []).find((item) => item.id === requestedLogId) ?? null
        setLinkedEntry(entry)
        if (!entry) setError(t('audit_logs.error.entry_not_found'))
      })
      .catch((err) => {
        if (cancelled) return
        logger.error('Failed to load linked audit entry', { err })
        setError(t('audit_logs.error.load'))
      })
    return () => {
      cancelled = true
    }
  }, [requestedLogId, t])

  const fetchActions = React.useCallback(async (page: number, pageSize: number) => {
    const params = new URLSearchParams()
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    if (undoableOnly) params.set('undoableOnly', 'true')
    return readApiResultOrThrow<ActionLogResponse>(
      `/api/audit_logs/audit-logs/actions?${params.toString()}`,
      undefined,
      { errorMessage: t('audit_logs.error.load') },
    )
  }, [undoableOnly, t])

  const fetchAccess = React.useCallback(async (page: number, pageSize: number) => {
    const params = new URLSearchParams()
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    if (readFilterText(accessFilters.actorScope) === ACCESS_ACTOR_SCOPE_ALL) {
      params.set('actorScope', ACCESS_ACTOR_SCOPE_ALL)
    }
    const resourceKind = readFilterText(accessFilters.resourceKind)
    if (resourceKind) params.set('resourceKind', resourceKind)
    const accessType = readFilterText(accessFilters.accessType)
    if (accessType) params.set('accessType', accessType)
    return readApiResultOrThrow<AccessLogResponse>(
      `/api/audit_logs/audit-logs/access?${params.toString()}`,
      undefined,
      { errorMessage: t('audit_logs.error.load') },
    )
  }, [accessFilters, t])

  const loadAll = React.useCallback(async (
    actionPage: number, actionPageSize: number,
    accessPageNum: number, accessPageSizeNum: number,
  ) => {
    const [actionsRes, accessRes] = await Promise.all([
      fetchActions(actionPage, actionPageSize),
      fetchAccess(accessPageNum, accessPageSizeNum),
    ])
    setActions(actionsRes.items ?? [])
    setActionsPage(actionsRes.page ?? actionPage)
    setActionsPageSize((prev) => {
      const resolved = actionsRes.pageSize ?? actionPageSize
      actionsPageSizeRef.current = resolved
      return resolved === prev ? prev : resolved
    })
    setActionsTotal(actionsRes.total ?? (actionsRes.items?.length ?? 0))
    setActionsTotalPages(actionsRes.totalPages ?? 1)
    setActionsTotalIsCapped(actionsRes.totalIsCapped === true)
    setAccessLogs(accessRes.items ?? [])
    setCanViewTenantAccess(accessRes.canViewTenant === true)
    setAccessRetention(accessRes.retention ?? null)
    const resolvedPage = accessRes.page ?? accessPageNum
    const resolvedPageSize = accessRes.pageSize ?? accessPageSizeNum
    const resolvedTotal = accessRes.total ?? (accessRes.items?.length ?? 0)
    const resolvedTotalPages = accessRes.totalPages ?? Math.max(1, Math.ceil((resolvedTotal || 0) / (resolvedPageSize || 1)))
    setAccessPage(resolvedPage)
    setAccessPageSize((prev) => {
      if (resolvedPageSize === prev) {
        accessPageSizeRef.current = prev
        return prev
      }
      accessPageSizeRef.current = resolvedPageSize
      return resolvedPageSize
    })
    setAccessTotal(resolvedTotal)
    setAccessTotalPages(resolvedTotalPages)
    setAccessTotalIsCapped(accessRes.totalIsCapped === true)
  }, [fetchActions, fetchAccess])

  const loadWithState = React.useCallback(async (
    actionPage: number, actionPageSize: number,
    accessPageNum: number, accessPageSizeNum: number,
  ) => {
    setLoading(true)
    setError(null)
    try {
      await loadAll(actionPage, actionPageSize, accessPageNum, accessPageSizeNum)
    } catch (err) {
      logger.error('Failed to load audit logs', { err })
      setError(t('audit_logs.error.load'))
    } finally {
      setLoading(false)
    }
  }, [loadAll, t])

  React.useEffect(() => {
    setActionsPage(1)
    setAccessPage(1)
    void loadWithState(1, actionsPageSizeRef.current, 1, accessPageSizeRef.current)
  }, [loadWithState, undoableOnly])

  const renderRefreshButton = React.useCallback(() => (
    <Button
      variant="outline"
      size="sm"
      onClick={() => void loadWithState(actionsPage, actionsPageSize, accessPage, accessPageSize)}
      disabled={loading}
    >
      {loading ? t('audit_logs.common.refreshing') : t('audit_logs.common.refresh')}
    </Button>
  ), [loadWithState, actionsPage, actionsPageSize, accessPage, accessPageSize, loading, t])

  const handleUndoError = React.useCallback((reason?: string) => {
    setError(reason || t('audit_logs.error.undo'))
  }, [t])
  const handleRedoError = React.useCallback((reason?: string) => {
    setError(reason || t('audit_logs.error.redo'))
  }, [t])

  const handleActionsPageChange = React.useCallback((nextPage: number) => {
    const totalPages = actionsTotalPages || 1
    const normalized = Math.max(1, Math.min(nextPage, totalPages))
    void loadWithState(normalized, actionsPageSizeRef.current, accessPage, accessPageSizeRef.current)
  }, [actionsTotalPages, loadWithState, accessPage])

  const handleAccessPageChange = React.useCallback((nextPage: number) => {
    const totalPages = accessTotalPages || 1
    const normalized = Math.max(1, Math.min(nextPage, totalPages))
    void loadWithState(actionsPage, actionsPageSizeRef.current, normalized, accessPageSizeRef.current)
  }, [accessTotalPages, loadWithState, actionsPage])

  const accessFilterDefs = React.useMemo<FilterDef[]>(() => {
    const defs: FilterDef[] = []
    if (canViewTenantAccess) {
      defs.push({
        id: 'actorScope',
        label: t('audit_logs.access.filters.actor_scope'),
        type: 'select',
        options: [
          { value: ACCESS_ACTOR_SCOPE_SELF, label: t('audit_logs.access.filters.actor_scope_self') },
          { value: ACCESS_ACTOR_SCOPE_ALL, label: t('audit_logs.access.filters.actor_scope_all') },
        ],
      })
    }
    defs.push(
      {
        id: 'resourceKind',
        label: t('audit_logs.access.filters.resource_kind'),
        type: 'text',
        placeholder: t('audit_logs.access.filters.resource_kind_placeholder'),
      },
      {
        id: 'accessType',
        label: t('audit_logs.access.filters.access_type'),
        type: 'text',
      },
    )
    return defs
  }, [canViewTenantAccess, t])

  const accessFilterValues = React.useMemo<FilterValues>(() => {
    if (!canViewTenantAccess || readFilterText(accessFilters.actorScope)) return accessFilters
    return { ...accessFilters, actorScope: ACCESS_ACTOR_SCOPE_SELF }
  }, [accessFilters, canViewTenantAccess])

  const handleLinkedEntryClose = React.useCallback(() => {
    setLinkedEntry(null)
    if (!searchParams?.has('logId')) return
    const nextParams = new URLSearchParams(searchParams.toString())
    nextParams.delete('logId')
    const query = nextParams.toString()
    router.replace(query ? `${pathname}?${query}` : pathname)
  }, [pathname, router, searchParams])

  const exporter = React.useMemo<DataTableExportConfig>(() => ({
    disabled: loading,
    sections: (['comma', 'semicolon'] as const).map((delimiter) => ({
      title: t(`audit_logs.export.${delimiter}`),
      description: t('audit_logs.export.description'),
      formats: ['csv'],
      getUrl: () => {
        const params = new URLSearchParams({ csvDelimiter: delimiter })
        if (undoableOnly) params.set('undoableOnly', 'true')
        return `/api/audit_logs/audit-logs/actions/export?${params.toString()}`
      },
    })),
  }), [loading, undoableOnly, t])

  const headerExtras = (
    <>
      {renderRefreshButton()}
      <label className="flex items-center gap-2 rounded border border-transparent px-2 py-1 text-sm text-muted-foreground">
        <span>{t('audit_logs.filters.undoable_only')}</span>
        <input
          type="checkbox"
          className="h-4 w-4 rounded border border-input"
          checked={undoableOnly}
          onChange={(e) => setUndoableOnly(e.target.checked)}
        />
      </label>
    </>
  )

  return (
    <Page>
      <PageHeader title={t('audit_logs.nav.title')} />
      <PageBody>
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as TabOption)}
          variant="underline"
          className="mb-6"
        >
          <TabsList className="w-full flex-wrap" aria-label={t('audit_logs.tabs.label')}>
            <TabsTrigger value="actions">{t('audit_logs.actions.title')}</TabsTrigger>
            <TabsTrigger value="access">{t('audit_logs.access.title')}</TabsTrigger>
          </TabsList>
        </Tabs>

        {error && <div className="mb-4 rounded-md border border-status-error-border bg-status-error-bg p-3 text-sm text-status-error-text">{error}</div>}

        {tab === 'actions' && (
          <AuditLogsActions
            items={actions}
            onRefresh={() => loadWithState(actionsPage, actionsPageSize, accessPage, accessPageSize)}
            isLoading={loading}
            headerExtras={headerExtras}
            exporter={exporter}
            onUndoError={handleUndoError}
            onRedoError={handleRedoError}
            pagination={{
              page: actionsPage,
              pageSize: actionsPageSize,
              total: actionsTotal,
              totalPages: actionsTotalPages,
              totalIsCapped: actionsTotalIsCapped,
              onPageChange: handleActionsPageChange,
            }}
          />
        )}

        {tab === 'access' && (
          <AccessLogsTable
            items={accessLogs}
            isLoading={loading}
            actions={renderRefreshButton()}
            retention={accessRetention}
            filters={accessFilterDefs}
            filterValues={accessFilterValues}
            onFiltersApply={setAccessFilters}
            onFiltersClear={() => setAccessFilters({})}
            pagination={{
              page: accessPage,
              pageSize: accessPageSize,
              total: accessTotal,
              totalPages: accessTotalPages,
              totalIsCapped: accessTotalIsCapped,
              onPageChange: handleAccessPageChange,
            }}
          />
        )}
        {linkedEntry ? (
          <ActionLogDetailsDialog item={linkedEntry} onClose={handleLinkedEntryClose} />
        ) : null}
      </PageBody>
    </Page>
  )
}
