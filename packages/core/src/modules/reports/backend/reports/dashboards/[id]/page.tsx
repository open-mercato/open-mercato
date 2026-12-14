"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Skeleton } from '@open-mercato/ui/primitives/skeleton'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useOptionalLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import type { ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { ArrowLeft, Copy, Eye, FileDown, FilterX, PanelLeftClose, Pencil, Plus, RefreshCw, RotateCw, Save, Settings, Settings2, SlidersHorizontal, Trash2, X } from 'lucide-react'
import { readParameterDefs } from '../../../../lib/embed-spots'
import { findColumn, formatReportValue } from '../../../../lib/format'
import { ReportResultView, readRunMeta } from '../../../../widgets/injection/record-embed-host/ReportResultView'
import { ParameterValueInput, parameterLabel } from '../../../../widgets/injection/record-embed-host/ParameterValueInput'
import { TooHeavyNotice } from '../../../../widgets/RunTierStatus'
import { useReportsFeatures } from '../../../../widgets/useReportsFeatures'
import { DuplicateDialog } from '../../../../components/DuplicateDialog'
import { CollapsedPanelRail } from '../../../../components/CollapsedPanelRail'
import { readJsonFromLocalStorage, writeJsonToLocalStorage } from '@open-mercato/shared/lib/browser/safeLocalStorage'
import {
  dashboardFiltersSchema,
  dashboardLayoutSchema,
  type DashboardFiltersInput,
  type DashboardTileInput,
  type DashboardTileKind,
  type TileLayoutInput,
} from '../../../../data/validators'
import { EMPTY_DASHBOARD_FILTERS, effectiveFilterValues, parseDashboardFilters, tileFilterConditions } from '../../../../lib/dashboard-filters'
import { BREAKPOINT_COLS, breakpointForWidth, resolveBreakpointLayout, type DashboardBreakpoint } from '../../../../lib/dashboard-layout'
import { drillFiltersForRow, filterExprsToDrill, type DrillFilter } from '../../../../lib/drill'
import { buildTileReportHref, dashboardReturnPath } from '../../../../lib/dashboard-params'
import { DashboardGrid, useElementWidth } from './DashboardGrid'
import { TileBindingsDialog, type TileBindings } from './TileBindingsDialog'
import { TileSettingsDialog } from './TileSettingsDialog'
import { DashboardFiltersBar } from './DashboardFiltersBar'
import { usePrincipalUsers, type RunAsState } from './DashboardSettingsPanel'
import { DashboardSettingsDialog, type DashboardSettingsValues } from './DashboardSettingsDialog'
import { GaugeTileView, MarkdownView, MetricTileView, RecordListTileView, TileBody, type GaugeView, type MetricView, type TileFit } from './TileKinds'
import { useDashboardTiles, type TileState } from './useDashboardTiles'
import { CHART_TILE_MIN_SIZE, DEFAULT_TILE_MIN_SIZE, DEFAULT_TILE_SIZE, findFreeSlot, valueTextClassForHeight, type TileMinSize } from './grid'

type Tile = DashboardTileInput

type DashboardLayout = {
  grid: { cols: number; rowHeight: number; gap: number }
  tiles: Tile[]
  breakpoints?: { md?: TileLayoutInput[]; sm?: TileLayoutInput[] }
}

type DashboardDetail = {
  id: string
  name: string
  description: string | null
  folderId: string
  permission: 'view' | 'edit'
  layout: unknown
  parameters: unknown
  filters?: unknown
  refreshIntervalMinutes?: number | null
  runAsMode?: 'viewer' | 'specified_user'
  runAsUserId?: string | null
  allowViewAs?: boolean
  version: number
  lastExecutedAt: string | null
  updatedAt: string | null
}

type ReportOption = {
  id: string
  name: string
  type: string
  datasetId: string
  definition: ReportDefinition | null
  parameters: ParameterDef[]
}

type ReportListItem = {
  id: string
  name: string
  type: string
  datasetId: string
  definition?: ReportDefinition | null
  parameters?: unknown
}

type ViewMode = 'view' | 'edit'

const DEFAULT_GRID = { cols: 12, rowHeight: 80, gap: 8 }
const TILE_MODES: Tile['mode'][] = ['inline', 'summary', 'chart-only']
const TILE_KINDS: DashboardTileKind[] = ['report', 'metric', 'gauge', 'text', 'record_list']
const REPORT_KINDS = new Set<DashboardTileKind>(['report', 'metric', 'gauge'])
const EMPTY_BINDINGS: TileBindings = {}
const EMPTY_MAPPING: Record<string, string> = {}
const DEFAULT_RUN_AS = '__run_as__'
const EDIT_PANEL_STORAGE_KEY = 'om:reports:dashboard:edit-panel'

function parseLayout(raw: unknown): DashboardLayout {
  const parsed = dashboardLayoutSchema.safeParse(raw ?? { tiles: [] })
  if (!parsed.success) return { grid: { ...DEFAULT_GRID }, tiles: [] }
  return { grid: parsed.data.grid, tiles: parsed.data.tiles, breakpoints: parsed.data.breakpoints }
}

function nextTileId(layout: DashboardLayout): string {
  let counter = 1
  const used = new Set(layout.tiles.map((tile) => tile.id))
  while (used.has(`tile_${counter}`)) counter += 1
  return `tile_${counter}`
}

function initialParamValues(params: readonly ParameterDef[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const param of params) {
    if (param.defaultValue !== undefined) out[param.key] = param.defaultValue
  }
  return out
}

/** Drop filters an editor left incomplete (no dataset / field, empty static list) so the dashboard still saves. */
function cleanFiltersForSave(config: DashboardFiltersInput): DashboardFiltersInput {
  const filters = config.filters
    .map((filter) => (filter.source.type === 'static'
      ? { ...filter, source: { type: 'static' as const, options: filter.source.options.filter((option) => option.value !== '') } }
      : filter))
    .filter((filter) => filter.label.trim() && (filter.mode === 'date_range' || (filter.source.type === 'field' ? filter.source.datasetId && filter.source.field : filter.source.options.length > 0)))
    .map((filter) => (filter.mode === 'date_range' && filter.source.type === 'field' && (!filter.source.datasetId || !filter.source.field)
      ? { ...filter, source: { type: 'static' as const, options: [{ value: 'date_range' }] } }
      : filter))
  const ids = new Set(filters.map((filter) => filter.id))
  const mappings: DashboardFiltersInput['mappings'] = {}
  for (const [tileId, mapping] of Object.entries(config.mappings)) {
    const kept = Object.fromEntries(Object.entries(mapping).filter(([filterId, field]) => ids.has(filterId) && field))
    if (Object.keys(kept).length) mappings[tileId] = kept
  }
  const parsed = dashboardFiltersSchema.safeParse({ filters, mappings })
  return parsed.success ? parsed.data : EMPTY_DASHBOARD_FILTERS
}

