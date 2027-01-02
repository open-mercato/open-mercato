"use client"

import * as React from 'react'
import { Clock, Search } from 'lucide-react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { todayInZone } from '@open-mercato/ui/primitives/date-format'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { useEffectiveDetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import type { SectionAction, TabEmptyStateConfig } from '@open-mercato/ui/backend/detail'
import { Button } from '@open-mercato/ui/primitives/button'
import { Kbd } from '@open-mercato/ui/primitives/kbd'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { ActivityTimelineFilters } from './ActivityTimelineFilters'
import { ActivityTimeline } from './ActivityTimeline'
import { useActivityDelete } from './hooks/useActivityDelete'
import { useDetailGuardedMutation } from './hooks/useDetailGuardedMutation'
import { useInteractionUndoRefresh } from './hooks/useInteractionUndoRefresh'
import { runGuardedActivityWrite, type RetryAwareMutationRunner } from './activityRefresh'
import { resolveAuthorUserNames } from './authorUserLookup'
import type { ActivitySummary, InteractionSummary } from './types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('customers')

export type ActivitiesSectionProps = {
  entityId: string | null
  entityName?: string | null
  dealId?: string | null
  useCanonicalInteractions?: boolean
  addActionLabel: string
  emptyState: TabEmptyStateConfig
  onActionChange?: (action: SectionAction | null) => void
  onLoadingChange?: (isLoading: boolean) => void
  onDataRefresh?: () => void
  dealOptions?: Array<{ id: string; label: string }>
  entityOptions?: Array<{ id: string; label: string }>
  defaultEntityId?: string | null
  /**
   * @deprecated Omitting `runGuardedMutation` is deprecated (earliest-removal=0.14.0);
   * when omitted, writes still execute through an internal `useGuardedMutation` bridge.
   */
  runGuardedMutation?: RetryAwareMutationRunner
  refreshKey?: number
  onEditActivity?: (activity: InteractionSummary) => void
  /** Hides the row write actions for a user who cannot manage interactions. */
  readOnly?: boolean
  canViewLegacyActivities?: boolean
  canViewInteractions?: boolean
  canMarkDone?: boolean
  /** Interaction type hidden from the timeline by default ('task'). Pass null or an empty string to disable the exclusion. */
  excludeInteractionType?: string | null
  /** Sends the search term and a sort choice to the interactions API, shows the sort control and surfaces failed interaction loads as an error with retry. Callers that omit it keep the local filter over loaded rows. */
  serverHistoryControls?: boolean
  /** When true on a person timeline, also includes interactions referencing this person in linked_entities. */
  includeLinked?: boolean
}

type HistorySortMode = 'recent' | 'title-asc' | 'title-desc'

type CanonicalPages = { items: InteractionSummary[]; cursor?: string }
type HistoryPages = {
  scope: string
  key: string
  depth: number
  browse: CanonicalPages
  search: CanonicalPages | null
  legacy: InteractionSummary[]
  legacyTotalPages: number
}

type CanonicalInteractionsResponse = { items?: InteractionSummary[]; nextCursor?: string }

const SEARCH_DEBOUNCE_MS = 300

function toDateOnly(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : todayInZone(undefined, date)
}

function normalizeLegacyActivity(activity: ActivitySummary): InteractionSummary {
  return {
    id: activity.id,
    interactionType: activity.activityType,
    title: activity.subject ?? null,
    body: activity.body ?? null,
    bodyFormat: activity.bodyFormat,
    status: 'done',
    scheduledAt: null,
    occurredAt: activity.occurredAt ?? null,
    priority: null,
    authorUserId: activity.authorUserId ?? null,
    ownerUserId: null,
    appearanceIcon: activity.appearanceIcon ?? null,
    appearanceColor: activity.appearanceColor ?? null,
    source: 'legacy-activity',
    entityId: activity.entityId ?? null,
    dealId: activity.dealId ?? null,
    organizationId: null,
    tenantId: null,
    authorName: activity.authorName ?? null,
    authorEmail: activity.authorEmail ?? null,
    dealTitle: activity.dealTitle ?? null,
    customValues: activity.customValues ?? null,
    createdAt: activity.createdAt,
    updatedAt: activity.updatedAt ?? activity.createdAt,
  }
}

