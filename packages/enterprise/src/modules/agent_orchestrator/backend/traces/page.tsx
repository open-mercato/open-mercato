"use client"

import * as React from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { ExpandedState, OnChangeFn, SortingState } from '@tanstack/react-table'
import { RotateCw, Smile, Meh, Frown, Clock, ArrowUpDown, ChevronDown, CheckCircle2, Gauge, TriangleAlert, GitBranch, CornerDownRight } from 'lucide-react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { Avatar } from '@open-mercato/ui/primitives/avatar'
import { agentAvatarIcon } from '../../components/agentChips'
import { useAgentIconMap } from '../../components/useAgentIcons'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { SearchInput } from '@open-mercato/ui/primitives/search-input'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { cn } from '@open-mercato/shared/lib/utils'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useCoalescedReload } from '../../components/useCoalescedReload'
import { mapRun, mapOverviewMetrics, mapAgent, formatCost, formatDateTime, formatNumber, formatDurationMs, formatRelativeAge, type RunView, type TracesKpiView } from '../../components/types'
import { runStatusLabelKey } from '../../components/cockpitStatus'
import {
  TRACES_DEFAULT_SORT,
  TRACES_HEADER_SORT_FIELDS,
  serverSortToSorting,
  sortingToServerSort,
  type ServerSort,
} from '../../components/serverSort'
import { normalizeRunIdPrefix } from '../../data/validators'
import {
  buildTracesIncludeReviewedQuery,
  buildTracesTopLevelOnlyQuery,
  isTracesTopLevelOnlyBypassed,
  readTracesUrlFilters,
  resolveTracesTopLevelOnly,
  type TracesFacetKey,
  type TracesSourceKey,
} from '../../components/tracesUrlFilters'
import { REVIEW_DISPOSITION_VARIANT } from '../../components/trace/ReviewAcknowledgementDialog'
import { IllustratedEmptyState } from '../../components/IllustratedEmptyState'
import { OPTIONAL_REQUEST_INIT } from '../../components/optionalRequest'
import { reasoningOutputRelation, resolveRunReasoningTokens } from '../../lib/trace/runReasoningTokens'

type RunsResponse = { items?: Array<Record<string, unknown>>; total?: number; totalPages?: number; totalIsCapped?: boolean }
type WindowKey = '24h' | '7d' | '30d'
type FacetKey = TracesFacetKey
type SortKey = 'recentDesc' | 'recentAsc' | 'latencyDesc' | 'confidenceDesc' | 'confidenceAsc' | 'agentAsc'

const SORT_OPTIONS: Array<{ key: SortKey; labelKey: string }> = [
  { key: 'recentDesc', labelKey: 'agent_orchestrator.traces.sort.recentDesc' },
  { key: 'recentAsc', labelKey: 'agent_orchestrator.traces.sort.recentAsc' },
  { key: 'latencyDesc', labelKey: 'agent_orchestrator.traces.sort.latencyDesc' },
  { key: 'confidenceDesc', labelKey: 'agent_orchestrator.traces.sort.confidenceDesc' },
  { key: 'confidenceAsc', labelKey: 'agent_orchestrator.traces.sort.confidenceAsc' },
  { key: 'agentAsc', labelKey: 'agent_orchestrator.traces.sort.agentAsc' },
]

/** SortKey → server sortField/sortDir (keys of the runs route's sortFieldMap). */
const SORT_PARAMS: Record<SortKey, { sortField: string; sortDir: 'asc' | 'desc' }> = {
  recentDesc: { sortField: 'createdAt', sortDir: 'desc' },
  recentAsc: { sortField: 'createdAt', sortDir: 'asc' },
  latencyDesc: { sortField: 'latencyMs', sortDir: 'desc' },
  confidenceDesc: { sortField: 'confidence', sortDir: 'desc' },
  confidenceAsc: { sortField: 'confidence', sortDir: 'asc' },
  agentAsc: { sortField: 'agentId', sortDir: 'asc' },
}

/** Facet → server list params (matches the runs route's filter facets). */
function facetParams(facet: FacetKey): Record<string, string> {
  if (facet === 'errors') return { status: 'error' }
  if (facet === 'needs-review') return { filter: 'needs-review' }
  if (facet === 'not-applicable') return { filter: 'not-applicable' }
  return {}
}

// Run status: ok is the overwhelming majority, so it stays neutral (no green) —
// the Eval column owns the health signal (green pass / red fail). Errors and
// in-flight runs keep their status colour so the eye catches the anomalies.
const TRACE_STATUS_VARIANT: Record<string, 'info' | 'error' | 'neutral'> = {
  running: 'info',
  waiting_external: 'info',
  ok: 'neutral',
  error: 'error',
  cancelled: 'neutral',
}