function defaultTileFor(kind: DashboardTileKind, id: string, slot: { x: number; y: number; w: number; h: number }, report?: ReportOption): Tile {
  const base = { id, kind, ...slot, mode: 'inline' as const, title: report?.name }
  switch (kind) {
    case 'metric':
      return { ...base, reportId: report?.id, w: 3, h: 2, metric: { measure: '', comparison: 'none' } }
    case 'gauge':
      return { ...base, reportId: report?.id, w: 3, h: 3, gauge: { measure: '', min: 0, max: 100 } }
    case 'text':
      return { ...base, title: undefined, h: 2, text: { markdown: '' } }
    case 'record_list':
      return { ...base, title: undefined, recordList: { datasetId: '', filters: [], columns: [], sort: [], limit: 10 } }
    default:
      return { ...base, reportId: report?.id }
  }
}

export default function DashboardPage({ params }: { params?: { id?: string } }) {
  const router = useRouter()
  const t = useT()
  const locale = useOptionalLocale() ?? 'en'
  const tRef = React.useRef(t)
  React.useEffect(() => { tRef.current = t }, [t])
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({ contextId: 'reports.dashboard.composer' })
  const features = useReportsFeatures()

  const dashboardId = params?.id ?? ''

  const [dashboard, setDashboard] = React.useState<DashboardDetail | null>(null)
  const [duplicateOpen, setDuplicateOpen] = React.useState(false)
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [viewMode, setViewMode] = React.useState<ViewMode>('view')

  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [layout, setLayout] = React.useState<DashboardLayout>({ grid: { ...DEFAULT_GRID }, tiles: [] })
  const [dashboardParams, setDashboardParams] = React.useState<ParameterDef[]>([])
  const [paramValues, setParamValues] = React.useState<Record<string, unknown>>({})
  const [filtersConfig, setFiltersConfig] = React.useState<DashboardFiltersInput>(EMPTY_DASHBOARD_FILTERS)
  const [filterValues, setFilterValues] = React.useState<Record<string, unknown>>({})
  const [refreshInterval, setRefreshInterval] = React.useState<number | null>(null)
  const [runAs, setRunAs] = React.useState<RunAsState>({ mode: 'viewer', runAsUserId: null, allowViewAs: false })
  const [runAsUserName, setRunAsUserName] = React.useState<string | null>(null)
  const [runAsSaving, setRunAsSaving] = React.useState(false)
  const [viewAsUserId, setViewAsUserId] = React.useState<string | null>(null)
  const [isSaving, setIsSaving] = React.useState(false)
  const [isDirty, setIsDirty] = React.useState(false)
  const [availableReports, setAvailableReports] = React.useState<ReportOption[]>([])
  const [librarySearch, setLibrarySearch] = React.useState('')
  const [newTileKind, setNewTileKind] = React.useState<DashboardTileKind>('report')
  const [bindingsTileId, setBindingsTileId] = React.useState<string | null>(null)
  const [settingsTileId, setSettingsTileId] = React.useState<string | null>(null)
  const [editBreakpoint, setEditBreakpoint] = React.useState<DashboardBreakpoint>('lg')
  const [editPanelCollapsed, setEditPanelCollapsed] = React.useState(false)
  React.useEffect(() => {
    setEditPanelCollapsed(readJsonFromLocalStorage<boolean>(EDIT_PANEL_STORAGE_KEY, false) === true)
  }, [])
  const setEditPanelCollapsedPersisted = React.useCallback((next: boolean) => {
    setEditPanelCollapsed(next)
    writeJsonToLocalStorage(EDIT_PANEL_STORAGE_KEY, next)
  }, [])
  const [pageRef, pageWidth] = useElementWidth<HTMLDivElement>()

  const applyDetail = React.useCallback((found: DashboardDetail) => {
    const storedParams = readParameterDefs(found.parameters)
    const storedFilters = parseDashboardFilters(found.filters)
    setDashboard(found)
    setLayout(parseLayout(found.layout))
    setDashboardParams(storedParams)
    setParamValues(initialParamValues(storedParams))
    setFiltersConfig(storedFilters)
    setFilterValues(effectiveFilterValues(storedFilters.filters, undefined))
    setRefreshInterval(found.refreshIntervalMinutes ?? null)
    setRunAs({ mode: found.runAsMode ?? 'viewer', runAsUserId: found.runAsUserId ?? null, allowViewAs: found.allowViewAs === true })
  }, [])

  React.useEffect(() => {
    if (!dashboardId) return
    let active = true
    async function load() {
      setIsLoading(true)
      setLoadError(null)
      try {
        const search = new URLSearchParams({ id: dashboardId, pageSize: '1' })
        const [call, reportsCall] = await Promise.all([
          apiCall<{ items?: DashboardDetail[] }>(`/api/reports/dashboards?${search.toString()}`, undefined, { fallback: { items: [] } }),
          apiCall<{ items?: ReportListItem[] }>('/api/reports/reports?pageSize=100', undefined, { fallback: { items: [] } }),
        ])
        if (!active) return
        if (!call.ok) {
          setLoadError(tRef.current('reports.dashboards.detail.error.load', 'Failed to load dashboard.'))
          return
        }
        const found = Array.isArray(call.result?.items) ? call.result!.items![0] : undefined
        if (!found) {
          setLoadError(tRef.current('reports.dashboards.detail.error.notFound', 'Dashboard not found or not visible.'))
          return
        }
        applyDetail(found)
        if (reportsCall.ok && Array.isArray(reportsCall.result?.items)) {
          setAvailableReports(reportsCall.result!.items!.map((report) => ({
            id: report.id,
            name: report.name,
            type: report.type,
            datasetId: report.datasetId,
            definition: report.definition ?? null,
            parameters: readParameterDefs(report.parameters),
          })))
        }
      } catch (err) {
        if (active) setLoadError(err instanceof Error ? err.message : tRef.current('reports.dashboards.detail.error.load', 'Failed to load dashboard.'))
      } finally {
        if (active) setIsLoading(false)
      }
    }
    load()
    return () => { active = false }
  }, [applyDetail, dashboardId, reloadToken])

  /** Picks up the version / `updatedAt` a save produced, so the next save sends a current optimistic lock. */
  const syncVersion = React.useCallback(async (id: string) => {
    const call = await apiCall<{ items?: DashboardDetail[] }>(`/api/reports/dashboards?${new URLSearchParams({ id, pageSize: '1' }).toString()}`, undefined, { fallback: { items: [] } })
    const found = call.ok && Array.isArray(call.result?.items) ? call.result!.items![0] : undefined
    if (!found) return
    setDashboard((prev) => (prev && prev.id === found.id ? { ...prev, version: found.version, updatedAt: found.updatedAt } : prev))
  }, [])

  const reloadDashboard = React.useCallback(() => {
    setIsDirty(false)
    setViewMode('view')
    setReloadToken((value) => value + 1)
  }, [])

  React.useEffect(() => {
    if (!dashboard || runAs.mode !== 'specified_user') {
      setRunAsUserName(null)
      return
    }
    let active = true
    apiCall<{ runAsUserName?: string | null }>(`/api/reports/dashboards/${encodeURIComponent(dashboard.id)}/run-as`).then((call) => {
      if (active) setRunAsUserName(call.ok ? call.result?.runAsUserName ?? null : null)
    })
    return () => { active = false }
  }, [dashboard, runAs.mode, runAs.runAsUserId])

  const canEdit = dashboard?.permission === 'edit'
  const editing = canEdit && viewMode === 'edit'
  const markDirty = React.useCallback(() => setIsDirty(true), [])
  const reportsById = React.useMemo(() => new Map(availableReports.map((report) => [report.id, report])), [availableReports])

  const runParams = React.useMemo(() => {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(paramValues)) {
      if (value !== undefined && value !== '') out[key] = value
    }
    return out
  }, [paramValues])

  const savedTileIds = React.useMemo(() => parseLayout(dashboard?.layout).tiles.map((tile) => tile.id), [dashboard?.layout])
  const tiles = useDashboardTiles({
    dashboardId: dashboard?.id ?? null,
    tileIds: savedTileIds,
    run: { params: runParams, filters: filterValues, viewAsUserId },
    refreshIntervalMinutes: viewMode === 'view' ? refreshInterval : null,
  })

  const viewBreakpoint = breakpointForWidth(pageWidth)
  const activeBreakpoint: DashboardBreakpoint = editing ? editBreakpoint : viewBreakpoint
  const displayTiles = React.useMemo(() => {
    const rects = resolveBreakpointLayout(layout.tiles, activeBreakpoint, layout.breakpoints)
    const byId = new Map(layout.tiles.map((tile) => [tile.id, tile]))
    return rects.map((rect) => ({ ...byId.get(rect.id)!, ...rect }))
  }, [activeBreakpoint, layout.breakpoints, layout.tiles])
  const activeGrid = { ...layout.grid, cols: activeBreakpoint === 'lg' ? layout.grid.cols : BREAKPOINT_COLS[activeBreakpoint] }

  const updateParamValue = React.useCallback((key: string, value: unknown) => {
    setParamValues((prev) => ({ ...prev, [key]: value }))
  }, [])

  const updateFilterValue = React.useCallback((filterId: string, value: unknown) => {
    setFilterValues((prev) => {
      const next = { ...prev }
      if (value === undefined) delete next[filterId]
      else next[filterId] = value
      return next
    })
  }, [])

  const addTile = React.useCallback((kind: DashboardTileKind, report?: ReportOption) => {
    let createdId: string | null = null
    setLayout((prev) => {
      const id = nextTileId(prev)
      createdId = id
      const draft = defaultTileFor(kind, id, { x: 0, y: 0, ...DEFAULT_TILE_SIZE }, report)
      const slot = findFreeSlot(prev.tiles, { w: draft.w, h: draft.h }, prev.grid.cols)
      return { ...prev, tiles: [...prev.tiles, { ...draft, ...slot }] }
    })
    markDirty()
    if (kind !== 'report') window.setTimeout(() => { if (createdId) setSettingsTileId(createdId) }, 0)
  }, [markDirty])

  const updateTile = React.useCallback((id: string, patch: Partial<Tile>) => {
    setLayout((prev) => ({ ...prev, tiles: prev.tiles.map((tile) => (tile.id === id ? { ...tile, ...patch } : tile)) }))
    markDirty()
  }, [markDirty])

  const removeTile = React.useCallback((id: string) => {
    setLayout((prev) => ({
      ...prev,
      tiles: prev.tiles.filter((tile) => tile.id !== id),
      breakpoints: prev.breakpoints
        ? { md: prev.breakpoints.md?.filter((rect) => rect.id !== id), sm: prev.breakpoints.sm?.filter((rect) => rect.id !== id) }
        : undefined,
    }))
    setFiltersConfig((prev) => {
      if (!prev.mappings[id]) return prev
      const mappings = { ...prev.mappings }
      delete mappings[id]
      return { ...prev, mappings }
    })
    markDirty()
  }, [markDirty])

  const duplicateTile = React.useCallback((id: string) => {
    let copyId: string | null = null
    setLayout((prev) => {
      const source = prev.tiles.find((tile) => tile.id === id)
      if (!source) return prev
      copyId = nextTileId(prev)
      const slot = findFreeSlot(prev.tiles, { w: source.w, h: source.h }, prev.grid.cols)
      return { ...prev, tiles: [...prev.tiles, { ...source, id: copyId, ...slot }] }
    })
    setFiltersConfig((prev) => (prev.mappings[id] && copyId ? { ...prev, mappings: { ...prev.mappings, [copyId]: { ...prev.mappings[id] } } } : prev))
    markDirty()
  }, [markDirty])

  const handleLayoutChange = React.useCallback((next: Array<Tile & { x: number; y: number; w: number; h: number }>) => {
    setLayout((prev) => {
      if (activeBreakpoint === 'lg') {
        const byId = new Map(next.map((tile) => [tile.id, tile]))
        return { ...prev, tiles: prev.tiles.map((tile) => {
          const moved = byId.get(tile.id)
          return moved ? { ...tile, x: moved.x, y: moved.y, w: moved.w, h: moved.h } : tile
        }) }
      }
      const rects = next.map(({ id, x, y, w, h }) => ({ id, x, y, w, h }))
      return { ...prev, breakpoints: { ...(prev.breakpoints ?? {}), [activeBreakpoint]: rects } }
    })
    markDirty()
  }, [activeBreakpoint, markDirty])

  const tileMinSize = React.useCallback((tile: Tile): TileMinSize => {
    if (tile.kind !== 'report' || tile.mode === 'summary') return DEFAULT_TILE_MIN_SIZE
    const definition = tile.reportId ? reportsById.get(tile.reportId)?.definition : undefined
    return definition?.type === 'chart' ? CHART_TILE_MIN_SIZE : DEFAULT_TILE_MIN_SIZE
  }, [reportsById])

  const resetBreakpoint = React.useCallback(() => {
    if (editBreakpoint === 'lg') return
    setLayout((prev) => ({ ...prev, breakpoints: { ...(prev.breakpoints ?? {}), [editBreakpoint]: undefined } }))
    markDirty()
  }, [editBreakpoint, markDirty])

  const parameterCandidates = React.useMemo(() => {
    const seen = new Map<string, ParameterDef>()
    for (const param of dashboardParams) seen.set(param.key, param)
    for (const tile of layout.tiles) {
      for (const param of (tile.reportId ? reportsById.get(tile.reportId)?.parameters : undefined) ?? []) {
        if (!seen.has(param.key)) seen.set(param.key, param)
      }
    }
    return Array.from(seen.values())
  }, [dashboardParams, layout.tiles, reportsById])

  const handleSave = React.useCallback(async () => {
    if (!dashboard || !canEdit || isSaving) return
    setIsSaving(true)
    const filters = cleanFiltersForSave(filtersConfig)
    const payload = {
      id: dashboard.id,
      layout,
      filters,
      version: dashboard.version,
    }
    try {
      await runMutation({
        operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(dashboard.updatedAt), () =>
          apiCallOrThrow('/api/reports/dashboards', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })),
        context: { formId: 'reports.dashboard.composer', resourceKind: 'reports.dashboard', resourceId: dashboard.id },
        mutationPayload: payload,
      })
      flash(t('reports.dashboards.detail.success.save', 'Dashboard saved.'), 'success')
      setIsDirty(false)
      setFiltersConfig(filters)
      setDashboard((prev) => prev ? { ...prev, layout, filters, version: prev.version + 1 } : prev)
      await syncVersion(dashboard.id)
    } catch (err) {
      if (surfaceRecordConflict(err, t, { onRefresh: reloadDashboard })) return
      flash(err instanceof Error ? err.message : t('reports.dashboards.detail.error.save', 'Failed to save dashboard.'), 'error')
    } finally {
      setIsSaving(false)
    }
  }, [canEdit, dashboard, filtersConfig, isSaving, layout, reloadDashboard, runMutation, syncVersion, t])

  const handleSettingsSaved = React.useCallback((values: DashboardSettingsValues) => {
    if (!dashboard) return
    setSettingsOpen(false)
    setDashboard((prev) => prev ? {
      ...prev,
      name: values.name,
      description: values.description,
      parameters: values.parameters,
      filters: values.filters,
      refreshIntervalMinutes: values.refreshIntervalMinutes,
      version: prev.version + 1,
    } : prev)
    setDashboardParams(values.parameters)
    setParamValues((prev) => {
      const next = initialParamValues(values.parameters)
      for (const param of values.parameters) {
        if (prev[param.key] !== undefined) next[param.key] = prev[param.key]
      }
      return next
    })
    setFiltersConfig(values.filters)
    setFilterValues((prev) => effectiveFilterValues(values.filters.filters, prev))
    setRefreshInterval(values.refreshIntervalMinutes)
    void syncVersion(dashboard.id).then(() => tiles.refresh())
  }, [dashboard, syncVersion, tiles])

  const handleRunAsSave = React.useCallback(async (next: RunAsState) => {
    if (!dashboard) return
    setRunAsSaving(true)
    const payload = { mode: next.mode, runAsUserId: next.mode === 'specified_user' ? next.runAsUserId : null, allowViewAs: next.mode === 'specified_user' && next.allowViewAs }
    try {
      await runMutation({
        operation: () => apiCallOrThrow(`/api/reports/dashboards/${encodeURIComponent(dashboard.id)}/run-as`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
        context: { formId: 'reports.dashboard.run-as', resourceKind: 'reports.dashboard', resourceId: dashboard.id },
        mutationPayload: payload,
      })
      setRunAs({ mode: payload.mode, runAsUserId: payload.runAsUserId ?? null, allowViewAs: payload.allowViewAs })
      setDashboard((prev) => prev ? { ...prev, runAsMode: payload.mode, runAsUserId: payload.runAsUserId ?? null, allowViewAs: payload.allowViewAs, version: prev.version + 1 } : prev)
      setViewAsUserId(null)
      flash(t('reports.dashboard.runAs.saved', 'Dashboard identity updated.'), 'success')
      await syncVersion(dashboard.id)
      tiles.refresh()
    } catch (err) {
      flash(err instanceof Error ? err.message : t('reports.dashboard.runAs.error', 'Failed to change the dashboard identity.'), 'error')
    } finally {
      setRunAsSaving(false)
    }
  }, [dashboard, runMutation, syncVersion, t, tiles])

  const [isExporting, setIsExporting] = React.useState(false)
  // The PDF prints what the viewer sees: the current parameters and filter-bar selection.
  const handleExportPdf = React.useCallback(async () => {
    if (!dashboard) return
    setIsExporting(true)
    try {
      const call = await apiCall<{ error?: { message?: string } }>(
        `/api/reports/dashboards/${encodeURIComponent(dashboard.id)}/export`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            format: 'pdf',
            params: runParams,
            filters: filterValues,
            ...(viewAsUserId ? { viewAsUserId } : {}),
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          }),
        },
      )
      if (!call.ok) {
        flash(call.result?.error?.message ?? t('reports.detail.error.export', 'Export failed.'), 'error')
        return
      }
      flash(t('reports.detail.export.started', 'The export is being prepared. You will be notified when the file is ready to download.'), 'info')
    } catch {
      flash(t('reports.detail.error.export', 'Export failed.'), 'error')
    } finally {
      setIsExporting(false)
    }
  }, [dashboard, filterValues, runParams, t, viewAsUserId])

  const handleDelete = React.useCallback(async () => {
    if (!dashboard || !canEdit) return
    const confirmed = await confirm({
      title: t('reports.dashboards.detail.delete.confirm', 'Delete dashboard "{name}"?', { name: dashboard.name }),
      variant: 'destructive',
    })
    if (!confirmed) return
    try {
      await runMutation({
        operation: () => apiCallOrThrow(`/api/reports/dashboards?id=${encodeURIComponent(dashboard.id)}`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
        }),
        context: { formId: 'reports.dashboard.composer', resourceKind: 'reports.dashboard', resourceId: dashboard.id },
        mutationPayload: { id: dashboard.id },
      })
      flash(t('reports.dashboards.detail.success.delete', 'Dashboard deleted.'), 'success')
      router.push('/backend/reports/dashboards')
    } catch (err) {
      flash(err instanceof Error ? err.message : t('reports.dashboards.detail.error.delete', 'Failed to delete dashboard.'), 'error')
    }
  }, [canEdit, confirm, dashboard, router, runMutation, t])

  const handleLeaveEdit = React.useCallback(async () => {
    if (isDirty) {
      const confirmed = await confirm({
        title: t('reports.dashboards.detail.edit.discardConfirm', 'Discard unsaved changes?'),
        variant: 'destructive',
      })
      if (!confirmed) return
      if (dashboard) {
        setLayout(parseLayout(dashboard.layout))
        setFiltersConfig(parseDashboardFilters(dashboard.filters))
      }
      setIsDirty(false)
    }
    setViewMode('view')
  }, [confirm, dashboard, isDirty, t])

  const viewAsUsers = usePrincipalUsers(Boolean(runAs.mode === 'specified_user' && runAs.allowViewAs && features.canViewDashboardAs && features.isAdmin), 'subtree')

  const drillTo = React.useCallback((tile: Tile, clicked: DrillFilter[]) => {
    if (!tile.reportId) return
    const applied = tileFilterConditions(parseDashboardFilters(dashboard?.filters), tile.id, filterValues)
    const filters = [...filterExprsToDrill(applied.filters), ...clicked]
    router.push(buildTileReportHref({
      reportId: tile.reportId,
      filters,
      dashboardParams: runParams,
      paramBindings: tile.paramBindings,
      fromRunAs: runAs.mode === 'specified_user',
      returnTo: dashboard ? dashboardReturnPath(dashboard.id) : undefined,
    }))
  }, [dashboard, filterValues, router, runAs.mode, runParams])

  if (isLoading) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('reports.dashboards.detail.loading', 'Loading dashboard…')} />
        </PageBody>
      </Page>
    )
  }

  if (loadError || !dashboard) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage
            label={loadError ?? t('reports.dashboards.detail.error.notFound', 'Dashboard not found.')}
            action={(
              <Button asChild variant="outline" size="sm">
                <Link href="/backend/reports/dashboards">
                  <ArrowLeft className="size-4" aria-hidden />
                  <span>{t('reports.dashboards.detail.actions.backToList', 'Back to dashboards')}</span>
                </Link>
              </Button>
            )}
          />
        </PageBody>
      </Page>
    )
  }

  const query = librarySearch.trim().toLowerCase()
  const libraryReports = query
    ? availableReports.filter((report) => report.name.toLowerCase().includes(query))
    : availableReports
  const bindingsTile = bindingsTileId ? layout.tiles.find((tile) => tile.id === bindingsTileId) : undefined
  const settingsTile = settingsTileId ? layout.tiles.find((tile) => tile.id === settingsTileId) : undefined
  const savedFilters = parseDashboardFilters(dashboard.filters)
  const filterLabel = (filterId: string) => savedFilters.filters.find((filter) => filter.id === filterId)?.label ?? filterId
  const formatDateTime = (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })

  const tileFit = (tile: Tile): TileFit => {
    if (tile.kind === 'metric' || tile.kind === 'gauge') return 'scale'
    if (tile.kind !== 'report') return 'scroll'
    const definition = tile.reportId ? reportsById.get(tile.reportId)?.definition : undefined
    return definition?.type === 'chart' && tile.mode !== 'summary' ? 'chart' : 'scroll'
  }

  const renderTileBody = (tile: Tile, state: TileState | undefined, bodyHeight: number) => {
    const report = tile.reportId ? reportsById.get(tile.reportId) : undefined
    const valueClassName = valueTextClassForHeight(bodyHeight)
    const result = state?.result ?? null
    if (tile.kind === 'text') {
      return tile.text?.markdown
        ? <MarkdownView source={tile.text.markdown} />
        : <p className="text-xs text-muted-foreground">{t('reports.dashboard.tile.emptyText', 'Add text in the tile settings.')}</p>
    }
    if (state?.unsaved || (editing && !result && !state?.loading)) {
      return <p className="text-xs text-muted-foreground">{t('reports.dashboards.detail.tiles.saveToRender', 'Save the dashboard to render this tile.')}</p>
    }
    if (!result || (state?.loading && !result)) {
      return (
        <div className="flex h-full flex-col gap-2 py-2" aria-busy="true">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-full min-h-12 w-full" />
        </div>
      )
    }
    if (result.status === 'too_heavy') {
      return <TooHeavyNotice estimateRows={typeof result.error?.estimateRows === 'number' ? result.error.estimateRows : null} />
    }
    if (result.status === 'forbidden') {
      return (
        <div className="rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-sm text-status-warning-text">
          {t('reports.run.errors.forbidden', 'You do not have access to this report.')}
        </div>
      )
    }
    if (result.status === 'error') {
      return (
        <div className="flex flex-col items-start gap-2 rounded-md border border-status-error-border bg-status-error-bg px-3 py-2 text-sm text-status-error-text">
          <span>{result.error?.message ?? t('reports.dashboards.detail.tiles.error', 'Failed to render tile.')}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => tiles.retry(tile.id)}>
            <RotateCw className="size-3.5" aria-hidden />
            <span>{t('reports.dashboard.tile.retry', 'Retry')}</span>
          </Button>
        </div>
      )
    }
    if (tile.kind === 'metric' && result.metric) {
      return <MetricTileView metric={result.metric as MetricView} onDrill={tile.reportId ? () => drillTo(tile, []) : undefined} valueClassName={valueClassName} />
    }
    if (tile.kind === 'gauge' && result.gauge) {
      return <GaugeTileView gauge={result.gauge as GaugeView} valueClassName={valueTextClassForHeight(bodyHeight, 'text-2xl')} />
    }
    const meta = readRunMeta(result.meta)
    if (tile.kind === 'record_list') {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
      return (
        <RecordListTileView
          compact
          rows={result.rows ?? []}
          columns={result.recordList?.columns ?? []}
          recordHref={result.recordList?.recordHref ?? null}
          columnLabel={(column) => {
            const descriptor = findColumn(meta.columns, column)
            return descriptor?.labelKey ? t(descriptor.labelKey, column) : column
          }}
          formatValue={(value, column, row) => formatReportValue(value, findColumn(meta.columns, column), {
            locale,
            timeZone,
            translate: (key, fallback) => t(key, fallback),
            row,
            fkLabels: meta.fkLabels,
          })}
        />
      )
    }
    const definition = report?.definition ?? null
    const groupKeys = definition?.type === 'grouped' ? definition.groupBy : []
    const granularity = definition && (definition.type === 'grouped' || definition.type === 'chart') ? definition.granularity : undefined
    const chartX = definition?.type === 'chart' ? definition.chart?.xField : undefined
    return (
      <ReportResultView
        rows={result.rows ?? []}
        meta={meta}
        definition={tile.mode === 'summary' && definition?.type === 'chart' ? null : definition}
        preferTable={tile.mode === 'summary'}
        maxRows={tile.mode === 'summary' ? 10 : 25}
        compact
        chartHeight={bodyHeight > 0 ? bodyHeight : undefined}
        valueClassName={valueTextClassForHeight(bodyHeight, 'text-2xl')}
        onDrillRow={groupKeys.length ? (row) => {
          const drill = drillFiltersForRow(row, groupKeys, granularity)
          if (drill) drillTo(tile, drill)
        } : undefined}
        onDrillPoint={chartX ? (value) => {
          const drill = drillFiltersForRow({ [chartX]: value }, [chartX], granularity)
          if (drill) drillTo(tile, drill)
        } : undefined}
      />
    )
  }

  const renderTile = (tile: Tile, handles: { moveHandle: React.ReactNode }) => {
    const report = tile.reportId ? reportsById.get(tile.reportId) : undefined
    const state = tiles.states.get(tile.id)
    const result = state?.result
    const title = tile.title || report?.name || t(`reports.dashboard.tile.kind.${tile.kind}`, t('reports.dashboards.detail.tiles.untitled', 'Untitled tile'))
    const overrideCount = Object.keys(tile.paramBindings ?? {}).length
    const ignored = result?.filters?.ignored ?? []
    const chartOnly = tile.kind === 'report' && tile.mode === 'chart-only'
    return (
      <article ref={tiles.registerTile(tile.id)} className="flex h-full flex-col overflow-hidden rounded-md border border-border bg-card" data-testid={`dashboard-tile-${tile.id}`}>
        {chartOnly && !editing ? null : (
          <header className={editing ? 'flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2' : 'flex items-center gap-2 border-b border-border/60 px-3 py-2'}>
            {editing ? (
              // Title gets its own row while editing: the controls below would squeeze it to a few pixels in a narrow tile.
              <div className="flex w-full min-w-0 items-center gap-2">
                {handles.moveHandle}
                <Input
                  value={tile.title ?? ''}
                  onChange={(event) => updateTile(tile.id, { title: event.target.value || undefined })}
                  placeholder={title}
                  title={tile.title || title}
                  aria-label={t('reports.dashboards.detail.tiles.title', 'Tile title')}
                  data-testid={`dashboard-tile-title-${tile.id}`}
                  className="h-8 min-w-0 flex-1 text-sm"
                />
              </div>
            ) : handles.moveHandle}
            {editing ? null : (
              <SimpleTooltip content={result?.asOf ? t('reports.dashboard.asOf', 'As of {time}', { time: formatDateTime(result.asOf) }) : null}>
                <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{title}</h3>
              </SimpleTooltip>
            )}
            {!editing && ignored.length ? (
              <SimpleTooltip content={t('reports.dashboard.filters.ignoredTooltip', 'Not filtered by: {filters}', { filters: ignored.map(filterLabel).join(', ') })}>
                <span className="text-muted-foreground" aria-label={t('reports.dashboard.filters.ignored', 'Some dashboard filters do not apply to this tile')}>
                  <FilterX className="size-3.5" aria-hidden />
                </span>
              </SimpleTooltip>
            ) : null}
            {!editing && state?.loading && result ? <Spinner className="size-3.5" /> : null}
            {editing ? (
              <div className="ml-auto flex items-center gap-1">
                {tile.kind === 'report' ? (
                  <Select value={tile.mode} onValueChange={(value) => updateTile(tile.id, { mode: value as Tile['mode'] })}>
                    <SelectTrigger className="h-8 w-32" aria-label={t('reports.dashboards.detail.tiles.modeLabel', 'Display')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TILE_MODES.map((mode) => (
                        <SelectItem key={mode} value={mode}>{t(`reports.dashboards.detail.tiles.mode.${mode}`, mode)}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : null}
                {tile.kind !== 'report' || savedFilters.filters.length || filtersConfig.filters.length ? (
                  <IconButton variant="ghost" size="sm" aria-label={t('reports.dashboard.tile.settings', 'Tile settings')} onClick={() => setSettingsTileId(tile.id)}>
                    <Settings2 className="size-3.5" aria-hidden />
                  </IconButton>
                ) : null}
                {REPORT_KINDS.has(tile.kind) ? (
                  <IconButton
                    variant="ghost"
                    size="sm"
                    aria-label={t('reports.dashboards.detail.tiles.bindings', 'Tile parameters')}
                    aria-pressed={overrideCount > 0}
                    onClick={() => setBindingsTileId(tile.id)}
                  >
                    <SlidersHorizontal className="size-3.5" aria-hidden />
                  </IconButton>
                ) : null}
                <IconButton variant="ghost" size="sm" aria-label={t('reports.dashboard.tile.duplicate', 'Duplicate tile')} onClick={() => duplicateTile(tile.id)}>
                  <Copy className="size-3.5" aria-hidden />
                </IconButton>
                <IconButton variant="ghost" size="sm" aria-label={t('reports.dashboards.detail.tiles.remove', 'Remove tile')} onClick={() => removeTile(tile.id)}>
                  <X className="size-3.5" aria-hidden />
                </IconButton>
              </div>
            ) : report ? (
              <Link
                href={buildTileReportHref({ reportId: report.id, filters: [], dashboardParams: runParams, paramBindings: tile.paramBindings, fromRunAs: false, returnTo: dashboardReturnPath(dashboard.id) })}
                className="shrink-0 text-xs text-muted-foreground hover:text-foreground hover:underline"
              >
                {t('reports.dashboards.detail.tiles.openReport', 'Open report')}
              </Link>
            ) : null}
          </header>
        )}
        <TileBody fit={tileFit(tile)} className="px-3 py-2">
          {(size) => renderTileBody(tile, state, Math.max(0, size.height))}
        </TileBody>
      </article>
    )
  }

  const runAsLabel = runAsUserName ?? t('reports.dashboard.runAs.unknownUser', 'another user')

  return (
    <Page>
      <PageBody>
        <div ref={pageRef} className="flex flex-col gap-4">
          <FormHeader
            mode="detail"
            backHref="/backend/reports/dashboards"
            backLabel={t('reports.dashboards.detail.actions.backToList', 'Back to dashboards')}
            title={dashboard.name}
            subtitle={dashboard.description || undefined}
            statusBadge={!editing && tiles.asOf ? (
              <p className="text-xs text-muted-foreground" data-testid="dashboard-as-of">
                {t('reports.dashboard.asOf', 'As of {time}', { time: formatDateTime(tiles.asOf) })}
                {refreshInterval ? ` · ${t('reports.dashboard.refresh.auto', 'Refreshes every {minutes} min', { minutes: refreshInterval })}` : ''}
              </p>
            ) : null}
            actionsContent={(
                <div className="flex items-center gap-2">
                  <Button type="button" variant="outline" onClick={tiles.refresh} disabled={tiles.anyLoading || layout.tiles.length === 0}>
                    {tiles.anyLoading ? <Spinner className="size-4" /> : <RefreshCw className="size-4" aria-hidden />}
                    <span>{t('reports.dashboards.detail.actions.refresh', 'Refresh')}</span>
                  </Button>
                  {features.canExport && !editing ? (
                    <Button type="button" variant="outline" onClick={() => void handleExportPdf()} disabled={isExporting || layout.tiles.length === 0}>
                      {isExporting ? <Spinner className="size-4" /> : <FileDown className="size-4" aria-hidden />}
                      <span>{t('reports.dashboards.detail.actions.exportPdf', 'Export PDF')}</span>
                    </Button>
                  ) : null}
                  {features.canAuthor && !editing ? (
                    <Button type="button" variant="outline" onClick={() => setDuplicateOpen(true)} data-testid="dashboard-duplicate">
                      <Copy className="size-4" aria-hidden />
                      <span>{t('reports.dashboards.detail.actions.duplicate', 'Duplicate')}</span>
                    </Button>
                  ) : null}
                  {canEdit && !editing ? (
                    <Button type="button" variant="outline" onClick={() => setViewMode('edit')}>
                      <Pencil className="size-4" aria-hidden />
                      <span>{t('reports.dashboards.detail.actions.edit', 'Edit')}</span>
                    </Button>
                  ) : null}
                  {canEdit ? (
                    <IconButton
                      type="button"
                      variant="outline"
                      size="lg"
                      aria-label={t('reports.dashboard.settings.open', 'Dashboard settings')}
                      title={t('reports.dashboard.settings.open', 'Dashboard settings')}
                      onClick={() => setSettingsOpen(true)}
                      data-testid="dashboard-settings-open"
                    >
                      <Settings className="size-4" aria-hidden />
                    </IconButton>
                  ) : null}
                  {editing ? (
                    <>
                      <Button type="button" variant="outline" onClick={() => void handleLeaveEdit()}>
                        <Eye className="size-4" aria-hidden />
                        <span>{t('reports.dashboards.detail.actions.view', 'View')}</span>
                      </Button>
                      <Button type="button" onClick={() => void handleSave()} disabled={isSaving || !isDirty}>
                        <Save className="size-4" aria-hidden />
                        <span>{isSaving ? t('reports.dashboards.detail.actions.saving', 'Saving…') : t('reports.dashboards.detail.actions.save', 'Save')}</span>
                      </Button>
                      <Button type="button" variant="destructive" onClick={() => void handleDelete()}>
                        <Trash2 className="size-4" aria-hidden />
                        <span>{t('reports.dashboards.detail.actions.delete', 'Delete')}</span>
                      </Button>
                    </>
                  ) : null}
                </div>
            )}
          />

          {duplicateOpen ? (
            <DuplicateDialog
              open
              onOpenChange={setDuplicateOpen}
              kind="dashboard"
              source={{ id: dashboard.id, name: dashboard.name, folderId: dashboard.folderId }}
              onDuplicated={(id) => router.push(`/backend/reports/dashboards/${id}`)}
            />
          ) : null}
          {runAs.mode === 'specified_user' ? (
            <div className="flex flex-wrap items-center gap-3 rounded-md border border-status-info-border bg-status-info-bg px-4 py-2 text-sm text-status-info-text" data-testid="dashboard-run-as-banner">
              <span>
                {viewAsUserId
                  ? t('reports.dashboard.runAs.bannerViewAs', 'Data shown as {user}', { user: viewAsUsers.find((user) => user.id === viewAsUserId)?.label ?? t('reports.dashboard.runAs.you', 'you') })
                  : t('reports.dashboard.runAs.banner', 'Data shown as {user}', { user: runAsLabel })}
              </span>
              {runAs.allowViewAs && features.canViewDashboardAs ? (
                <Select
                  value={viewAsUserId ?? DEFAULT_RUN_AS}
                  onValueChange={(value) => setViewAsUserId(value === DEFAULT_RUN_AS ? null : value)}
                >
                  <SelectTrigger className="h-8 w-56" aria-label={t('reports.dashboard.runAs.viewAs', 'View as')}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_RUN_AS}>{t('reports.dashboard.runAs.viewAsDefault', 'Dashboard user ({user})', { user: runAsLabel })}</SelectItem>
                    {viewAsUsers.map((user) => <SelectItem key={user.id} value={user.id}>{user.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              ) : null}
            </div>
          ) : null}

          {dashboardParams.length > 0 ? (
            <section
              className="flex flex-wrap items-end gap-4 rounded-md border border-border bg-card px-4 py-3"
              aria-label={t('reports.dashboards.detail.parameters.bar', 'Dashboard parameters')}
            >
              {dashboardParams.map((param) => (
                <div key={param.key} className="flex min-w-48 flex-col gap-1">
                  <Label htmlFor={`dashboard-param-${param.key}`} className="text-xs text-muted-foreground">
                    {parameterLabel(param, t)}
                  </Label>
                  <ParameterValueInput
                    id={`dashboard-param-${param.key}`}
                    param={param}
                    value={paramValues[param.key]}
                    onChange={(value) => updateParamValue(param.key, value)}
                  />
                </div>
              ))}
            </section>
          ) : null}

          <DashboardFiltersBar filters={savedFilters.filters} values={filterValues} onChange={updateFilterValue} />

          <div className={editing ? 'flex flex-col gap-4 lg:flex-row lg:items-start' : ''}>
            {editing && editPanelCollapsed ? (
              <CollapsedPanelRail
                onExpand={() => setEditPanelCollapsedPersisted(false)}
                label={t('reports.dashboards.detail.panel.expand', 'Show panel')}
                testId="reports-dashboard-panel-expand"
                railTestId="reports-dashboard-panel-rail"
              />
            ) : null}
            {editing && !editPanelCollapsed ? (
              <aside className="w-full shrink-0 space-y-4 rounded-md border border-border bg-card p-4 lg:w-72" data-testid="reports-dashboard-edit-panel">
                <section className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-overline text-muted-foreground">{t('reports.dashboards.detail.sections.addTile', 'Add tile')}</h2>
                    <IconButton
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setEditPanelCollapsedPersisted(true)}
                      aria-label={t('reports.dashboards.detail.panel.collapse', 'Hide panel')}
                      aria-expanded
                      data-testid="reports-dashboard-panel-collapse"
                    >
                      <PanelLeftClose className="size-3.5" aria-hidden />
                    </IconButton>
                  </div>
                  <Select value={newTileKind} onValueChange={(value) => setNewTileKind(value as DashboardTileKind)}>
                    <SelectTrigger className="h-8" aria-label={t('reports.dashboard.tile.kindLabel', 'Tile kind')}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {TILE_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{t(`reports.dashboard.tile.kind.${kind}`, kind)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  {REPORT_KINDS.has(newTileKind) ? (
                    <>
                      <Input
                        value={librarySearch}
                        onChange={(event) => setLibrarySearch(event.target.value)}
                        placeholder={t('reports.dashboards.detail.add.search', 'Search reports')}
                        aria-label={t('reports.dashboards.detail.add.search', 'Search reports')}
                      />
                      {libraryReports.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          {availableReports.length === 0
                            ? t('reports.dashboards.detail.add.noReports', 'No reports available — create some first.')
                            : t('reports.dashboards.detail.add.noMatch', 'No reports match.')}
                        </p>
                      ) : (
                        <ul className="max-h-96 space-y-1 overflow-y-auto">
                          {libraryReports
                            .filter((report) => newTileKind === 'report' || report.type !== 'flat_list')
                            .map((report) => (
                              <li key={report.id}>
                                <Button
                                  type="button"
                                  variant="outline"
                                  className="h-auto w-full justify-between px-3 py-2 text-left"
                                  onClick={() => addTile(newTileKind, report)}
                                >
                                  <span className="flex min-w-0 flex-col items-start gap-0.5">
                                    <span className="truncate font-medium">{report.name}</span>
                                    <span className="text-xs text-muted-foreground">{t(`reports.list.types.${report.type}`, report.type)}</span>
                                  </span>
                                  <Plus className="size-4 text-muted-foreground" aria-hidden />
                                </Button>
                              </li>
                            ))}
                        </ul>
                      )}
                    </>
                  ) : (
                    <Button type="button" variant="outline" className="w-full" onClick={() => addTile(newTileKind)}>
                      <Plus className="size-4" aria-hidden />
                      <span>{t('reports.dashboard.tile.add', 'Add {kind} tile', { kind: t(`reports.dashboard.tile.kind.${newTileKind}`, newTileKind) })}</span>
                    </Button>
                  )}
                </section>
              </aside>
            ) : null}

            <section className={editing ? 'min-w-0 flex-1 space-y-3' : ''} data-testid="reports-dashboard-grid-section">
              {editing ? (
                <div className="flex flex-wrap items-center gap-3">
                  <SegmentedControl value={editBreakpoint} onValueChange={(value) => setEditBreakpoint(value as DashboardBreakpoint)} aria-label={t('reports.dashboard.layout.breakpoint', 'Layout')}>
                    <SegmentedControlItem value="lg">{t('reports.dashboard.layout.lg', 'Desktop')}</SegmentedControlItem>
                    <SegmentedControlItem value="md">{t('reports.dashboard.layout.md', 'Tablet')}</SegmentedControlItem>
                    <SegmentedControlItem value="sm">{t('reports.dashboard.layout.sm', 'Phone')}</SegmentedControlItem>
                  </SegmentedControl>
                  {editBreakpoint !== 'lg' ? (
                    <Button type="button" variant="ghost" size="sm" onClick={resetBreakpoint} disabled={!layout.breakpoints?.[editBreakpoint]?.length}>
                      {t('reports.dashboard.layout.reset', 'Reset to automatic layout')}
                    </Button>
                  ) : null}
                  <span className="text-xs text-muted-foreground">{t('reports.dashboard.layout.keyboardHint', 'Arrow keys move, Shift + arrow keys resize')}</span>
                </div>
              ) : null}
              <div className={editing && editBreakpoint === 'md' ? 'max-w-3xl' : editing && editBreakpoint === 'sm' ? 'max-w-sm' : ''}>
                {layout.tiles.length === 0 ? (
                  <div className="rounded-md border border-dashed border-border bg-muted/30 px-4 py-10 text-center text-sm text-muted-foreground">
                    {editing
                      ? t('reports.dashboards.detail.tiles.emptyComposer', 'Add reports from the library to place tiles.')
                      : canEdit
                        ? t('reports.dashboards.detail.tiles.emptyEditable', 'This dashboard has no tiles yet. Click Edit to add some.')
                        : t('reports.dashboards.detail.tiles.emptyReadOnly', 'This dashboard has no tiles yet.')}
                  </div>
                ) : (
                  <DashboardGrid
                    tiles={displayTiles}
                    grid={activeGrid}
                    editing={editing}
                    onLayoutChange={handleLayoutChange}
                    renderTile={renderTile}
                    minSizeFor={tileMinSize}
                  />
                )}
              </div>
            </section>
          </div>
        </div>
        {bindingsTile && bindingsTile.reportId ? (
          <TileBindingsDialog
            open={Boolean(bindingsTile)}
            onOpenChange={(open) => { if (!open) setBindingsTileId(null) }}
            tileTitle={bindingsTile.title || reportsById.get(bindingsTile.reportId)?.name || bindingsTile.id}
            reportParameters={reportsById.get(bindingsTile.reportId)?.parameters ?? []}
            dashboardParameters={dashboardParams}
            value={bindingsTile.paramBindings ?? EMPTY_BINDINGS}
            onApply={(next) => updateTile(bindingsTile.id, { paramBindings: Object.keys(next).length > 0 ? next : undefined })}
          />
        ) : null}
        {settingsTile ? (
          <TileSettingsDialog
            open={Boolean(settingsTile)}
            onOpenChange={(open) => { if (!open) setSettingsTileId(null) }}
            tile={settingsTile}
            reportDefinition={settingsTile.reportId ? reportsById.get(settingsTile.reportId)?.definition ?? null : null}
            reportDatasetId={settingsTile.reportId ? reportsById.get(settingsTile.reportId)?.datasetId ?? null : null}
            filters={cleanFiltersForSave(filtersConfig).filters}
            mapping={filtersConfig.mappings[settingsTile.id] ?? EMPTY_MAPPING}
            onApply={(next, mapping) => {
              updateTile(settingsTile.id, next)
              setFiltersConfig((prev) => {
                const mappings = { ...prev.mappings }
                if (Object.keys(mapping).length) mappings[settingsTile.id] = mapping
                else delete mappings[settingsTile.id]
                return { ...prev, mappings }
              })
            }}
          />
        ) : null}
        {settingsOpen ? (
          <DashboardSettingsDialog
            open
            onOpenChange={setSettingsOpen}
            dashboardId={dashboard.id}
            updatedAt={dashboard.updatedAt}
            version={dashboard.version}
            initial={{
              name: dashboard.name,
              description: dashboard.description,
              parameters: dashboardParams,
              filters: filtersConfig,
              refreshIntervalMinutes: refreshInterval,
            }}
            parameterCandidates={parameterCandidates}
            cleanFilters={cleanFiltersForSave}
            runAs={runAs}
            canSetRunAs={features.canSetDashboardRunAs}
            onRunAsSave={(next) => void handleRunAsSave(next)}
            runAsSaving={runAsSaving}
            onSaved={handleSettingsSaved}
            onRefresh={reloadDashboard}
          />
        ) : null}
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}