function sortTimelineActivities(items: InteractionSummary[]): InteractionSummary[] {
  const now = Date.now()
  return [...items].sort((left, right) => {
    const leftScheduled = left.scheduledAt ? new Date(left.scheduledAt).getTime() : Number.NaN
    const rightScheduled = right.scheduledAt ? new Date(right.scheduledAt).getTime() : Number.NaN
    const leftIsPlanned = left.status === 'planned' && Number.isFinite(leftScheduled)
    const rightIsPlanned = right.status === 'planned' && Number.isFinite(rightScheduled)
    const leftIsUpcoming = leftIsPlanned && leftScheduled >= now
    const rightIsUpcoming = rightIsPlanned && rightScheduled >= now

    if (leftIsUpcoming !== rightIsUpcoming) {
      return leftIsUpcoming ? -1 : 1
    }

    if (leftIsUpcoming && rightIsUpcoming) {
      if (leftScheduled === rightScheduled) return left.id.localeCompare(right.id)
      return leftScheduled - rightScheduled
    }

    const leftTime = left.occurredAt ?? left.scheduledAt ?? null
    const rightTime = right.occurredAt ?? right.scheduledAt ?? null
    if (!leftTime || !rightTime) {
      if (leftTime !== rightTime) return leftTime ? -1 : 1
      return right.id.localeCompare(left.id)
    }
    const compare = rightTime.localeCompare(leftTime)
    if (compare !== 0) return compare
    return right.id.localeCompare(left.id)
  })
}

function sortHistoryActivities(items: InteractionSummary[], sortMode: HistorySortMode): InteractionSummary[] {
  if (sortMode === 'recent') return sortTimelineActivities(items)
  return [...items].sort((left, right) => {
    const leftTitle = (left.title ?? left.body ?? left.interactionType ?? '').toLowerCase()
    const rightTitle = (right.title ?? right.body ?? right.interactionType ?? '').toLowerCase()
    return sortMode === 'title-asc'
      ? leftTitle.localeCompare(rightTitle)
      : rightTitle.localeCompare(leftTitle)
  })
}

function matchesLoadedActivity(activity: InteractionSummary, lowercaseTerm: string): boolean {
  const haystack = [
    activity.title,
    activity.body,
    activity.authorName,
    activity.dealTitle,
    activity.interactionType,
  ]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join(' ')
    .toLowerCase()
  return haystack.includes(lowercaseTerm)
}

function dedupeActivitiesById(items: InteractionSummary[]): InteractionSummary[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
}