function confidencePctOf(confidence: number | null): number | null {
  if (confidence == null) return null
  return confidence <= 1 ? confidence * 100 : confidence
}
// Confidence reads faster as a face than a bare number — same scale as caseload.
function confidenceFace(pct: number): { Icon: React.ComponentType<{ className?: string }>; color: string } {
  if (pct >= 70) return { Icon: Smile, color: 'text-status-success-text' }
  if (pct >= 40) return { Icon: Meh, color: 'text-muted-foreground' }
  return { Icon: Frown, color: 'text-status-error-text' }
}
function ranAtValue(createdAt: string | null): number {
  if (!createdAt) return 0
  const parsed = Date.parse(createdAt)
  return Number.isNaN(parsed) ? 0 : parsed
}
// Quick filter over the loaded page. Run-id prefixes additionally search the
// FULL history server-side (`idPrefix`, debounced below) — this client pass
// only keeps the interim rows consistent while the debounce settles.
function matchesSearch(run: RunView, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const hex = normalizeRunIdPrefix(q)
  if (hex && run.id.replace(/-/g, '').toLowerCase().startsWith(hex)) return true
  return [run.agentId, run.model, run.runtime, run.externalRunId]
    .some((field) => typeof field === 'string' && field.toLowerCase().includes(q))
}