export function ActivitiesSection({
  entityId,
  entityName,
  dealId,
  useCanonicalInteractions = false,
  onActionChange,
  onLoadingChange,
  onDataRefresh,
  refreshKey,
  onEditActivity,
  readOnly: readOnlyProp = false,
  runGuardedMutation,
  excludeInteractionType = 'task',
  canViewLegacyActivities = true,
  canViewInteractions = true,
  canMarkDone = true,
  serverHistoryControls = false,
  includeLinked = false,
}: ActivitiesSectionProps) {
  const readOnly = useEffectiveDetailReadOnly(readOnlyProp)
  const t = useT()
  const { payload: chrome, isReady: isChromeReady = true } = useBackendChrome()
  const canListAuthUsers = isChromeReady && hasFeature(chrome?.grantedFeatures, 'auth.users.list')
  const [filterTypes, setFilterTypes] = React.useState<string[]>([])
  const [filterDateFrom, setFilterDateFrom] = React.useState('')
  const [filterDateTo, setFilterDateTo] = React.useState('')
  const [searchTerm, setSearchTerm] = React.useState('')
  const [serverSearchTerm, setServerSearchTerm] = React.useState('')
  const [sortMode, setSortMode] = React.useState<HistorySortMode>('recent')
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [loadedRefreshKey, setLoadedRefreshKey] = React.useState(refreshKey)
  const [activities, setActivities] = React.useState<InteractionSummary[]>([])
  const [loading, setLoading] = React.useState(false)
  const [hasMore, setHasMore] = React.useState(false)
  const scopeVersion = useOrganizationScopeVersion()
  const authorNamesRef = React.useRef(new Map<string, string | null>())
  const pagesRef = React.useRef<HistoryPages | null>(null)
  const [countsRefreshKey, setCountsRefreshKey] = React.useState(0)
  const searchInputRef = React.useRef<HTMLInputElement>(null)
  const loadSequenceRef = React.useRef(0)

  React.useEffect(() => {
    if (!entityId) return
    function handleShortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key === '1') {
        event.preventDefault()
        searchInputRef.current?.focus()
      }
    }
    window.addEventListener('keydown', handleShortcut)
    return () => window.removeEventListener('keydown', handleShortcut)
  }, [entityId])

  React.useEffect(() => {
    if (!serverHistoryControls) return
    const nextTerm = searchTerm.trim()
    if (nextTerm === serverSearchTerm) return
    const timeout = window.setTimeout(() => {
      setServerSearchTerm(nextTerm)
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timeout)
  }, [searchTerm, serverHistoryControls, serverSearchTerm])

  const visibleActivities = React.useMemo(() => {
    const term = serverHistoryControls ? '' : searchTerm.trim().toLowerCase()
    if (!term) return activities
    return activities.filter((activity) => matchesLoadedActivity(activity, term))
  }, [activities, searchTerm, serverHistoryControls])

  React.useEffect(() => {
    onActionChange?.(null)
    return () => onActionChange?.(null)
  }, [onActionChange])

  React.useEffect(() => {
    onLoadingChange?.(loading)
  }, [loading, onLoadingChange])

  const loadActivities = React.useCallback(async (append = false) => {
    const loadSequence = loadSequenceRef.current + 1
    loadSequenceRef.current = loadSequence
    const isStale = () => loadSequence !== loadSequenceRef.current

    setLoadFailed(false)
    if (!entityId) {
      pagesRef.current = null
      setHasMore(false)
      setActivities([])
      setLoading(false)
      return
    }

    setLoading(true)
    try {
      const canonicalParams = new URLSearchParams({
        entityId,
        limit: '50',
        sortField: sortMode === 'recent' ? 'activityDate' : 'title',
        sortDir: sortMode === 'title-asc' ? 'asc' : 'desc',
      })
      // Hide the configured type (tasks by default — they have their own tab)
      // from the activity timeline, but lift the exclusion when the user
      // explicitly toggled that type's chip on (mirrors
      // `ActivityHistorySection.tsx` after the #1805 fix).
      if (excludeInteractionType && !filterTypes.includes(excludeInteractionType)) {
        canonicalParams.set('excludeInteractionType', excludeInteractionType)
      }
      if (includeLinked) canonicalParams.set('includeLinked', 'true')
      if (dealId) canonicalParams.set('dealId', dealId)
      if (filterTypes.length > 0) canonicalParams.set('type', filterTypes.join(','))
      if (filterDateFrom) canonicalParams.set('from', filterDateFrom)
      if (filterDateTo) canonicalParams.set('to', filterDateTo)

      const surfaceCanonicalFailure = useCanonicalInteractions || serverHistoryControls
      const scope = JSON.stringify([
        scopeVersion, entityId, dealId, includeLinked, useCanonicalInteractions, canViewInteractions, canViewLegacyActivities, canListAuthUsers,
      ])
      const key = JSON.stringify([scope, canonicalParams.toString(), serverSearchTerm, serverHistoryControls])
      const current = pagesRef.current?.key === key ? pagesRef.current : null
      if (pagesRef.current?.scope !== scope) {
        setActivities([])
        setHasMore(false)
      }
      if (!current) pagesRef.current = null
      // A host refresh or mutation rebuilds the visible depth from scratch.
      // An append resumes each stream separately, skipping exhausted streams.
      const previous = append ? current : null
      const depth = previous ? previous.depth + 1 : current?.depth ?? 1
      const fetchCanonicalPages = async (prior?: CanonicalPages | null, search?: string): Promise<CanonicalPages> => {
        if (!canViewInteractions) return { items: [], cursor: undefined }
        if (prior && !prior.cursor) return prior
        const items = prior ? [...prior.items] : []
        let cursor = prior?.cursor
        for (let page = previous?.depth ?? 0; page < depth; page++) {
          const params = new URLSearchParams(canonicalParams)
          if (search) params.set('search', search)
          if (cursor) params.set('cursor', cursor)
          const request = readApiResultOrThrow<CanonicalInteractionsResponse>(
            `/api/customers/interactions?${params.toString()}`,
          )
          const payload: CanonicalInteractionsResponse = await (surfaceCanonicalFailure
            ? request
            : request.catch(() => ({ items: [] })))
          if (isStale()) break
          items.push(...(Array.isArray(payload?.items) ? payload.items : []))
          cursor = typeof payload?.nextCursor === 'string' ? payload.nextCursor : undefined
          if (!cursor) break
        }
        return { items, cursor }
      }

      const legacyPages = useCanonicalInteractions || !canViewLegacyActivities
        ? []
        : previous
          ? (depth <= previous.legacyTotalPages ? [depth] : [])
          : Array.from({ length: depth }, (_, index) => index + 1)
      const fetchLegacyPage = (page: number) => {
        const params = new URLSearchParams({
          entityId,
          page: String(page),
          pageSize: '50',
          sortField: 'occurredAt',
          sortDir: 'desc',
        })
        if (dealId) params.set('dealId', dealId)
        return readApiResultOrThrow<{ items?: ActivitySummary[]; totalPages?: number }>(
          `/api/customers/activities?${params.toString()}`,
        ).catch(() => ({ items: [], totalPages: 1 }))
      }

      // Browse supplements server search with local author, deal and type matches.
      const lowercaseSearchTerm = serverSearchTerm.toLowerCase()
      const [browse, search, legacyPayloads] = await Promise.all([
        fetchCanonicalPages(previous?.browse),
        serverSearchTerm ? fetchCanonicalPages(previous?.search, serverSearchTerm) : null,
        Promise.all(legacyPages.map(fetchLegacyPage)),
      ])
      if (isStale()) return
      const legacyItems = previous ? [...previous.legacy] : []
      let legacyTotalPages = previous?.legacyTotalPages ?? 1
      for (const payload of legacyPayloads) {
        if (Array.isArray(payload?.items)) legacyItems.push(...payload.items.map(normalizeLegacyActivity))
        if (typeof payload?.totalPages === 'number') legacyTotalPages = payload.totalPages
      }
      pagesRef.current = { scope, key, depth, browse, search, legacy: legacyItems, legacyTotalPages }
      const canonicalItems = search
        ? [...search.items, ...browse.items.filter((item) => matchesLoadedActivity(item, lowercaseSearchTerm))]
        : browse.items
      const legacyFiltered = legacyItems.filter((entry) => {
        if (filterTypes.length > 0 && !filterTypes.includes(entry.interactionType)) return false
        const dateOnly = toDateOnly(entry.occurredAt ?? entry.scheduledAt)
        if ((filterDateFrom || filterDateTo) && !dateOnly) return false
        if (filterDateFrom && dateOnly < filterDateFrom) return false
        if (filterDateTo && dateOnly > filterDateTo) return false
        if (lowercaseSearchTerm && !matchesLoadedActivity(entry, lowercaseSearchTerm)) return false
        return true
      })

      const merged = dedupeActivitiesById([...canonicalItems, ...legacyFiltered])
      if (!previous) authorNamesRef.current.clear()
      const named = merged.map((item) => {
        const name = item.authorUserId && !item.authorName && authorNamesRef.current.get(item.authorUserId)
        return name ? { ...item, authorName: name } : item
      })
      setLoadedRefreshKey(refreshKey)
      setActivities(sortHistoryActivities(named, sortMode))
      setHasMore(Boolean(browse.cursor || search?.cursor) || legacyTotalPages > depth)
    } catch (error) {
      if (isStale()) return
      logger.error('customers.activities.history failed', { err: error })
      reportTelemetryError(error, { module: 'customers', code: 'customers.activity_history_load_failed' })
      setLoadFailed(true)
      setActivities([])
      setHasMore(false)
    } finally {
      if (!isStale()) setLoading(false)
    }
  }, [canListAuthUsers, canViewInteractions, canViewLegacyActivities, dealId, entityId, excludeInteractionType, filterDateFrom, filterDateTo, filterTypes, includeLinked, refreshKey, scopeVersion, useCanonicalInteractions, serverHistoryControls, serverSearchTerm, sortMode])

  const refreshAfterActivityChange = React.useCallback(async () => {
    // Hosts that supply a key advance it when refreshing sibling panels.
    if (refreshKey === undefined || !onDataRefresh) {
      await loadActivities()
      setCountsRefreshKey((current) => current + 1)
    }
    await onDataRefresh?.()
  }, [loadActivities, onDataRefresh, refreshKey])

  const effectiveRunGuardedMutation = useDetailGuardedMutation({
    runGuardedMutation,
    componentName: 'ActivitiesSection',
    contextId: `customers.activities-section:${entityId ?? dealId ?? 'global'}`,
    resourceKind: 'customers.interaction',
    resourceId: entityId ?? dealId ?? null,
  })

  const handleMarkDone = React.useCallback(async (activityId: string, updatedAt?: string | null) => {
    try {
      const operation = () =>
        withScopedApiRequestHeaders(buildOptimisticLockHeader(updatedAt ?? null), () =>
          apiCallOrThrow('/api/customers/interactions/complete', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: activityId, occurredAt: new Date().toISOString() }),
          }),
        )
      await runGuardedActivityWrite(
        effectiveRunGuardedMutation,
        operation,
        { id: activityId, status: 'done', operation: 'completeActivity' },
        refreshAfterActivityChange,
        'ActivitiesSection',
      )
      flash(t('customers.activities.actions.markDoneSuccess', 'Activity marked done'), 'success')
    } catch (err) {
      if (!surfaceRecordConflict(err, t)) {
        logger.warn('Mark done failed', { component: 'ActivitiesSection', activityId, err })
        flash(t('customers.activities.actions.markDoneError', 'Could not mark activity as done'), 'error')
        return
      }
    }
    try {
      await refreshAfterActivityChange()
    } catch (err) {
      logger.warn('Parent refresh after mark done failed', { component: 'ActivitiesSection', activityId, err })
    }
  }, [effectiveRunGuardedMutation, refreshAfterActivityChange, t])

  const { deleteActivity, canDeleteActivity, ConfirmDialogElement } = useActivityDelete({
    runMutation: effectiveRunGuardedMutation,
    onAfterDelete: refreshAfterActivityChange,
    logContext: 'ActivitiesSection',
  })

  useInteractionUndoRefresh(refreshAfterActivityChange, 'ActivitiesSection')

  React.useEffect(() => {
    loadActivities()
      .catch((err) => logger.warn('loadActivities failed', { component: 'ActivitiesSection', err }))
    return () => { loadSequenceRef.current += 1 }
  }, [loadActivities, refreshKey])

  React.useEffect(() => {
    if (!canListAuthUsers) return
    const unresolvedIds = new Set<string>()
    for (const a of activities) {
      if (a.authorUserId && !a.authorName && !authorNamesRef.current.has(a.authorUserId)) {
        unresolvedIds.add(a.authorUserId)
      }
    }
    if (unresolvedIds.size === 0) return

    const controller = new AbortController()
    resolveAuthorUserNames([...unresolvedIds], controller.signal)
      .then(({ names: nameMap, resolvedIds }) => {
        if (controller.signal.aborted) return
        // Only ids the server actually answered for are remembered. Marking an id whose request
        // failed — or one the server silently dropped past its `?ids=` cap — would leave that
        // author blank for the life of the component, even though the next attempt would work.
        for (const uid of resolvedIds) authorNamesRef.current.set(uid, nameMap.get(uid) ?? null)
        if (nameMap.size > 0) {
          setActivities((prev) =>
            prev.map((a) => {
              if (a.authorUserId && !a.authorName && nameMap.has(a.authorUserId)) {
                return { ...a, authorName: nameMap.get(a.authorUserId) ?? null }
              }
              return a
            }),
          )
        }
      })
      .catch((err) => logger.warn('resolve author names failed', { component: 'ActivitiesSection', err }))
    return () => controller.abort()
  }, [activities, canListAuthUsers])

  const totalCount = activities.length
  const visibleCount = visibleActivities.length
  const totalCountParams = { count: totalCount }
  const allActivitiesLabel = (totalCount === 1 ? t('customers.activities.seeAll.single', '', totalCountParams) : '')
    || t('customers.activities.seeAll', 'See all {count} activities', totalCountParams)

  return (
    <div className="flex flex-col gap-3.5 rounded-[10px] border border-border bg-card pt-4 pb-[18px] px-[18px]">
      {ConfirmDialogElement}
      <div className="flex items-center gap-2">
        <Clock className="size-[15px] text-muted-foreground" />
        <h3 className="text-[13px] font-semibold text-foreground">
          {entityName
            ? t('customers.timeline.history.title', 'Interaction history with {{name}}', { name: entityName })
            : t('customers.timeline.history.titleGeneric', 'Interaction history')}
        </h3>
      </div>

      <label className="relative flex items-center">
        <Search className="pointer-events-none absolute left-2.5 size-5 text-muted-foreground" aria-hidden />
        <input
          ref={searchInputRef}
          type="search"
          value={searchTerm}
          onChange={(event) => setSearchTerm(event.target.value)}
          placeholder={t('customers.timeline.history.searchPlaceholder', 'Search...')}
          aria-label={t('customers.timeline.history.searchAriaLabel', 'Search interaction history')}
          className="h-9 w-full rounded-[10px] border border-border bg-card pl-9 pr-14 text-sm text-foreground shadow-xs placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden"
        />
        <Kbd className="pointer-events-none absolute right-2 hidden text-[11px] uppercase tracking-[0.48px] sm:inline-flex">
          ⌘1
        </Kbd>
      </label>

      <ActivityTimelineFilters
        entityId={entityId}
        canViewInteractions={canViewInteractions}
        activeTypes={filterTypes}
        dateFrom={filterDateFrom}
        dateTo={filterDateTo}
        onTypesChange={setFilterTypes}
        onDateFromChange={setFilterDateFrom}
        onDateToChange={setFilterDateTo}
        onReset={() => {
          setFilterTypes([])
          setFilterDateFrom('')
          setFilterDateTo('')
        }}
        sortControl={serverHistoryControls ? (
          <Select
            value={sortMode}
            onValueChange={(value) => {
              setSortMode(value as HistorySortMode)
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={t('customers.activityLog.filters.sortLabel', 'Sort order')}
              className="w-auto"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="recent">{t('customers.activityLog.sort.recent', 'Sort: newest')}</SelectItem>
              <SelectItem value="title-asc">{t('customers.activityLog.sort.titleAsc', 'Sort: Name A-Z')}</SelectItem>
              <SelectItem value="title-desc">{t('customers.activityLog.sort.titleDesc', 'Sort: Name Z-A')}</SelectItem>
            </SelectContent>
          </Select>
        ) : undefined}
        refreshKey={(refreshKey ?? 0) + countsRefreshKey}
      />

      {loading && totalCount === 0 ? (
        <div className="rounded-lg border border-dashed border-border/70 px-4 py-8 text-sm text-muted-foreground">
          {t('customers.people.detail.activities.loading', 'Loading activities…')}
        </div>
      ) : loadFailed ? (
        <ErrorMessage
          label={t('customers.activities.loadFailed', 'Failed to load activities.')}
          action={(
            <Button type="button" variant="outline" size="sm" onClick={() => { void loadActivities() }}>
              {t('customers.activities.retry', 'Retry')}
            </Button>
          )}
        />
      ) : (
        <>
          <ActivityTimeline
            activities={visibleActivities}
            onEdit={readOnly ? undefined : (loadedRefreshKey === refreshKey ? onEditActivity : undefined)}
            onMarkDone={readOnly || !canMarkDone ? undefined : handleMarkDone}
            onDelete={readOnly ? undefined : deleteActivity}
            canDelete={canDeleteActivity}
            runMutation={runGuardedMutation}
          />
          {totalCount > 0 || hasMore ? (
            <div className="flex items-center justify-between gap-3 border-t border-border/60 pt-3">
              <span className="text-xs text-muted-foreground">
                {searchTerm.trim()
                  ? t('customers.activities.seeMatching', 'Showing {visible} of {total} activities', {
                      visible: visibleCount,
                      total: totalCount,
                    })
                  : allActivitiesLabel}
              </span>
              {hasMore ? (
                <Button type="button" variant="link" size="sm" disabled={loading} onClick={() => { void loadActivities(true) }}>
                  {t('customers.activities.loadMore', 'Load more')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}

export default ActivitiesSection