export default function AgentTracesPage() {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const scopeVersion = useOrganizationScopeVersion()
  const lastScopeVersionRef = React.useRef(scopeVersion)
  const urlFilters = readTracesUrlFilters(searchParams)
  const [runs, setRuns] = React.useState<RunView[]>([])
  const [total, setTotal] = React.useState(0)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [counts, setCounts] = React.useState<{ all: number; errors: number; needsReview: number; notApplicable: number }>({
    all: 0,
    errors: 0,
    needsReview: 0,
    notApplicable: 0,
  })
  const [kpis, setKpis] = React.useState<TracesKpiView | null>(null)
  const [kpisForbidden, setKpisForbidden] = React.useState(false)
  const [agentOptions, setAgentOptions] = React.useState<string[]>([])
  const [agentLabels, setAgentLabels] = React.useState<Map<string, string>>(new Map())
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [window, setWindow] = React.useState<WindowKey>('7d')
  const [facet, setFacet] = React.useState<FacetKey>(urlFilters.facet ?? 'all')
  const [sourceFilter, setSourceFilter] = React.useState<TracesSourceKey>(urlFilters.source ?? 'all')
  const includeReviewed = urlFilters.includeReviewed ?? false
  const topLevelOnlyPreference = urlFilters.topLevelOnly ?? true
  const parentRunId = urlFilters.parentRunId
  const [expanded, setExpanded] = React.useState<ExpandedState>({})
  const [childrenByParentId, setChildrenByParentId] = React.useState<Record<string, RunView[]>>({})
  const loadingParentIdsRef = React.useRef<Set<string>>(new Set())
  const hierarchyEpochRef = React.useRef(0)
  const [search, setSearch] = React.useState('')
  // Debounced run-id prefix pushed down to the server (full-history search).
  const [idPrefix, setIdPrefix] = React.useState<string | null>(null)
  const [agentFilters, setAgentFilters] = React.useState<string[]>(urlFilters.agent ? [urlFilters.agent] : [])
  const agentFilter = agentFilters[0] ?? null
  const topLevelOnlyBypassed = isTracesTopLevelOnlyBypassed({ facet, agentFilter, parentRunId, idPrefix })
  const effectiveTopLevelOnly = resolveTracesTopLevelOnly({
    preference: topLevelOnlyPreference,
    facet,
    agentFilter,
    parentRunId,
    idPrefix,
  })
  React.useEffect(() => {
    if (urlFilters.facet) setFacet(urlFilters.facet)
  }, [urlFilters.facet])
  React.useEffect(() => {
    if (urlFilters.agent) setAgentFilters([urlFilters.agent])
  }, [urlFilters.agent])
  React.useEffect(() => {
    if (urlFilters.source) setSourceFilter(urlFilters.source)
  }, [urlFilters.source])
  const handleIncludeReviewedChange = React.useCallback((next: boolean) => {
    const query = buildTracesIncludeReviewedQuery(searchParams, next)
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
  }, [router, pathname, searchParams])
  const handleTopLevelOnlyChange = React.useCallback((next: boolean) => {
    if (topLevelOnlyBypassed) return
    const query = buildTracesTopLevelOnlyQuery(searchParams, next)
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
  }, [router, pathname, searchParams, topLevelOnlyBypassed])
  // One canonical sort state — the toolbar Select and the column headers both
  // read and write it, so the two controls can never diverge.
  const [sort, setSort] = React.useState<ServerSort>(TRACES_DEFAULT_SORT)
  const [page, setPage] = React.useState(1)
  const [pageSize, setPageSize] = React.useState(20)
  const [reloadToken, setReloadToken] = React.useState(0)

  // 300 ms debounce before the id-prefix search hits the server; non-id text
  // stays a client-side quick filter over the loaded page.
  React.useEffect(() => {
    const handle = setTimeout(() => {
      setIdPrefix(normalizeRunIdPrefix(search) ? search.trim() : null)
    }, 300)
    return () => clearTimeout(handle)
  }, [search])

  React.useEffect(() => {
    let cancelled = false
    const scopeChanged = lastScopeVersionRef.current !== scopeVersion
    lastScopeVersionRef.current = scopeVersion
    if (scopeChanged) {
      hierarchyEpochRef.current += 1
      setRuns([])
      setExpanded({})
      setChildrenByParentId({})
      loadingParentIdsRef.current.clear()
      setTotal(0)
      setTotalIsCapped(false)
      setCounts({ all: 0, errors: 0, needsReview: 0, notApplicable: 0 })
      setKpis(null)
      setKpisForbidden(false)
      setAgentOptions([])
      setAgentLabels(new Map())
      setAgentFilters([])
      if (page !== 1 || agentFilter !== null) {
        setPage(1)
        return () => { cancelled = true }
      }
    }
    async function load() {
      hierarchyEpochRef.current += 1
      setIsLoading(true)
      setError(null)
      setExpanded({})
      setChildrenByParentId({})
      loadingParentIdsRef.current.clear()
      const scoped: Record<string, string> = { window }
      if (sourceFilter !== 'all') scoped.source = sourceFilter
      if (agentFilter) scoped.agentId = agentFilter
      if (parentRunId) scoped.parentRunId = parentRunId
      if (idPrefix) scoped.idPrefix = idPrefix
      const topLevelOnlyParams = (targetFacet: FacetKey): Record<string, string> =>
        resolveTracesTopLevelOnly({
          preference: topLevelOnlyPreference,
          facet: targetFacet,
          agentFilter,
          parentRunId,
          idPrefix,
        })
          ? { topLevelOnly: 'true' }
          : {}
      const isReviewQueueFacet = facet === 'needs-review' || facet === 'not-applicable'
      const listParams = new URLSearchParams({
        ...scoped,
        ...topLevelOnlyParams(facet),
        ...facetParams(facet),
        ...(includeReviewed && isReviewQueueFacet ? { includeReviewed: 'true' } : {}),
        page: String(page),
        pageSize: String(pageSize),
        sortField: sort.field,
        sortDir: sort.dir,
      })
      const countProbe = (probeFacet: FacetKey) =>
        apiCall<RunsResponse>(
          `/api/agent_orchestrator/runs?${new URLSearchParams({
            ...scoped,
            ...topLevelOnlyParams(probeFacet),
            ...facetParams(probeFacet),
            ...(includeReviewed && (probeFacet === 'needs-review' || probeFacet === 'not-applicable')
              ? { includeReviewed: 'true' }
              : {}),
            page: '1',
            pageSize: '1',
          }).toString()}`,
          undefined,
          { fallback: { items: [], total: 0 } },
        )
      const [listCall, allProbe, errorsProbe, reviewProbe, notApplicableProbe, kpiCall, agentsCall] = await Promise.all([
        apiCall<RunsResponse>(`/api/agent_orchestrator/runs?${listParams.toString()}`, undefined, {
          fallback: { items: [], total: 0 },
        }),
        countProbe('all'),
        countProbe('errors'),
        countProbe('needs-review'),
        countProbe('not-applicable'),
        apiCall<Record<string, unknown>>(
          `/api/agent_orchestrator/metrics/overview?window=${window}`,
          OPTIONAL_REQUEST_INIT,
        ),
        apiCall<{ items?: Array<Record<string, unknown>> }>(
          '/api/agent_orchestrator/agents',
          OPTIONAL_REQUEST_INIT,
          { fallback: { items: [] } },
        ),
      ])
      if (cancelled) return
      if (!listCall.ok) {
        setError(t('agent_orchestrator.traces.error'))
        setIsLoading(false)
        return
      }
      const items = Array.isArray(listCall.result?.items) ? listCall.result!.items : []
      setRuns(items.map((item) => mapRun(item as Record<string, unknown>)).filter((row): row is RunView => !!row))
      setTotal(typeof listCall.result?.total === 'number' ? listCall.result.total : items.length)
      setTotalIsCapped(listCall.result?.totalIsCapped === true)
      setCounts({
        all: (allProbe.ok && allProbe.result?.total) || 0,
        errors: (errorsProbe.ok && errorsProbe.result?.total) || 0,
        needsReview: (reviewProbe.ok && reviewProbe.result?.total) || 0,
        notApplicable: (notApplicableProbe.ok && notApplicableProbe.result?.total) || 0,
      })
      // The KPI strip reads /metrics/overview (gate proposals.view) while this
      // page gates trace.view — a forbidden strip renders an inline note, never
      // fake zeros (data-honesty pass).
      if (kpiCall.ok && kpiCall.result) {
        const overview = mapOverviewMetrics(kpiCall.result)
        setKpis(overview?.traces ?? null)
        setKpisForbidden(false)
      } else {
        setKpis(null)
        setKpisForbidden(kpiCall.status === 403)
      }
      // The agent filter needs the registry (gate agents.view) — hidden when
      // the viewer cannot list agents.
      const agents = agentsCall.ok && Array.isArray(agentsCall.result?.items) ? agentsCall.result.items : []
      const labels = new Map<string, string>()
      for (const item of agents) {
        const agent = mapAgent(item)
        if (agent) labels.set(agent.id, agent.label || agent.id)
      }
      setAgentLabels(labels)
      setAgentOptions(
        [...labels.keys()].sort((a, b) => (labels.get(a) ?? a).localeCompare(labels.get(b) ?? b)),
      )
      setIsLoading(false)
    }
    void load()
    return () => { cancelled = true }
  }, [t, window, facet, sourceFilter, includeReviewed, topLevelOnlyPreference, agentFilter, parentRunId, idPrefix, sort, page, pageSize, reloadToken, scopeVersion])

  // Live refresh: run completions, trace ingests, and review acknowledgements
  // refetch the current page (DOM Event Bridge, org-scoped server-side),
  // coalesced so an event burst triggers at most one refetch per interval.
  const reload = React.useCallback(() => setReloadToken((token) => token + 1), [])
  const coalescedReload = useCoalescedReload(reload)
  useAppEvent('agent_orchestrator.run.completed', () => {
    coalescedReload()
  })
  useAppEvent('agent_orchestrator.run.ingested', () => {
    coalescedReload()
  })
  useAppEvent('agent_orchestrator.run.review_acknowledged', () => {
    coalescedReload()
  })

  const loadChildrenForParent = React.useCallback(async (parentId: string) => {
    if (childrenByParentId[parentId] || loadingParentIdsRef.current.has(parentId)) return
    const epoch = hierarchyEpochRef.current
    loadingParentIdsRef.current.add(parentId)
    try {
      const params = new URLSearchParams({
        parentRunId: parentId,
        page: '1',
        pageSize: '100',
        sortField: 'createdAt',
        sortDir: 'asc',
      })
      const call = await apiCall<RunsResponse>(`/api/agent_orchestrator/runs?${params.toString()}`, undefined, {
        fallback: { items: [], total: 0 },
      })
      if (hierarchyEpochRef.current !== epoch) return
      if (!call.ok) {
        flash(t('agent_orchestrator.traces.hierarchy.childrenError', 'Could not load sub-agent runs.'), 'error')
        setExpanded((current) => {
          if (current === true) return current
          const next = { ...current }
          delete next[parentId]
          return next
        })
        return
      }
      const items = Array.isArray(call.result?.items) ? call.result!.items : []
      const mapped = items
        .map((item) => mapRun(item as Record<string, unknown>))
        .filter((row): row is RunView => !!row)
      setChildrenByParentId((current) => ({ ...current, [parentId]: mapped }))
    } finally {
      if (hierarchyEpochRef.current === epoch) {
        loadingParentIdsRef.current.delete(parentId)
      }
    }
  }, [childrenByParentId, t])

  React.useEffect(() => {
    if (expanded === true) {
      for (const run of runs) {
        if ((run.childRunCount ?? 0) > 0 && !childrenByParentId[run.id]) {
          void loadChildrenForParent(run.id)
        }
      }
      return
    }
    for (const [rowId, isOpen] of Object.entries(expanded)) {
      if (isOpen && !childrenByParentId[rowId]) {
        void loadChildrenForParent(rowId)
      }
    }
  }, [expanded, runs, childrenByParentId, loadChildrenForParent])

  const handleExpandedChange = React.useCallback<OnChangeFn<ExpandedState>>((updater) => {
    setExpanded(updater)
  }, [])

  // Page-scoped quick filter (server rows for the current page only).
  // When a visible parent row is expanded in "All runs" mode and its child also
  // appears on the same page, hide the duplicate top-level child so it nests cleanly.
  const pagedRows = React.useMemo(() => {
    const filtered = search.trim() ? runs.filter((run) => matchesSearch(run, search)) : runs
    const visibleIds = new Set(filtered.map((run) => run.id))
    const expandedParentIds = new Set<string>()
    if (expanded === true) {
      for (const run of filtered) {
        if ((run.childRunCount ?? 0) > 0) expandedParentIds.add(run.id)
      }
    } else {
      for (const [id, isOpen] of Object.entries(expanded)) {
        if (isOpen && visibleIds.has(id)) expandedParentIds.add(id)
      }
    }
    if (expandedParentIds.size === 0) return filtered
    const nestedChildIds = new Set<string>()
    for (const parentId of expandedParentIds) {
      for (const child of childrenByParentId[parentId] ?? []) {
        nestedChildIds.add(child.id)
      }
    }
    if (nestedChildIds.size === 0) return filtered
    return filtered.filter((run) => !(run.parentRunId && expandedParentIds.has(run.parentRunId) && nestedChildIds.has(run.id)))
  }, [runs, search, expanded, childrenByParentId])
  const hasExpandableParents = React.useMemo(
    () => pagedRows.some((run) => (run.childRunCount ?? 0) > 0),
    [pagedRows],
  )
  const getSubRows = React.useCallback(
    (row: RunView) => childrenByParentId[row.id],
    [childrenByParentId],
  )
  const isRowExpandable = React.useCallback(
    (row: RunView) => (row.childRunCount ?? 0) > 0,
    [],
  )
  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  React.useEffect(() => { setPage(1) }, [window, facet, sourceFilter, includeReviewed, topLevelOnlyPreference, agentFilter, parentRunId, idPrefix, sort, scopeVersion])

  // Toolbar Select ↔ header sort sync: derive the Select value from the
  // canonical sort; header-only sorts (e.g. status) show the custom placeholder.
  const activeSortKey = React.useMemo(
    () =>
      (Object.keys(SORT_PARAMS) as SortKey[]).find(
        (key) => SORT_PARAMS[key].sortField === sort.field && SORT_PARAMS[key].sortDir === sort.dir,
      ) ?? null,
    [sort],
  )
  const tableSorting = React.useMemo(
    () => serverSortToSorting(sort, TRACES_HEADER_SORT_FIELDS),
    [sort],
  )
  const handleSortingChange = React.useCallback((next: SortingState) => {
    setSort(sortingToServerSort(next, TRACES_HEADER_SORT_FIELDS) ?? TRACES_DEFAULT_SORT)
  }, [])

  const agentIcons = useAgentIconMap()

  const columns = React.useMemo<ColumnDef<RunView>[]>(() => [
    {
      id: 'agent',
      accessorKey: 'agentId',
      header: t('agent_orchestrator.traces.col.agent', 'Agent'),
      meta: { maxWidth: '240px' },
      cell: ({ row }) => {
        const info = agentIcons.get(row.original.agentId)
        const label = agentLabels.get(row.original.agentId)
        const childCount = row.original.childRunCount ?? 0
        const isChildRun = Boolean(row.original.parentRunId)
        return (
          <div className="flex min-w-0 items-center gap-2.5">
            <Avatar label={label ?? row.original.agentId} size="sm" variant="monochrome" icon={agentAvatarIcon(info?.icon ?? null, info?.resultKind)} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-sm font-medium text-foreground" data-testid="trace-row-agent-label">{label ?? row.original.agentId}</span>
                {childCount > 0 ? (
                  <span className="shrink-0" data-testid="trace-row-child-count-badge">
                    <Tag variant="brand" leading={<GitBranch className="size-3" aria-hidden="true" />}>
                      {childCount === 1
                        ? t('agent_orchestrator.traces.badge.subAgentCountOne', '1 sub-agent')
                        : t('agent_orchestrator.traces.badge.subAgentCount', '{count} sub-agents', { count: childCount })}
                    </Tag>
                  </span>
                ) : null}
                {isChildRun ? (
                  <span className="shrink-0" data-testid="trace-row-subagent-badge">
                    <Tag variant="neutral" leading={<CornerDownRight className="size-3" aria-hidden="true" />}>
                      {t('agent_orchestrator.traces.badge.subAgent', 'Sub-agent')}
                    </Tag>
                  </span>
                ) : null}
                {row.original.source === 'eval' ? (
                  <span className="shrink-0" data-testid="trace-row-eval-badge">
                    <StatusBadge variant="info">{t('agent_orchestrator.traces.badge.eval')}</StatusBadge>
                  </span>
                ) : row.original.source === 'draft' ? (
                  <span className="shrink-0" data-testid="trace-row-draft-badge">
                    <StatusBadge variant="warning">{t('agent_orchestrator.traces.badge.draft', 'Draft')}</StatusBadge>
                  </span>
                ) : null}
              </div>
              {label && label !== row.original.agentId ? (
                <div className="truncate font-mono text-xs text-muted-foreground">{row.original.agentId}</div>
              ) : null}
            </div>
          </div>
        )
      },
    },
    {
      id: 'when',
      accessorFn: (row) => ranAtValue(row.createdAt),
      header: t('agent_orchestrator.traces.col.when', 'When'),
      cell: ({ row }) => <WhenLabel createdAt={row.original.createdAt} locale={locale} />,
    },
    {
      id: 'eval',
      accessorFn: (row) => (row.evalPassed === true ? 2 : row.evalPassed === false ? 0 : 1),
      // Not header-sortable: the badge shows eval_passed while the server's only
      // eval sort key is eval_score — a header sort would advertise an ordering
      // the column doesn't display.
      enableSorting: false,
      header: t('agent_orchestrator.traces.col.eval', 'Eval'),
      cell: ({ row }) => {
        if (row.original.evalPassed === true) return <StatusBadge variant="success" dot>{t('agent_orchestrator.traces.eval.pass')}</StatusBadge>
        if (row.original.evalPassed === false) return <StatusBadge variant="error" dot>{t('agent_orchestrator.traces.eval.fail')}</StatusBadge>
        return <span className="text-sm text-muted-foreground">—</span>
      },
    },
    {
      id: 'confidence',
      accessorKey: 'confidence',
      header: t('agent_orchestrator.traces.col.confidence', 'Confidence'),
      cell: ({ row }) => {
        const pct = confidencePctOf(row.original.confidence)
        if (pct == null) return <span className="text-sm text-muted-foreground">—</span>
        const { Icon, color } = confidenceFace(pct)
        return (
          <div className="flex items-center gap-1.5">
            <Icon className={cn('size-4 shrink-0', color)} />
            <span className="text-sm tabular-nums text-foreground">{Math.round(pct)}%</span>
          </div>
        )
      },
    },
    {
      id: 'latency',
      accessorKey: 'latencyMs',
      header: t('agent_orchestrator.traces.col.latency', 'Latency'),
      cell: ({ row }) => {
        const value = formatDurationMs(row.original.latencyMs)
        return value
          ? <span className="text-sm tabular-nums text-foreground">{value}</span>
          : <span className="text-sm text-muted-foreground">—</span>
      },
    },
    {
      id: 'tokens',
      accessorFn: (row) => (row.inputTokens ?? 0) + (row.outputTokens ?? 0),
      enableSorting: false,
      header: t('agent_orchestrator.traces.col.tokens', 'Tokens'),
      cell: ({ row }) => {
        const { inputTokens, outputTokens, runtime } = row.original
        if (inputTokens == null && outputTokens == null) return <span className="text-sm text-muted-foreground">—</span>
        const formattedInput = formatNumber(inputTokens ?? 0, locale) ?? '0'
        const formattedOutput = formatNumber(outputTokens ?? 0, locale) ?? '0'
        const reasoningTokens = resolveRunReasoningTokens(row.original)
        const formattedReasoning = reasoningTokens != null ? formatNumber(reasoningTokens, locale) : null
        const relation = reasoningOutputRelation(runtime)
        const tooltip = formattedReasoning
          ? relation === 'included'
            ? t('agent_orchestrator.traces.tokensSplitWithReasoningIncluded', undefined, {
                input: formattedInput,
                output: formattedOutput,
                reasoning: formattedReasoning,
              })
            : relation === 'separate'
              ? t('agent_orchestrator.traces.tokensSplitWithReasoningSeparate', undefined, {
                  input: formattedInput,
                  output: formattedOutput,
                  reasoning: formattedReasoning,
                })
              : t('agent_orchestrator.traces.tokensSplitWithReasoning', undefined, {
                  input: formattedInput,
                  output: formattedOutput,
                  reasoning: formattedReasoning,
                })
          : t('agent_orchestrator.traces.tokensSplit', undefined, {
              input: formattedInput,
              output: formattedOutput,
            })
        return (
          <span
            className="text-sm tabular-nums text-foreground"
            title={tooltip}
          >
            {formatNumber((inputTokens ?? 0) + (outputTokens ?? 0), locale)}
          </span>
        )
      },
    },
    {
      id: 'cost',
      accessorKey: 'costMinor',
      header: t('agent_orchestrator.traces.col.cost', 'Cost'),
      cell: ({ row }) => {
        const value = formatCost(row.original.costMicros, row.original.costMinor, row.original.currency, locale)
        return value
          ? <span className="text-sm tabular-nums text-muted-foreground">{value}</span>
          : <span className="text-sm text-muted-foreground">—</span>
      },
    },
    {
      id: 'status',
      accessorKey: 'status',
      header: t('agent_orchestrator.traces.col.status', 'Status'),
      cell: ({ row }) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge variant={TRACE_STATUS_VARIANT[row.original.status ?? 'ok'] ?? 'neutral'}>
            {t(runStatusLabelKey(row.original.status))}
          </StatusBadge>
          {row.original.review ? (
            <span data-testid="trace-row-reviewed-badge">
              <StatusBadge variant={REVIEW_DISPOSITION_VARIANT[row.original.review.disposition]} dot>
                {t('agent_orchestrator.traces.badge.reviewed')}
              </StatusBadge>
            </span>
          ) : null}
        </div>
      ),
    },
  ], [t, locale, agentIcons, agentLabels])

  // Empty only when the whole window is empty (not just a filtered facet/source/page
  // or an active run-id/agent/parent search — those get the table's own empty state).
  // Also keep the tabs visible when sub-agent errors exist (counts.errors > 0).
  const showEmpty = !isLoading && !error && counts.all === 0 && counts.errors === 0 && facet === 'all' && sourceFilter === 'all' && !agentFilter && !parentRunId && !idPrefix

  return (
    <Page>
      <PageBody className="space-y-5">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground">{t('agent_orchestrator.traces.title')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('agent_orchestrator.traces.subtitle')}</p>
        </div>

        {isLoading ? (
          <LoadingMessage label={t('agent_orchestrator.traces.title')} />
        ) : error ? (
          <ErrorMessage label={error} />
        ) : showEmpty ? (
          <IllustratedEmptyState
            kind="mercato-search"
            title={t('agent_orchestrator.traces.empty')}
            description={t('agent_orchestrator.traces.emptyDescription')}
          />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-full sm:w-72 lg:w-80">
                <SearchInput value={search} onChange={setSearch} placeholder={t('agent_orchestrator.traces.searchPlaceholder')} />
              </div>
              <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
                <SegmentedControl
                  value={sourceFilter}
                  onValueChange={(value) => setSourceFilter(value as TracesSourceKey)}
                  aria-label={t('agent_orchestrator.traces.source.label')}
                  data-testid="traces-source-filter"
                >
                  <SegmentedControlItem value="all">{t('agent_orchestrator.traces.source.all')}</SegmentedControlItem>
                  <SegmentedControlItem value="runtime">{t('agent_orchestrator.traces.source.runtime')}</SegmentedControlItem>
                  <SegmentedControlItem value="eval">{t('agent_orchestrator.traces.source.eval')}</SegmentedControlItem>
                  <SegmentedControlItem value="draft">{t('agent_orchestrator.traces.source.draft', 'Draft')}</SegmentedControlItem>
                </SegmentedControl>
                <div
                  className="flex items-center gap-1.5"
                  title={t('agent_orchestrator.traces.windowTooltip')}
                >
                  <Clock className="size-4 shrink-0 text-muted-foreground" />
                  <SegmentedControl value={window} onValueChange={(value) => setWindow(value as WindowKey)}>
                    <SegmentedControlItem value="24h">{t('agent_orchestrator.traces.window.24h')}</SegmentedControlItem>
                    <SegmentedControlItem value="7d">{t('agent_orchestrator.traces.window.7d')}</SegmentedControlItem>
                    <SegmentedControlItem value="30d">{t('agent_orchestrator.traces.window.30d')}</SegmentedControlItem>
                  </SegmentedControl>
                </div>
                {agentOptions.length > 0 ? (
                  <MultiSelectPill
                    allLabel={t('agent_orchestrator.traces.filter.allAgents')}
                    options={agentOptions}
                    labelFor={(id) => agentLabels.get(id) ?? id}
                    selected={agentFilters}
                    // Single-select: the filter is pushed down to the server
                    // (`agentId` accepts one agent), so toggling replaces the pick.
                    onChange={(next) => setAgentFilters(next.length > 0 ? [next[next.length - 1]] : [])}
                  />
                ) : null}
                <Select
                  value={activeSortKey ?? ''}
                  onValueChange={(value) => setSort(SORT_PARAMS[value as SortKey] ? { field: SORT_PARAMS[value as SortKey].sortField, dir: SORT_PARAMS[value as SortKey].sortDir } : TRACES_DEFAULT_SORT)}
                >
                  <SelectTrigger className="h-9 w-auto min-w-40">
                    <ArrowUpDown className="size-4 shrink-0 opacity-70" />
                    <SelectValue placeholder={t('agent_orchestrator.traces.sort.custom')} />
                  </SelectTrigger>
                  <SelectContent>
                    {SORT_OPTIONS.map((option) => (
                      <SelectItem key={option.key} value={option.key}>{t(option.labelKey)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button type="button" variant="outline" size="sm" aria-label={t('agent_orchestrator.traces.refresh')} className="size-9 shrink-0 px-0" onClick={() => setReloadToken((token) => token + 1)}>
                  <RotateCw className="size-4" />
                </Button>
              </div>
            </div>

            <KpiStrip kpis={kpis} forbidden={kpisForbidden} />

            <FacetTabs
              facet={facet}
              counts={{ errors: counts.errors, needsReview: counts.needsReview, notApplicable: counts.notApplicable }}
              total={counts.all}
              onFacetChange={setFacet}
              includeReviewed={includeReviewed}
              onIncludeReviewedChange={handleIncludeReviewedChange}
              topLevelOnly={effectiveTopLevelOnly}
              topLevelOnlyDisabled={topLevelOnlyBypassed}
              onTopLevelOnlyChange={handleTopLevelOnlyChange}
            />

            <DataTable<RunView>
              columns={columns}
              data={pagedRows}
              sortable
              manualSorting
              sorting={tableSorting}
              onSortingChange={handleSortingChange}
              columnChooser={{ auto: true }}
              onRowClick={(row) => router.push(`/backend/traces/${row.id}`)}
              {...(hasExpandableParents
                ? {
                    getSubRows,
                    expandable: isRowExpandable,
                    expanded,
                    onExpandedChange: handleExpandedChange,
                  }
                : {})}
              pagination={{
                page,
                pageSize,
                total,
                totalPages,
                totalIsCapped,
                onPageChange: setPage,
                pageSizeOptions: [10, 20, 50],
                onPageSizeChange: (next) => { setPageSize(next); setPage(1) },
              }}
            />
          </>
        )}
      </PageBody>
    </Page>
  )
}

// "7d" alone reads as a mystery number — the clock icon + the exact timestamp in
// the tooltip make it unmistakably "when this run happened".
function WhenLabel({ createdAt, locale }: { createdAt: string | null; locale: string }) {
  const dateLocaleSettings = useDateLocaleSettings()
  return (
    <span className="inline-flex items-center gap-1 tabular-nums text-sm text-muted-foreground" title={formatDateTime(createdAt, locale, dateLocaleSettings) ?? '—'}>
      <Clock className="size-3 shrink-0 opacity-70" />
      {formatRelativeAge(createdAt) ?? '—'}
    </span>
  )
}

// Window-scoped observability summary, served by /metrics/overview's `traces`
// block (rollup-preferred, live fallback) — real window aggregates, never a
// sample of the loaded page. Mirrors the Overview KpiTile recipe so the cockpit
// reads as one product. The endpoint gates `proposals.view` while this page
// gates `trace.view`: a forbidden fetch renders an inline note, not fake zeros.
function KpiStrip({ kpis, forbidden }: { kpis: TracesKpiView | null; forbidden: boolean }) {
  const t = useT()
  if (forbidden || !kpis) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
        {forbidden
          ? t('agent_orchestrator.traces.kpi.forbidden')
          : t('agent_orchestrator.traces.kpi.unavailable')}
      </div>
    )
  }
  const passPct = kpis.evalPassRate == null ? null : Math.round(kpis.evalPassRate * 100)
  const errorPct = kpis.errorRate == null ? null : Math.round(kpis.errorRate * 100)
  const tiles = [
    { icon: CheckCircle2, label: t('agent_orchestrator.traces.kpi.passRate'), value: passPct == null ? '—' : `${passPct}%`, sub: t('agent_orchestrator.traces.kpi.passRateSub') },
    { icon: Gauge, label: t('agent_orchestrator.traces.kpi.p95Latency'), value: formatDurationMs(kpis.p95LatencyMs) ?? '—', sub: t('agent_orchestrator.traces.kpi.p95LatencySub') },
    { icon: TriangleAlert, label: t('agent_orchestrator.traces.kpi.errorRate'), value: errorPct == null ? '—' : `${errorPct}%`, sub: t('agent_orchestrator.traces.kpi.errorRateSub') },
  ]
  return (
    <div className="space-y-1.5">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {tiles.map(({ icon: Icon, label, value, sub }) => (
          <div key={label} className="relative overflow-hidden rounded-xl border border-border bg-card p-4 shadow-sm">
            <div className="flex items-start justify-between gap-2">
              <p className="text-sm text-muted-foreground">{label}</p>
              <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-brand-violet">
                <Icon className="size-4" />
              </span>
            </div>
            <div className="mt-2 flex min-h-9 items-center gap-2">
              <span className="text-3xl font-bold tabular-nums tracking-tight text-foreground">{value}</span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{sub}</p>
            <div className="absolute inset-x-0 bottom-0 h-1 bg-gradient-to-r from-brand-lime via-brand-lime to-brand-violet" />
          </div>
        ))}
      </div>
      {kpis.source === 'live' ? (
        <p className="text-xs text-muted-foreground">{t('agent_orchestrator.traces.kpi.sourceLive')}</p>
      ) : null}
    </div>
  )
}

function FacetTabs({
  facet,
  counts,
  total,
  onFacetChange,
  includeReviewed,
  onIncludeReviewedChange,
  topLevelOnly,
  topLevelOnlyDisabled,
  onTopLevelOnlyChange,
}: {
  facet: FacetKey
  counts: { errors: number; needsReview: number; notApplicable: number }
  total: number
  onFacetChange: (facet: FacetKey) => void
  includeReviewed: boolean
  onIncludeReviewedChange: (next: boolean) => void
  topLevelOnly: boolean
  topLevelOnlyDisabled: boolean
  onTopLevelOnlyChange: (next: boolean) => void
}) {
  const t = useT()
  const showReviewedToggle = facet === 'needs-review' || facet === 'not-applicable'
  const tabs: Array<{ key: FacetKey; label: string; count: number }> = [
    { key: 'all', label: t('agent_orchestrator.traces.facet.all'), count: total },
    { key: 'errors', label: t('agent_orchestrator.traces.facet.errors'), count: counts.errors },
    { key: 'needs-review', label: t('agent_orchestrator.traces.facet.needsReview'), count: counts.needsReview },
    { key: 'not-applicable', label: t('agent_orchestrator.traces.facet.notApplicable'), count: counts.notApplicable },
  ]
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border">
      <div role="tablist" className="flex flex-nowrap items-center gap-4 overflow-x-auto">
        {tabs.map((tab) => {
          const active = facet === tab.key
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onFacetChange(tab.key)}
              className={cn(
                '-mb-px flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 py-2.5 text-sm transition-colors',
                active ? 'border-brand-violet font-semibold text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {tab.label}
              <span
                className={cn(
                  'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-xs font-medium tabular-nums',
                  active ? 'bg-brand-violet/10 text-brand-violet' : 'bg-muted text-muted-foreground',
                )}
              >
                {tab.count}
              </span>
            </button>
          )
        })}
      </div>
      <div className="flex flex-wrap items-center gap-4 py-1.5">
        <span
          title={topLevelOnlyDisabled ? t('agent_orchestrator.traces.filter.topLevelOnlyBypassed', 'Includes sub-agent runs when viewing Errors or filtering by agent, parent run, or run ID') : undefined}
        >
          <SwitchField
            checked={topLevelOnly}
            disabled={topLevelOnlyDisabled}
            onCheckedChange={onTopLevelOnlyChange}
            label={t('agent_orchestrator.traces.filter.topLevelOnly', 'Top-level only')}
            flip
            data-testid="traces-top-level-only-toggle"
          />
        </span>
        {showReviewedToggle ? (
          <SwitchField
            checked={includeReviewed}
            onCheckedChange={onIncludeReviewedChange}
            label={t('agent_orchestrator.traces.filter.includeReviewed')}
            flip
            data-testid="traces-include-reviewed-toggle"
          />
        ) : null}
      </div>
    </div>
  )
}

function MultiSelectPill({
  allLabel,
  options,
  selected,
  onChange,
  labelFor = (value) => value,
}: {
  allLabel: string
  options: string[]
  selected: string[]
  onChange: (next: string[]) => void
  labelFor?: (value: string) => string
}) {
  const t = useT()
  const label =
    selected.length === 0
      ? allLabel
      : selected.length === 1
        ? labelFor(selected[0])
        : t('agent_orchestrator.traces.filter.selected', undefined, { count: selected.length })
  const toggle = (value: string) =>
    onChange(selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value])
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" className="h-9 min-w-36 justify-between gap-2 font-normal">
          <span className="truncate">{label}</span>
          <ChevronDown className="size-4 shrink-0 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-1">
        <div className="max-h-64 overflow-auto">
          {options.length === 0 ? (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">—</p>
          ) : (
            options.map((value) => (
              <label
                key={value}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-muted"
              >
                <Checkbox checked={selected.includes(value)} onCheckedChange={() => toggle(value)} />
                <span className="truncate">{labelFor(value)}</span>
              </label>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
