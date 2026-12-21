"use client"

import * as React from 'react'
import { Plus, Sparkles } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { FancyButton } from '@open-mercato/ui/primitives/fancy-button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { InjectionSpot } from '../../injection/InjectionSpot'
import { loadDashboardWidgetModule } from '../widgetRegistry'
import { WidgetDataBatchProvider } from '../widgetData'
import { useAnalyticsCatalog } from '../analyticsCatalog'
import { normalizePersonalViewFilters, normalizeViewFilters } from '@open-mercato/shared/modules/dashboard/blockQuery'
import { ViewFilterRow, listViewDimensions } from './ViewFilterRow'
import type { DashboardGlobalDateRange, DashboardLayoutItem, DashboardViewFilter, DashboardWidgetModule, DashboardWidgetRenderContext, DashboardWidgetSize } from '@open-mercato/shared/modules/dashboard/widgets'
import { DashboardHeader } from './DashboardHeader'
import { DashboardToolbar } from './DashboardToolbar'
import { EmptyViewCreator } from './EmptyViewCreator'
import { GridLayout, sizeToSpanClass } from './GridLayout'
import { defaultGlobalRange, GLOBAL_RANGE_PRESETS, resolveGlobalDateRange, type DashboardDateRangeCompare, type DashboardDateRangePreset } from './dateRange'
import { emptyLayoutHistory, pushLayoutHistory, redoLayoutHistory, undoLayoutHistory, type LayoutHistory } from './layoutHistory'
import { AddWidgetDrawer, CUSTOM_METRIC_WIDGET_ID } from './AddWidgetDrawer'
import { ComposeViewDialog, type ComposeResult } from './ComposeViewDialog'
import { AiBuiltMark } from './AiBuiltMark'
import { ShareViewDialog } from './ShareViewDialog'
import type { ViewShareAudience } from './DashboardHeader'
import { DASHBOARD_HOME_BRIEF, sharedViewKey } from './DashboardHeader'
import { WidgetCardV2, type DashboardWidgetCatalogItem } from './WidgetCardV2'
import type { DashboardSortableHandle } from './GridLayout'
import type { VisualizationKind } from '../../charts/VisualizationPicker'
import {
  DASHBOARD_BRIEF_WIDGET_ID,
  DASHBOARD_GENERATED_WIDGET_ID,
  DASHBOARD_PIN_WIDGET_EVENT,
  DASHBOARD_SAVE_GENERATED_VIEW_EVENT,
  type DashboardHomeMode,
  type DashboardPinWidgetDetail,
  type DashboardSaveGeneratedViewDetail,
} from '../events'
import { DashboardCatalogProvider } from '../catalogContext'
import { readJsonFromLocalStorage, writeJsonToLocalStorage } from '@open-mercato/shared/lib/browser/safeLocalStorage'

const TOOLS_VISIBLE_STORAGE_KEY = 'om:dashboard:tools-visible'
const INERT_DRAG_HANDLE: DashboardSortableHandle = { setActivatorNodeRef: () => {}, attributes: {} }

type LayoutSaveOutcome = 'saved' | 'conflict' | 'failed' | 'skipped'

const logger = createLogger('ui').child({ component: 'DashboardScreenV2' })

type PersonalViewFilters = Record<string, DashboardViewFilter[]>
type LayoutPreferences = {
  dateRange?: Partial<DashboardGlobalDateRange> | null
  /** Filters of a saved view; travel with the view like its date range. */
  filters?: DashboardViewFilter[] | null
  /** The user's own filter sets for views shared with them, keyed by `sharedViewKey`. */
  viewFilters?: PersonalViewFilters | null
}
export type DashboardPreset = { id: string; name: string; items: DashboardLayoutItem[]; preferences?: LayoutPreferences | null }
export type SharedDashboardView = {
  ownerUserId: string
  ownerLabel: string | null
  presetId: string
  name: string
  items: DashboardLayoutItem[]
  preferences?: LayoutPreferences | null
  isDefault: boolean
  hidden: boolean
}
type LayoutEnvelope = { items?: DashboardLayoutItem[]; preferences?: LayoutPreferences | null; presets?: DashboardPreset[]; activePresetId?: string | null; homeDefault?: string | null }
type LayoutResponse = { updatedAt?: string | null; layout?: LayoutEnvelope | DashboardLayoutItem[]; preferences?: LayoutPreferences | null; widgets?: DashboardWidgetCatalogItem[]; allowedWidgetIds?: string[]; canConfigure?: boolean; context?: DashboardWidgetRenderContext | null; meta?: { degraded: boolean } }

export const MAX_DASHBOARD_PRESETS = 12
type ModuleState = { loading: boolean; module: DashboardWidgetModule<unknown> | null; error: string | null }

const DEFAULT_SIZE: DashboardWidgetSize = 'md'
const NO_VIEW_FILTERS: DashboardViewFilter[] = []

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
}

function sortLayout(items: DashboardLayoutItem[]): DashboardLayoutItem[] {
  return [...items].sort((a, b) => (a.order ?? a.priority ?? 0) - (b.order ?? b.priority ?? 0)).map((item, index) => ({ ...item, order: index, priority: index }))
}

// Splice alone is not enough: updateLayout re-sorts by the order field, so the moved
// items MUST be reindexed to their new array positions or the sort reverts the move.
export function reorderLayoutItems(items: DashboardLayoutItem[], activeId: string, overId: string): DashboardLayoutItem[] {
  const next = [...items]
  const from = next.findIndex((item) => item.id === activeId)
  const to = next.findIndex((item) => item.id === overId)
  if (from === -1 || to === -1) return items
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next.map((item, index) => ({ ...item, order: index, priority: index }))
}

function normalizeDateRange(raw?: Partial<DashboardGlobalDateRange> | null): DashboardGlobalDateRange {
  const preset = GLOBAL_RANGE_PRESETS.includes(raw?.preset as DashboardDateRangePreset) ? raw?.preset as DashboardDateRangePreset : defaultGlobalRange().preset
  const compareValues: DashboardDateRangeCompare[] = ['previous_period', 'previous_year', 'none']
  const compare = compareValues.includes(raw?.compare as DashboardDateRangeCompare) ? raw?.compare as DashboardDateRangeCompare : defaultGlobalRange().compare
  try {
    const resolved = resolveGlobalDateRange(preset, raw?.from, raw?.to)
    return { preset, from: resolved.from, to: resolved.to, compare }
  } catch {
    return defaultGlobalRange()
  }
}

function normalizeLayout(data: LayoutResponse) {
  const envelope = Array.isArray(data.layout) ? { items: data.layout, preferences: data.preferences, presets: undefined, activePresetId: undefined, homeDefault: undefined } : data.layout
  const rawPresets = (envelope && !Array.isArray(envelope) ? envelope.presets : undefined) ?? []
  const presets: DashboardPreset[] = rawPresets.map((preset) => ({ id: preset.id, name: preset.name, items: sortLayout(preset.items ?? []), preferences: preset.preferences ?? null }))
  const rawActive = (envelope && !Array.isArray(envelope) ? envelope.activePresetId : undefined) ?? null
  const activePresetId = presets.some((preset) => preset.id === rawActive) ? rawActive : null
  const rawHome = (envelope && !Array.isArray(envelope) ? envelope.homeDefault : undefined) ?? null
  const homeDefault = rawHome === DASHBOARD_HOME_BRIEF || presets.some((preset) => preset.id === rawHome) ? rawHome : null
  return {
    items: sortLayout(envelope?.items ?? []),
    dateRange: normalizeDateRange(envelope?.preferences?.dateRange ?? data.preferences?.dateRange),
    viewFilters: normalizeViewFilters(envelope?.preferences?.filters),
    personalFilters: normalizePersonalViewFilters(envelope?.preferences?.viewFilters) ?? {},
    presets,
    activePresetId,
    homeDefault,
  }
}

function serializeItems(items: DashboardLayoutItem[]) {
  return items.map((item, index) => ({ id: item.id, widgetId: item.widgetId, order: index, priority: index, size: item.size ?? DEFAULT_SIZE, ...(item.height ? { height: item.height } : {}), ...(item.accent ? { accent: item.accent } : {}), ...(item.query ? { query: item.query } : {}), settings: item.settings ?? null }))
}

function serializeDateRange(dateRange: DashboardGlobalDateRange) {
  return dateRange.preset === 'custom'
    ? { preset: dateRange.preset, from: dateRange.from, to: dateRange.to, compare: dateRange.compare }
    : { preset: dateRange.preset, compare: dateRange.compare }
}

function buildPayload(items: DashboardLayoutItem[], dateRange: DashboardGlobalDateRange, presets: DashboardPreset[] = [], activePresetId: string | null = null, homeDefault: string | null = null, viewFilters: DashboardViewFilter[] = [], personalFilters: PersonalViewFilters = {}) {
  const preferences = { dateRange: serializeDateRange(dateRange), ...(viewFilters.length > 0 ? { filters: viewFilters } : {}) }
  // The personal sets are always sent, also when empty: the server keeps the stored ones when the key is missing.
  const payload: Record<string, unknown> = { items: serializeItems(items), preferences: { ...preferences, viewFilters: personalFilters } }
  if (homeDefault) payload.homeDefault = homeDefault
  // Always sent, also when empty: the server reads a missing list as "this client does not know about
  // views" and keeps the stored ones, so deleting the last view needs an explicit empty list.
  // The live layout is mirrored into the active preset so switching back is lossless.
  payload.presets = presets.map((preset) => preset.id === activePresetId
    ? { id: preset.id, name: preset.name, items: serializeItems(items), preferences }
    : { id: preset.id, name: preset.name, items: serializeItems(preset.items), ...(preset.preferences?.dateRange ? { preferences: { dateRange: preset.preferences.dateRange, ...(preset.preferences.filters && preset.preferences.filters.length > 0 ? { filters: preset.preferences.filters } : {}) } } : {}) })
  if (presets.length > 0 && activePresetId) payload.activePresetId = activePresetId
  return payload
}

export function DashboardScreenV2() {
  const scopeVersion = useOrganizationScopeVersion()
  return <ScopedDashboardScreen key={scopeVersion} scopeVersion={scopeVersion} />
}

function ScopedDashboardScreen({ scopeVersion }: { scopeVersion: number }) {
  const t = useT()
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'dashboard.v2.layout', blockedMessage: t('dashboard.v2.saveFailed') })
  const [loading, setLoading] = React.useState(true)
  const [degraded, setDegraded] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [layout, setLayout] = React.useState<DashboardLayoutItem[]>([])
  const [catalog, setCatalog] = React.useState<DashboardWidgetCatalogItem[]>([])
  const [allowedWidgetIds, setAllowedWidgetIds] = React.useState<string[]>([])
  const [canConfigure, setCanConfigure] = React.useState(false)
  const [context, setContext] = React.useState<DashboardWidgetRenderContext | null>(null)
  const [dateRange, setDateRange] = React.useState<DashboardGlobalDateRange>(() => defaultGlobalRange())
  const [editing, setEditing] = React.useState(false)
  const [settingsId, setSettingsId] = React.useState<string | null>(null)
  const [addOpen, setAddOpen] = React.useState(false)
  const [composeOpen, setComposeOpen] = React.useState(false)
  const [composeGoal, setComposeGoal] = React.useState<string | null>(null)
  const [composed, setComposed] = React.useState<ComposeResult | null>(null)
  const [wizard, setWizard] = React.useState<{ widgetId: string; itemId: string | null; initialSettings: unknown } | null>(null)
  const [pendingScrollId, setPendingScrollId] = React.useState<string | null>(null)
  // The brief opens first unless the user marked a saved view as the default (`homeDefault`).
  const [homeMode, setHomeMode] = React.useState<DashboardHomeMode>('brief')
  const [homeDefault, setHomeDefault] = React.useState<string | null>(null)
  const homeDefaultRef = React.useRef<string | null>(null)
  // Per-viewer convenience: the floating tool dock can be tucked away; editing always shows it.
  const [toolsVisible, setToolsVisible] = React.useState(true)
  React.useEffect(() => { setToolsVisible(readJsonFromLocalStorage<boolean>(TOOLS_VISIBLE_STORAGE_KEY, true) !== false) }, [])
  const toggleTools = React.useCallback(() => {
    setToolsVisible((current) => {
      const next = !current
      writeJsonToLocalStorage(TOOLS_VISIBLE_STORAGE_KEY, next)
      return next
    })
  }, [])
  const initialViewAppliedRef = React.useRef(false)
  const [modules, setModules] = React.useState<Record<string, ModuleState>>({})
  const [refreshToken, setRefreshToken] = React.useState(0)
  const [presets, setPresets] = React.useState<DashboardPreset[]>([])
  const [activePresetId, setActivePresetId] = React.useState<string | null>(null)
  const [sharedViews, setSharedViews] = React.useState<SharedDashboardView[]>([])
  const [ownShares, setOwnShares] = React.useState<Record<string, ViewShareAudience>>({})
  const [canShareOrganization, setCanShareOrganization] = React.useState(false)
  const [viewingShared, setViewingShared] = React.useState<SharedDashboardView | null>(null)
  // The date range of a view shared by someone else is the viewer's own and is never stored; the
  // personal range stays untouched while it is open and comes back when the viewer leaves it.
  const [sharedDateRange, setSharedDateRange] = React.useState<DashboardGlobalDateRange | null>(null)
  // Filters of the open own view (stored with it, like its date range) and the user's own
  // filter sets for views shared with them.
  const [viewFilters, setViewFilters] = React.useState<DashboardViewFilter[]>([])
  const viewFiltersRef = React.useRef<DashboardViewFilter[]>([])
  const [personalFilters, setPersonalFilters] = React.useState<PersonalViewFilters>({})
  const personalFiltersRef = React.useRef<PersonalViewFilters>({})
  const [entityTypesByItem, setEntityTypesByItem] = React.useState<Record<string, string[]>>({})
  const applyViewFilters = React.useCallback((next: DashboardViewFilter[]) => {
    viewFiltersRef.current = next
    setViewFilters(next)
  }, [])
  const [shareOpen, setShareOpen] = React.useState(false)
  const appliedSharedDefaultRef = React.useRef(false)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  // Draft editing session: while `editing` is true nothing is persisted — operations
  // stack onto the history and only Save flushes them; Cancel restores the baseline.
  const historyRef = React.useRef<LayoutHistory>(emptyLayoutHistory())
  const historyTagRef = React.useRef<string | null>(null)
  const draftBaselineRef = React.useRef<DashboardLayoutItem[] | null>(null)
  const [historyVersion, setHistoryVersion] = React.useState(0)
  const saveQueueRef = React.useRef<Promise<unknown>>(Promise.resolve())
  // Every layout change bumps the revision; a load that started before a change, or while a save
  // was still running, must not put the older server copy back on screen.
  const layoutRevisionRef = React.useRef(0)
  const pendingSavesRef = React.useRef(0)
  const layoutRef = React.useRef(layout)
  const dateRangeRef = React.useRef(dateRange)
  const presetsRef = React.useRef(presets)
  const activePresetIdRef = React.useRef(activePresetId)
  // load() re-runs on i18n identity changes; once the user picked
  // a range, a background reload must never clobber it with the server-stored one.
  const dateRangeTouchedRef = React.useRef(false)
  const editingRef = React.useRef(false)
  React.useEffect(() => { editingRef.current = editing }, [editing])
  const pendingAddsRef = React.useRef<DashboardWidgetCatalogItem[]>([])
  const [waitingForWidgets, setWaitingForWidgets] = React.useState(false)
  const [layoutBusy, setLayoutBusy] = React.useState(false)
  const layoutBusyRef = React.useRef(false)
  // Saves before the first successful load would persist the empty initial presets and wipe the user's saved views.
  const loadedRef = React.useRef(false)
  // Version of the stored layout this tab last read or wrote; sent as the optimistic-lock header on every save.
  const layoutVersionRef = React.useRef<string | null>(null)
  const reloadAfterConflictRef = React.useRef<() => Promise<void>>(async () => {})

  React.useEffect(() => { layoutRef.current = layout }, [layout])
  React.useEffect(() => { dateRangeRef.current = dateRange }, [dateRange])
  React.useEffect(() => { presetsRef.current = presets }, [presets])
  React.useEffect(() => { activePresetIdRef.current = activePresetId }, [activePresetId])

  const isCurrentScope = React.useCallback(() => scopeVersion === getCurrentOrganizationScopeVersion(), [scopeVersion])
  const loadOwnSharesRef = React.useRef<() => Promise<void>>(async () => {})
  const queueLayoutSave = React.useCallback((items: DashboardLayoutItem[], range = dateRangeRef.current, presetList = presetsRef.current, activeId = activePresetIdRef.current, home = homeDefaultRef.current, filters = viewFiltersRef.current): Promise<LayoutSaveOutcome> => {
    layoutRevisionRef.current += 1
    if (!canConfigure) return Promise.resolve('skipped')
    if (!loadedRef.current) {
      logger.warn('Skipped a dashboard layout save requested before the layout finished loading')
      return Promise.resolve('skipped')
    }
    const payload = buildPayload(items, range, presetList, activeId, home, filters, personalFiltersRef.current)
    // A save queued in one organization never runs after the user switched to another one.
    pendingSavesRef.current += 1
    const run = saveQueueRef.current.then(async (): Promise<LayoutSaveOutcome> => {
      try {
        if (!isCurrentScope()) return 'skipped'
        await runMutation({
          isCurrent: isCurrentScope,
          operation: async () => {
            // The saved version travels with every write; a tab holding an older copy gets a 409 instead of overwriting.
            const call = await withScopedApiRequestHeaders(buildOptimisticLockHeader(layoutVersionRef.current), () => apiCall<{ updatedAt?: string | null }>('/api/dashboards/layout', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }))
            if (!call.ok) throw Object.assign(new Error(`[internal] dashboard layout save failed with status ${call.status}`), { status: call.status, body: call.result })
            if (typeof call.result?.updatedAt === 'string') layoutVersionRef.current = call.result.updatedAt
            return call
          },
          context: { entityId: 'dashboards.layout', operation: 'update', retryLastMutation },
          mutationPayload: payload,
        })
        if (!isCurrentScope()) return 'skipped'
        setError(null)
        return 'saved'
      } catch (err) {
        if (!isCurrentScope()) return 'skipped'
        if (extractOptimisticLockConflict(err)) {
          surfaceRecordConflict(err, t, { title: t('dashboard.v2.conflict.title'), onRefresh: () => { void reloadAfterConflictRef.current() } })
          return 'conflict'
        }
        logger.error('Failed to save dashboard layout', { err })
        setError(t('dashboard.v2.saveFailed'))
        return 'failed'
      } finally {
        pendingSavesRef.current -= 1
      }
    })
    saveQueueRef.current = run
    return run
  }, [canConfigure, isCurrentScope, retryLastMutation, runMutation, t])

  const resetEditingSession = React.useCallback(() => {
    editingRef.current = false
    pendingAddsRef.current = []
    setWaitingForWidgets(false)
    setAddOpen(false)
    setWizard(null)
    setEditing(false)
    setSettingsId(null)
    setComposed(null)
    draftBaselineRef.current = null
    historyRef.current = emptyLayoutHistory()
    historyTagRef.current = null
    setHistoryVersion((value) => value + 1)
  }, [])

  const load = React.useCallback(async (replaceDraft = false) => {
    // Only the first load swaps the grid for the skeleton. A reload of a layout that is already
    // on screen (i18n identity change, org-scope tick, refresh after a conflict) keeps the blocks
    // mounted, so an open popover, a drag or a block's own state survives it; the blocks are asked
    // to refresh their data once the reload is in.
    const background = loadedRef.current
    const revisionAtStart = layoutRevisionRef.current
    const hadPendingSave = pendingSavesRef.current > 0
    if (!background) setLoading(true)
    setError(null)
    let reloaded = false
    try {
      const call = await apiCall<LayoutResponse>('/api/dashboards/layout')
      if (!call.ok || !call.result) throw new Error(`Failed with status ${call.status}`)
      setDegraded(call.result.meta?.degraded === true)
      const normalized = normalizeLayout(call.result)
      const briefInCatalog = (call.result.widgets ?? []).some((meta) => meta.id === DASHBOARD_BRIEF_WIDGET_ID)
      let nextItems = normalized.items
      let nextPresets = normalized.presets
      let nextActive = normalized.activePresetId
      let nextRange = normalized.dateRange
      let nextViewFilters = normalized.viewFilters
      // There is no standalone dashboard any more: a legacy layout saved outside any view
      // becomes the first saved view so it shows up as a tab next to the brief. It is
      // persisted by the next regular save, not by this read.
      if (nextPresets.length === 0 && nextItems.length > 0) {
        const migrated: DashboardPreset = { id: generateId(), name: t('dashboard.v2.views.migratedName'), items: nextItems, preferences: { dateRange: nextRange } }
        nextPresets = [migrated]
        nextActive = migrated.id
      }
      if (!initialViewAppliedRef.current) {
        initialViewAppliedRef.current = true
        const home = normalized.homeDefault
        const homePreset = home && home !== DASHBOARD_HOME_BRIEF ? nextPresets.find((preset) => preset.id === home) ?? null : null
        if (homePreset) {
          if (nextActive !== homePreset.id) {
            nextActive = homePreset.id
            nextItems = sortLayout(homePreset.items)
            nextRange = normalizeDateRange(homePreset.preferences?.dateRange ?? undefined)
            nextViewFilters = normalizeViewFilters(homePreset.preferences?.filters)
          }
          setHomeMode('grid')
        } else {
          setHomeMode(briefInCatalog ? 'brief' : 'grid')
        }
        setHomeDefault(home)
        homeDefaultRef.current = home
      }
      // A background reload (i18n identity change, org-scope tick) must not clobber the
      // layout mid-customization — replacing the items recreates the sortable context and
      // cancels an in-flight drag. Outside editing, only swap state when content changed
      // so item identity stays stable.
      const staleRead = hadPendingSave || layoutRevisionRef.current !== revisionAtStart
      if (replaceDraft && !staleRead) {
        resetEditingSession()
        dateRangeTouchedRef.current = false
        homeDefaultRef.current = normalized.homeDefault
        setHomeDefault(normalized.homeDefault)
        setViewingShared(null)
        setHomeMode(nextActive || !briefInCatalog ? 'grid' : 'brief')
      }
      if (!editingRef.current && !staleRead && JSON.stringify(nextItems) !== JSON.stringify(layoutRef.current)) {
        layoutRef.current = nextItems
        setLayout(nextItems)
      }
      if (!dateRangeTouchedRef.current && !staleRead) {
        dateRangeRef.current = nextRange
        setDateRange(nextRange)
      }
      if (!editingRef.current && !staleRead) {
        applyViewFilters(nextViewFilters)
        personalFiltersRef.current = normalized.personalFilters
        setPersonalFilters(normalized.personalFilters)
        setPresets(nextPresets)
        presetsRef.current = nextPresets
        setActivePresetId(nextActive)
        activePresetIdRef.current = nextActive
        // The version follows the presets it describes; a draft keeps the version it started from.
        layoutVersionRef.current = typeof call.result.updatedAt === 'string' ? call.result.updatedAt : null
      }
      setCatalog(call.result.widgets ?? [])
      loadedRef.current = true
      reloaded = background
      setAllowedWidgetIds(call.result.allowedWidgetIds ?? [])
      setCanConfigure(!!call.result.canConfigure)
      setContext(call.result.context ?? null)
      if (!call.result.canConfigure) resetEditingSession()
    } catch (err) {
      logger.error('Failed to load dashboard layout', { err })
      setError(t('dashboard.v2.loadFailed'))
    } finally {
      setLoading(false)
      if (reloaded) setRefreshToken((value) => value + 1)
    }
  }, [applyViewFilters, resetEditingSession, t])

  React.useEffect(() => { void load() }, [load])
  const metaById = React.useMemo(() => new Map(catalog.map((meta) => [meta.id, meta])), [catalog])
  const resolveWidgetIllustration = React.useCallback(
    (meta: DashboardWidgetCatalogItem) => meta.visualization ?? modules[meta.loaderKey]?.module?.metadata?.visualization ?? null,
    [modules],
  )

  const loadModule = React.useCallback((meta: DashboardWidgetCatalogItem, force = false) => {
    const current = modules[meta.loaderKey]
    if (!force && current) return
    setModules((prev) => ({ ...prev, [meta.loaderKey]: { loading: true, module: null, error: null } }))
    void loadDashboardWidgetModule(meta.loaderKey)
      .then((module) => setModules((prev) => ({ ...prev, [meta.loaderKey]: module ? { loading: false, module, error: null } : { loading: false, module: null, error: t('dashboard.v2.widgetLoadFailed') } })))
      .catch((err) => {
        logger.error('Failed to load dashboard widget module', { err })
        setModules((prev) => ({ ...prev, [meta.loaderKey]: { loading: false, module: null, error: t('dashboard.v2.widgetLoadFailed') } }))
      })
  }, [modules, t])

  React.useEffect(() => {
    const ids = new Set(layout.map((item) => item.widgetId))
    for (const item of viewingShared?.items ?? []) ids.add(item.widgetId)
    if (homeMode === 'brief') ids.add(DASHBOARD_BRIEF_WIDGET_ID)
    for (const meta of catalog) if (ids.has(meta.id) || editing || addOpen) loadModule(meta)
  }, [addOpen, catalog, editing, homeMode, layout, loadModule, viewingShared])

  const resolveWidgetText = React.useCallback((meta: DashboardWidgetCatalogItem, field: 'title' | 'description', fallback: string | null): string | null => {
    const keys = [`${meta.id}.${field}`, `dashboard.widgets.${meta.id}.${field}`]
    if (meta.id.includes('.')) {
      const parts = meta.id.split('.')
      const last = parts.pop()
      keys.unshift(`${parts.join('.')}.widgets.${last}.${field}`)
    }
    for (const key of keys) {
      const translated = t(key)
      if (translated !== key) return translated
    }
    return fallback
  }, [t])

  const resolveWidgetTitle = React.useCallback((meta: DashboardWidgetCatalogItem): string => {
    return resolveWidgetText(meta, 'title', meta.title) ?? meta.title
  }, [resolveWidgetText])

  const resolveWidgetDescription = React.useCallback((meta: DashboardWidgetCatalogItem): string | null => {
    return resolveWidgetText(meta, 'description', meta.description ?? null)
  }, [resolveWidgetText])

  const updateLayout = React.useCallback((producer: (prev: DashboardLayoutItem[]) => DashboardLayoutItem[], historyTag: string | null = null) => {
    // Compute from the ref and queue the save OUTSIDE the state updater — React
    // StrictMode double-invokes updaters in dev, which would double the PUT.
    if (layoutBusyRef.current) return
    const prev = layoutRef.current
    const produced = producer(prev)
    if (produced === prev) return
    const next = sortLayout(produced)
    if (editingRef.current) {
      // Consecutive operations sharing a tag (e.g. typing through one widget's
      // settings form) coalesce into a single undo step.
      if (historyTag === null || historyTag !== historyTagRef.current) {
        historyRef.current = pushLayoutHistory(historyRef.current, prev)
      }
      historyTagRef.current = historyTag
      setHistoryVersion((value) => value + 1)
    } else {
      queueLayoutSave(next)
    }
    layoutRef.current = next
    setLayout(next)
  }, [queueLayoutSave])

  const addLoadedWidget = React.useCallback((meta: DashboardWidgetCatalogItem) => {
    const state = modules[meta.loaderKey]
    const mod = state?.module
    if (!mod) {
      setError(t('dashboard.v2.widgetLoadFailed'))
      return
    }
    if (mod.SetupWizard) {
      setAddOpen(false)
      try {
        const initial = mod.hydrateSettings ? mod.hydrateSettings(meta.defaultSettings ?? null) : (meta.defaultSettings ?? null)
        setWizard({ widgetId: meta.id, itemId: null, initialSettings: initial })
      } catch (err) {
        logger.warn('Failed to open dashboard widget setup', { err })
        reportTelemetryError(err, { module: 'dashboards', code: 'dashboards.widget_setup_failed' })
        setError(t('dashboard.v2.widgetLoadFailed'))
      }
      return
    }
    const newId = generateId()
    updateLayout((prev) => [...prev, { id: newId, widgetId: meta.id, order: prev.length, priority: prev.length, size: meta.defaultSize ?? DEFAULT_SIZE, settings: meta.defaultSettings ?? null }])
    // The drawer stays open so several widgets can be added in one pass.
    setPendingScrollId(newId)
  }, [modules, t, updateLayout])

  // Adds run in click order. One whose module is still loading waits for it (a widget with a setup
  // wizard must not land as an empty card), and the adds clicked after it wait behind it.
  const drainPendingAdds = React.useCallback(() => {
    while (pendingAddsRef.current.length > 0) {
      const [next, ...rest] = pendingAddsRef.current
      const state = modules[next.loaderKey]
      if (!state?.module && !state?.error) {
        setWaitingForWidgets(true)
        return
      }
      pendingAddsRef.current = rest
      addLoadedWidget(next)
    }
    setWaitingForWidgets(false)
  }, [addLoadedWidget, modules])

  const handleAddWidget = React.useCallback((meta: DashboardWidgetCatalogItem) => {
    pendingAddsRef.current = [...pendingAddsRef.current, meta]
    loadModule(meta)
    drainPendingAdds()
  }, [drainPendingAdds, loadModule])

  React.useEffect(() => { drainPendingAdds() }, [drainPendingAdds])

  const handleCreateCustom = React.useCallback((kind: VisualizationKind) => {
    const meta = metaById.get(CUSTOM_METRIC_WIDGET_ID)
    if (!meta) return
    const mod = modules[meta.loaderKey]?.module
    const base = meta.defaultSettings && typeof meta.defaultSettings === 'object' ? meta.defaultSettings as Record<string, unknown> : {}
    const seeded = { ...base, visualization: kind }
    setAddOpen(false)
    setWizard({ widgetId: meta.id, itemId: null, initialSettings: mod?.hydrateSettings ? mod.hydrateSettings(seeded) : seeded })
  }, [metaById, modules])

  const moduleForWidget = React.useCallback((widgetId: string) => {
    const meta = metaById.get(widgetId)
    return meta ? modules[meta.loaderKey]?.module ?? null : null
  }, [metaById, modules])

  const handleResize = React.useCallback((id: string, size: DashboardWidgetSize) => {
    updateLayout((prev) => prev.map((entry) => entry.id === id ? { ...entry, size } : entry))
  }, [updateLayout])

  const handleWizardComplete = React.useCallback((settings: unknown) => {
    if (!wizard) return
    const mod = moduleForWidget(wizard.widgetId)
    const raw = mod?.dehydrateSettings ? mod.dehydrateSettings(settings as never) : settings
    if (wizard.itemId == null) {
      const meta = metaById.get(wizard.widgetId)
      const newId = generateId()
      updateLayout((prev) => [...prev, { id: newId, widgetId: wizard.widgetId, order: prev.length, priority: prev.length, size: meta?.defaultSize ?? DEFAULT_SIZE, settings: raw }])
      setPendingScrollId(newId)
    } else {
      const itemId = wizard.itemId
      updateLayout((prev) => prev.map((entry) => entry.id === itemId ? { ...entry, settings: raw } : entry))
    }
    setWizard(null)
  }, [metaById, moduleForWidget, updateLayout, wizard])

  React.useEffect(() => {
    if (!pendingScrollId) return
    const handle = window.setTimeout(() => {
      const target = typeof document !== 'undefined' ? document.querySelector(`[data-dashboard-item-id="${pendingScrollId}"]`) : null
      if (target) (target as HTMLElement).scrollIntoView({ behavior: 'smooth', block: 'center' })
      setPendingScrollId(null)
    }, 80)
    return () => window.clearTimeout(handle)
  }, [pendingScrollId, layout])

  const handleDateRangeChange = React.useCallback((next: DashboardGlobalDateRange) => {
    if (layoutBusyRef.current) return
    if (viewingShared) {
      setSharedDateRange(next)
      setRefreshToken((value) => value + 1)
      return
    }
    dateRangeTouchedRef.current = true
    setDateRange(next)
    dateRangeRef.current = next
    setRefreshToken((value) => value + 1)
    // Persisting mid-draft would flush unsaved layout items; Save picks the range up.
    if (!editingRef.current) queueLayoutSave(layoutRef.current, next)
  }, [queueLayoutSave, viewingShared])

  // Filters of an own view are stored with the view, like its date range, so everyone it is shared
  // with opens it the same way. On a view shared by someone else the change is the viewer's own.
  const handleViewFiltersChange = React.useCallback((next: DashboardViewFilter[]) => {
    if (layoutBusyRef.current) return
    if (viewingShared) {
      const nextPersonal = normalizePersonalViewFilters({ ...personalFiltersRef.current, [sharedViewKey(viewingShared)]: next }) ?? {}
      personalFiltersRef.current = nextPersonal
      setPersonalFilters(nextPersonal)
    } else {
      applyViewFilters(next)
    }
    if (canConfigure && !editingRef.current) queueLayoutSave(layoutRef.current)
  }, [applyViewFilters, canConfigure, queueLayoutSave, viewingShared])

  const handleResetSharedFilters = React.useCallback(() => {
    if (layoutBusyRef.current) return
    if (!viewingShared) return
    const key = sharedViewKey(viewingShared)
    const nextPersonal = Object.fromEntries(Object.entries(personalFiltersRef.current).filter(([viewKey]) => viewKey !== key))
    personalFiltersRef.current = nextPersonal
    setPersonalFilters(nextPersonal)
    if (canConfigure) queueLayoutSave(layoutRef.current)
  }, [canConfigure, queueLayoutSave, viewingShared])

  const handleBlockEntityTypes = React.useCallback((itemId: string, entityTypes: string[]) => {
    setEntityTypesByItem((current) => (
      (current[itemId] ?? []).join('|') === entityTypes.join('|') ? current : { ...current, [itemId]: entityTypes }
    ))
  }, [])

  const handleResetLayout = React.useCallback(() => {
    if (layoutBusyRef.current) return
    if (!canConfigure) return
    const allowed = new Set(allowedWidgetIds)
    const next = catalog.filter((meta) => meta.defaultEnabled && (!allowed.size || allowed.has(meta.id))).map((meta, index) => ({ id: generateId(), widgetId: meta.id, order: index, priority: index, size: meta.defaultSize ?? DEFAULT_SIZE, settings: meta.defaultSettings ?? null }))
    setSettingsId(null)
    if (editingRef.current) {
      // Inside a draft session a reset is just another undoable operation.
      updateLayout(() => next)
      return
    }
    dateRangeTouchedRef.current = false
    const freshDefault = defaultGlobalRange()
    setDateRange(freshDefault)
    dateRangeRef.current = freshDefault
    layoutRef.current = next
    setLayout(next)
    queueLayoutSave(next, freshDefault)
  }, [allowedWidgetIds, canConfigure, catalog, queueLayoutSave, updateLayout])

  // Resetting replaces every tile of the open view, so it always asks first, also inside a draft.
  const confirmResetLayout = React.useCallback(async () => {
    const confirmed = await confirm({
      title: t('dashboard.v2.resetConfirm.title'),
      text: t('dashboard.v2.resetConfirm.text'),
      confirmText: t('dashboard.v2.resetConfirm.confirm'),
      cancelText: t('dashboard.v2.compose.cancel'),
      variant: 'destructive',
    })
    if (confirmed) handleResetLayout()
  }, [confirm, handleResetLayout, t])

  const handleReorder = React.useCallback((activeId: string, overId: string) => {
    updateLayout((prev) => reorderLayoutItems(prev, activeId, overId))
  }, [updateLayout])

  const handleStartEditing = React.useCallback(() => {
    if (layoutBusyRef.current) return
    if (!canConfigure || viewingShared) return
    draftBaselineRef.current = layoutRef.current
    historyRef.current = emptyLayoutHistory()
    historyTagRef.current = null
    setHistoryVersion((value) => value + 1)
    // Set before the re-render, so a change made in the same handler (a pinned block) lands in the
    // draft instead of being saved straight away.
    editingRef.current = true
    setEditing(true)
  }, [canConfigure, viewingShared])

  const pinWidgetRef = React.useRef<(detail: DashboardPinWidgetDetail) => void>(() => {})
  pinWidgetRef.current = (detail) => {
    if (layoutBusyRef.current || !canConfigure || viewingShared) return
    const meta = metaById.get(detail.widgetId)
    if (!meta) {
      flash(t('dashboard.v2.pin.unavailable'), 'error')
      return
    }
    if (layoutRef.current.some((entry) => entry.widgetId === detail.widgetId)) {
      flash(t('dashboard.v2.pin.alreadyPinned', { title: resolveWidgetTitle(meta) }), 'info')
      return
    }
    if (!editingRef.current) handleStartEditing()
    const newId = generateId()
    updateLayout((prev) => [...prev, { id: newId, widgetId: meta.id, order: prev.length, priority: prev.length, size: meta.defaultSize ?? DEFAULT_SIZE, settings: detail.settings ?? meta.defaultSettings ?? null }])
    setPendingScrollId(newId)
    flash(t('dashboard.v2.pin.added', { title: resolveWidgetTitle(meta) }), 'success')
  }

  React.useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<DashboardPinWidgetDetail>).detail
      if (detail && typeof detail.widgetId === 'string') pinWidgetRef.current(detail)
    }
    window.addEventListener(DASHBOARD_PIN_WIDGET_EVENT, listener)
    return () => window.removeEventListener(DASHBOARD_PIN_WIDGET_EVENT, listener)
  }, [])

  const handleAddFromHeader = React.useCallback(() => {
    if (layoutBusyRef.current) return
    if (!editing) handleStartEditing()
    setAddOpen(true)
  }, [editing, handleStartEditing])

  const isDraftDirty = React.useCallback(() => {
    const baseline = draftBaselineRef.current
    return baseline !== null && baseline !== layoutRef.current
  }, [])

  const handleSaveDraft = React.useCallback(async () => {
    if (layoutBusyRef.current || pendingAddsRef.current.length > 0) return
    const dirty = isDraftDirty()
    if (dirty) {
      layoutBusyRef.current = true
      setLayoutBusy(true)
      const outcome = await queueLayoutSave(layoutRef.current)
      layoutBusyRef.current = false
      setLayoutBusy(false)
      // A refused or failed save keeps the draft and its undo history; the error or the conflict
      // bar says why.
      if (outcome !== 'saved') return
    }
    resetEditingSession()
    if (dirty) flash(t('dashboard.v2.edit.saved'), 'success')
  }, [isDraftDirty, queueLayoutSave, resetEditingSession, t])

  const handleApplyComposition = React.useCallback((result: ComposeResult) => {
    if (layoutBusyRef.current) return
    if (!canConfigure || viewingShared) return
    setComposeOpen(false)
    if (!editingRef.current) handleStartEditing()
    const items = result.items.map((item, index) => ({ ...item.layout, order: index, priority: index }))
    const previous = layoutRef.current
    historyRef.current = pushLayoutHistory(historyRef.current, previous)
    historyTagRef.current = null
    setHistoryVersion((value) => value + 1)
    layoutRef.current = items
    setLayout(items)
    setSettingsId(null)
    setComposed(result)
    setRefreshToken((value) => value + 1)
  }, [canConfigure, handleStartEditing, viewingShared])

  const confirmDiscard = React.useCallback(() => confirm({
    title: t('dashboard.v2.edit.discardTitle'),
    text: t('dashboard.v2.edit.discardText'),
    confirmText: t('dashboard.v2.edit.discardConfirm'),
    cancelText: t('dashboard.v2.edit.discardCancel'),
    variant: 'destructive',
  }), [confirm, t])

  reloadAfterConflictRef.current = async () => {
    if (layoutBusyRef.current || (isDraftDirty() && !(await confirmDiscard()))) return
    layoutBusyRef.current = true
    setLayoutBusy(true)
    try {
      await load(true)
    } finally {
      layoutBusyRef.current = false
      setLayoutBusy(false)
    }
  }

  const handleCancelEditing = React.useCallback(async () => {
    if (layoutBusyRef.current) return
    const baseline = draftBaselineRef.current
    if (isDraftDirty() && baseline) {
      if (!(await confirmDiscard())) return
      layoutRef.current = baseline
      setLayout(baseline)
    }
    resetEditingSession()
    if (presetsRef.current.length === 0 && metaById.has(DASHBOARD_BRIEF_WIDGET_ID)) setHomeMode('brief')
  }, [confirmDiscard, isDraftDirty, metaById, resetEditingSession])

  const handleUndo = React.useCallback(() => {
    if (layoutBusyRef.current) return
    const result = undoLayoutHistory(historyRef.current, layoutRef.current)
    if (!result) return
    historyRef.current = result.history
    historyTagRef.current = null
    layoutRef.current = result.items
    setLayout(result.items)
    setHistoryVersion((value) => value + 1)
  }, [])

  const handleRedo = React.useCallback(() => {
    if (layoutBusyRef.current) return
    const result = redoLayoutHistory(historyRef.current, layoutRef.current)
    if (!result) return
    historyRef.current = result.history
    historyTagRef.current = null
    layoutRef.current = result.items
    setLayout(result.items)
    setHistoryVersion((value) => value + 1)
  }, [])

  React.useEffect(() => {
    if (!editing) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z') return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return
      if (typeof document !== 'undefined' && document.querySelector('[role="dialog"]')) return
      event.preventDefault()
      if (event.shiftKey) handleRedo()
      else handleUndo()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [editing, handleRedo, handleUndo])


  // The live layout is the source of truth for the active preset; snapshot it back into
  // the preset list before any switch/save/delete so nothing edited in place is lost.
  const presetsWithLiveActive = React.useCallback((): DashboardPreset[] => {
    const activeId = activePresetIdRef.current
    if (!activeId) return presetsRef.current
    return presetsRef.current.map((preset) => preset.id === activeId
      ? { ...preset, items: layoutRef.current, preferences: { dateRange: dateRangeRef.current, filters: viewFiltersRef.current } }
      : preset)
  }, [])

  const applyPresetContent = React.useCallback((preset: DashboardPreset) => {
    const nextItems = sortLayout(preset.items)
    layoutRef.current = nextItems
    setLayout(nextItems)
    const nextRange = normalizeDateRange(preset.preferences?.dateRange ?? undefined)
    dateRangeTouchedRef.current = true
    dateRangeRef.current = nextRange
    setDateRange(nextRange)
    applyViewFilters(normalizeViewFilters(preset.preferences?.filters))
    setSettingsId(null)
    setRefreshToken((value) => value + 1)
  }, [applyViewFilters])

  const handleSelectBrief = React.useCallback(() => {
    if (layoutBusyRef.current) return
    if (editingRef.current) return
    setViewingShared(null)
    setSettingsId(null)
    setHomeMode('brief')
    setRefreshToken((value) => value + 1)
  }, [])

  const handleSetHomeDefault = React.useCallback((target: string) => {
    if (layoutBusyRef.current) return
    if (!canConfigure) return
    const next = target === DASHBOARD_HOME_BRIEF || presetsRef.current.some((preset) => preset.id === target) ? target : null
    homeDefaultRef.current = next
    setHomeDefault(next)
    queueLayoutSave(layoutRef.current)
  }, [canConfigure, queueLayoutSave])

  const handleSelectPreset = React.useCallback((id: string) => {
    if (layoutBusyRef.current) return
    if (editingRef.current) return
    setViewingShared(null)
    setHomeMode('grid')
    if (activePresetIdRef.current === id) return
    const synced = presetsWithLiveActive()
    const target = synced.find((preset) => preset.id === id)
    if (!target) return
    presetsRef.current = synced
    setPresets(synced)
    activePresetIdRef.current = id
    setActivePresetId(id)
    applyPresetContent(target)
    queueLayoutSave(layoutRef.current, dateRangeRef.current, synced, id)
  }, [applyPresetContent, presetsWithLiveActive, queueLayoutSave])

  const saveNewView = React.useCallback(async (preset: DashboardPreset, base: DashboardPreset[], message: string, share = false) => {
    if (layoutBusyRef.current || pendingAddsRef.current.length > 0) return false
    const nextPresets = [...base, preset]
    const range = normalizeDateRange(preset.preferences?.dateRange)
    const filters = normalizeViewFilters(preset.preferences?.filters)
    layoutBusyRef.current = true
    setLayoutBusy(true)
    try {
      const outcome = await queueLayoutSave(preset.items, range, nextPresets, preset.id, homeDefaultRef.current, filters)
      if (outcome !== 'saved' || !isCurrentScope()) return false
      presetsRef.current = nextPresets
      setPresets(nextPresets)
      activePresetIdRef.current = preset.id
      setActivePresetId(preset.id)
      setViewingShared(null)
      setSharedDateRange(null)
      setHomeMode('grid')
      applyPresetContent(preset)
      resetEditingSession()
      flash(message, 'success')
      if (!share) return true
      const payload = { presetId: preset.id, userIds: [], roleIds: [], everyone: true, isDefault: false }
      try {
        await runMutation({
          isCurrent: isCurrentScope,
          operation: async () => {
            const call = await apiCall('/api/dashboards/views/shares', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
            if (!call.ok) throw new Error('[internal] Failed to share the new dashboard view')
            return call
          },
          context: { entityId: 'dashboards.viewShares', operation: 'update', retryLastMutation },
          mutationPayload: payload,
        })
        if (isCurrentScope()) await loadOwnSharesRef.current()
      } catch (err) {
        if (!isCurrentScope()) return true
        logger.error('Failed to share a newly created dashboard view', { err })
        flash(t('dashboard.v2.share.failed'), 'error')
      }
      return true
    } finally {
      layoutBusyRef.current = false
      setLayoutBusy(false)
    }
  }, [applyPresetContent, isCurrentScope, queueLayoutSave, resetEditingSession, retryLastMutation, runMutation, t])

  const saveGeneratedViewRef = React.useRef<(detail: DashboardSaveGeneratedViewDetail) => void>(() => {})
  saveGeneratedViewRef.current = (detail) => {
    if (!canConfigure || viewingShared || editingRef.current) return
    const meta = metaById.get(DASHBOARD_GENERATED_WIDGET_ID)
    if (!meta) {
      flash(t('dashboard.v2.pin.unavailable'), 'error')
      return
    }
    if (presetsRef.current.length >= MAX_DASHBOARD_PRESETS) {
      flash(t('dashboard.v2.presets.limitReached'), 'error')
      return
    }
    const name = detail.name.trim().slice(0, 80) || t('dashboard.v2.compose.defaultName')
    const items: DashboardLayoutItem[] = [{ id: generateId(), widgetId: meta.id, order: 0, priority: 0, size: 'full', settings: { name, goal: detail.goal, spec: detail.spec } }]
    const id = generateId()
    const preset: DashboardPreset = { id, name, items, preferences: { dateRange: dateRangeRef.current } }
    void saveNewView(preset, presetsWithLiveActive(), t('dashboard.v2.compose.savedAsView', { name }))
  }

  React.useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<DashboardSaveGeneratedViewDetail>).detail
      if (detail && typeof detail.goal === 'string' && detail.spec) saveGeneratedViewRef.current(detail)
    }
    window.addEventListener(DASHBOARD_SAVE_GENERATED_VIEW_EVENT, listener)
    return () => window.removeEventListener(DASHBOARD_SAVE_GENERATED_VIEW_EVENT, listener)
  }, [])

  // A new view starts empty; its empty state is the contextual creator, so nothing opens on top of it.
  const handleCreateView = React.useCallback((rawName: string, audience: 'private' | 'organization' = 'private') => {
    if (!canConfigure || editingRef.current) return
    const name = rawName.trim().slice(0, 80)
    if (!name) return
    if (presetsRef.current.length >= MAX_DASHBOARD_PRESETS) {
      flash(t('dashboard.v2.presets.limitReached'), 'error')
      return
    }
    const id = generateId()
    const preset: DashboardPreset = { id, name, items: [], preferences: { dateRange: dateRangeRef.current } }
    return saveNewView(preset, presetsWithLiveActive(), t('dashboard.v2.views.created', { name }), audience === 'organization')
  }, [canConfigure, presetsWithLiveActive, saveNewView, t])

  const handleSaveComposedAsView = React.useCallback(() => {
    if (!composed || !canConfigure) return
    const name = composed.name.trim().slice(0, 80) || t('dashboard.v2.compose.defaultName')
    if (presetsRef.current.length >= MAX_DASHBOARD_PRESETS) {
      flash(t('dashboard.v2.presets.limitReached'), 'error')
      return
    }
    const id = generateId()
    const preset: DashboardPreset = { id, name, items: layoutRef.current, preferences: { dateRange: dateRangeRef.current } }
    // The draft replaced the open view's tiles on screen only; that view keeps what it had before the draft.
    const baseline = draftBaselineRef.current
    const base = presetsRef.current.map((entry) => entry.id === activePresetIdRef.current && baseline ? { ...entry, items: baseline, preferences: { ...entry.preferences, dateRange: dateRangeRef.current, filters: viewFiltersRef.current } } : entry)
    void saveNewView(preset, base, t('dashboard.v2.compose.savedAsView', { name }))
  }, [canConfigure, composed, saveNewView, t])

  const handleDeletePreset = React.useCallback(async (id: string) => {
    if (layoutBusyRef.current) return
    if (!canConfigure || editingRef.current) return
    const target = presetsRef.current.find((preset) => preset.id === id)
    if (!target) return
    const confirmed = await confirm({
      title: t('dashboard.v2.views.deleteTitle', { name: target.name }),
      text: t('dashboard.v2.views.deleteText'),
      confirmText: t('dashboard.v2.views.deleteConfirm'),
      cancelText: t('dashboard.v2.compose.cancel'),
      variant: 'destructive',
    })
    if (!confirmed) return
    const nextPresets = presetsWithLiveActive().filter((preset) => preset.id !== id)
    presetsRef.current = nextPresets
    setPresets(nextPresets)
    if (homeDefaultRef.current === id) {
      homeDefaultRef.current = null
      setHomeDefault(null)
    }
    let nextActive = activePresetIdRef.current
    if (activePresetIdRef.current === id) {
      const fallback = nextPresets[0] ?? null
      nextActive = fallback?.id ?? null
      activePresetIdRef.current = nextActive
      setActivePresetId(nextActive)
      if (fallback) {
        applyPresetContent(fallback)
      } else {
        layoutRef.current = []
        setLayout([])
        if (metaById.has(DASHBOARD_BRIEF_WIDGET_ID)) setHomeMode('brief')
      }
    }
    queueLayoutSave(layoutRef.current, dateRangeRef.current, nextPresets, nextActive)
  }, [applyPresetContent, canConfigure, confirm, metaById, presetsWithLiveActive, queueLayoutSave, t])

  const loadSharedViews = React.useCallback(async () => {
    try {
      const call = await apiCall<{ views?: SharedDashboardView[] }>('/api/dashboards/views/shared')
      if (!call.ok || !call.result) return
      setSharedViews((call.result.views ?? []).filter((view) => !view.hidden).map((view) => ({ ...view, items: sortLayout(view.items ?? []) })))
    } catch (err) {
      logger.error('Failed to load shared dashboard views', { err })
    }
  }, [])

  React.useEffect(() => { void loadSharedViews() }, [loadSharedViews])

  // Which of the user's own views are shared and with whom; without the share permission the call is
  // refused and the switcher simply shows no markers.
  const loadOwnShares = React.useCallback(async () => {
    try {
      const call = await apiCall<{ views?: Record<string, ViewShareAudience>; canShareEveryone?: boolean }>('/api/dashboards/views/shares?all=true')
      setOwnShares(call.ok && call.result?.views ? call.result.views : {})
      setCanShareOrganization(call.ok && call.result?.canShareEveryone === true)
    } catch (err) {
      logger.error('Failed to load the sharing state of dashboard views', { err })
    }
  }, [])

  React.useEffect(() => { void loadOwnShares() }, [loadOwnShares])
  React.useEffect(() => { loadOwnSharesRef.current = loadOwnShares }, [loadOwnShares])

  const handleSelectShared = React.useCallback((view: SharedDashboardView) => {
    if (layoutBusyRef.current) return
    if (editingRef.current) return
    setViewingShared(view)
    setSettingsId(null)
    setSharedDateRange(normalizeDateRange(view.preferences?.dateRange ?? undefined))
    setRefreshToken((value) => value + 1)
  }, [])

  // A shared default view greets users who have not picked a view of their own.
  React.useEffect(() => {
    if (loading || appliedSharedDefaultRef.current) return
    if (sharedViews.length === 0) return
    appliedSharedDefaultRef.current = true
    if (homeDefaultRef.current || editingRef.current) return
    const defaultView = sharedViews.find((view) => view.isDefault)
    if (defaultView) handleSelectShared(defaultView)
  }, [handleSelectShared, loading, sharedViews])

  const handleExitShared = React.useCallback(() => {
    if (layoutBusyRef.current) return
    setViewingShared(null)
    setSharedDateRange(null)
    setRefreshToken((value) => value + 1)
  }, [])

  const handleSaveSharedAsMine = React.useCallback(() => {
    const view = viewingShared
    if (!view || !canConfigure) return
    if (presetsRef.current.length >= MAX_DASHBOARD_PRESETS) {
      flash(t('dashboard.v2.presets.limitReached'), 'error')
      return
    }
    const id = generateId()
    const base = presetsWithLiveActive()
    const preset: DashboardPreset = {
      id,
      name: view.name,
      items: sortLayout(view.items),
      preferences: view.preferences ?? { dateRange: sharedDateRange ?? dateRangeRef.current },
    }
    void saveNewView(preset, base, t('dashboard.v2.share.savedCopy', { name: view.name }))
  }, [canConfigure, presetsWithLiveActive, saveNewView, sharedDateRange, t, viewingShared])

  const handleHideShared = React.useCallback(async (view: SharedDashboardView) => {
    const payload = { ownerUserId: view.ownerUserId, presetId: view.presetId }
    try {
      await runMutation({
        operation: async () => {
          const call = await apiCall('/api/dashboards/views/shared', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          if (!call.ok) throw new Error(`[internal] hide failed with status ${call.status}`)
          return call
        },
        context: { entityId: 'dashboards.viewShareVisibility', operation: 'update', retryLastMutation },
        mutationPayload: payload,
      })
      setSharedViews((prev) => prev.filter((candidate) => sharedViewKey(candidate) !== sharedViewKey(view)))
      setViewingShared((current) => current && sharedViewKey(current) === sharedViewKey(view) ? null : current)
      flash(t('dashboard.v2.share.hiddenFlash', { name: view.name }), 'info')
    } catch (err) {
      logger.error('Failed to hide shared dashboard view', { err })
      flash(t('dashboard.v2.share.failed'), 'error')
    }
  }, [retryLastMutation, runMutation, t])

  // Every widget may be added multiple times — layout items are keyed by item.id,
  // so two revenue KPIs with different settings are a supported configuration.
  const catalogContextValue = React.useMemo(() => ({
    entries: catalog.map((meta) => ({ id: meta.id, loaderKey: meta.loaderKey, title: resolveWidgetTitle(meta), icon: meta.icon ?? null, defaultSettings: meta.defaultSettings ?? null, features: meta.features ?? [] })),
    allowedWidgetIds: new Set(allowedWidgetIds.length > 0 ? allowedWidgetIds : catalog.map((meta) => meta.id)),
  }), [allowedWidgetIds, catalog, resolveWidgetTitle])
  const availableWidgets = React.useMemo(
    () => catalog.filter((meta) => meta.id !== DASHBOARD_GENERATED_WIDGET_ID && meta.id !== DASHBOARD_BRIEF_WIDGET_ID),
    [catalog],
  )

  const briefMeta = metaById.get(DASHBOARD_BRIEF_WIDGET_ID) ?? null
  const pageMeta = !editing && !viewingShared && homeMode === 'brief' ? briefMeta : null
  const effectiveHomeMode: DashboardHomeMode = pageMeta ? homeMode : 'grid'
  const shownDateRange = React.useMemo(
    () => (viewingShared ? sharedDateRange ?? normalizeDateRange(viewingShared.preferences?.dateRange ?? undefined) : dateRange),
    [dateRange, sharedDateRange, viewingShared],
  )
  const widgetContext = React.useMemo<DashboardWidgetRenderContext>(() => ({ userId: context?.userId ?? '', tenantId: context?.tenantId ?? null, organizationId: context?.organizationId ?? null, userName: context?.userName ?? null, userEmail: context?.userEmail ?? null, userLabel: context?.userLabel ?? null, dateRange: shownDateRange, editing: editing && canConfigure }), [canConfigure, context, editing, shownDateRange])
  const injectionContext = React.useMemo(() => ({ layout, widgetCatalog: catalog, allowedWidgetIds, canConfigure, editing, userContext: widgetContext, dateRange: shownDateRange }), [allowedWidgetIds, canConfigure, catalog, editing, layout, shownDateRange, widgetContext])

  const sharedKey = viewingShared ? sharedViewKey(viewingShared) : null
  const sharedViewDefaults = React.useMemo(() => normalizeViewFilters(viewingShared?.preferences?.filters), [viewingShared])
  const hasPersonalSet = sharedKey !== null && Object.prototype.hasOwnProperty.call(personalFilters, sharedKey)
  const effectiveViewFilters = pageMeta
    ? NO_VIEW_FILTERS
    : sharedKey !== null ? (hasPersonalSet ? personalFilters[sharedKey] : sharedViewDefaults) : viewFilters
  const shownItems = viewingShared ? viewingShared.items : layout
  const viewEntityTypes = React.useMemo(
    () => [...new Set(shownItems.flatMap((item) => entityTypesByItem[item.id] ?? []))],
    [entityTypesByItem, shownItems],
  )
  const analyticsCatalog = useAnalyticsCatalog(!pageMeta && viewEntityTypes.length > 0)
  const viewDimensions = React.useMemo(() => listViewDimensions(analyticsCatalog ?? [], viewEntityTypes), [analyticsCatalog, viewEntityTypes])
  const viewFilterLabels = React.useMemo(
    () => Object.fromEntries(viewDimensions.map((dimension) => [dimension.id, dimension.label])),
    [viewDimensions],
  )

  if (loading) return <SkeletonGrid />
  if (error && !loadedRef.current) return <ErrorMessage label={error} action={<Button type="button" variant="outline" onClick={() => { void load() }}>{t('dashboard.v2.refreshAll')}</Button>} />

  const canUndo = historyRef.current.past.length > 0
  const canRedo = historyRef.current.future.length > 0
  const draftDirty = editing && draftBaselineRef.current !== null && draftBaselineRef.current !== layout
  const activePresetName = presets.find((preset) => preset.id === activePresetId)?.name ?? null
  const gridItems = viewingShared ? viewingShared.items : layout
  const pageHeading = viewingShared?.name ?? (pageMeta ? t('dashboard.v2.mode.brief') : activePresetName) ?? t('dashboard.title')
  void historyVersion

  return (
    <DashboardCatalogProvider value={catalogContextValue}>
    <div className="flex flex-col gap-8" inert={layoutBusy} aria-busy={layoutBusy}>
      <DashboardHeader busy={layoutBusy} dateRange={shownDateRange} canConfigure={canConfigure && !viewingShared} editing={editing} editingName={activePresetName} presets={presets} activePresetId={activePresetId} maxPresets={MAX_DASHBOARD_PRESETS} sharedViews={sharedViews} ownShares={ownShares} canShareOrganization={canShareOrganization} activeSharedKey={viewingShared ? sharedViewKey(viewingShared) : null} onSelectPreset={handleSelectPreset} onSelectShared={handleSelectShared} onCreateView={handleCreateView} onDateRangeChange={handleDateRangeChange} onRefreshAll={() => setRefreshToken((value) => value + 1)} homeMode={effectiveHomeMode} briefAvailable={!!briefMeta} onSelectBrief={briefMeta && !editing ? handleSelectBrief : undefined} homeDefault={homeDefault} toolsVisible={toolsVisible} onToggleTools={canConfigure && !viewingShared && !pageMeta ? toggleTools : undefined} filterRow={pageMeta || editing || (viewDimensions.length === 0 && effectiveViewFilters.length === 0) ? null : <ViewFilterRow dimensions={viewDimensions} value={effectiveViewFilters} onChange={handleViewFiltersChange} onReset={hasPersonalSet ? handleResetSharedFilters : undefined} />} />
      {editing ? null : <h1 className="sr-only">{pageHeading}</h1>}
      {!error && degraded && (
        <Alert status="warning">
          <AlertDescription>{t('api.errors.serviceUnavailable')}</AlertDescription>
        </Alert>
      )}
      {error ? <ErrorMessage label={error} /> : null}
      {viewingShared ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-4 py-3">
          <p className="min-w-0 text-sm text-muted-foreground">
            {t('dashboard.v2.share.viewingBanner', { name: viewingShared.name, owner: viewingShared.ownerLabel ?? t('dashboard.v2.share.unknownOwner') })}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {canConfigure ? (
              <Button type="button" variant="outline" size="sm" onClick={handleSaveSharedAsMine}>
                {t('dashboard.v2.share.saveAsMine')}
              </Button>
            ) : null}
            <Button type="button" variant="ghost" size="sm" onClick={() => { void handleHideShared(viewingShared) }}>
              {t('dashboard.v2.share.hideFromList')}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={handleExitShared}>
              {t('dashboard.v2.share.backToMine')}
            </Button>
          </div>
        </div>
      ) : null}
      {editing && composed ? (
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-muted/40 px-4 py-3" data-slot="composed-banner">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-medium text-foreground">{composed.name}</p>
              {composed.source === 'model' ? <AiBuiltMark label={t('dashboard.v2.compose.sourceModel')} /> : null}
            </div>
            <p className="text-sm text-muted-foreground">{composed.summary || t('dashboard.v2.compose.reviewHint')}</p>
          </div>
          {draftBaselineRef.current && draftBaselineRef.current.length > 0 ? (
            <Button type="button" variant="outline" size="sm" onClick={handleSaveComposedAsView} disabled={layoutBusy || waitingForWidgets}>
              {t('dashboard.v2.compose.saveAsView', { name: composed.name })}
            </Button>
          ) : null}
        </div>
      ) : null}
      <InjectionSpot spotId="dashboard:before" context={injectionContext} />
      {pageMeta ? (() => {
        const state = modules[pageMeta.loaderKey] ?? { loading: true, module: null, error: null }
        const effectiveMeta = { ...pageMeta, ...(state.module?.metadata ?? {}), loaderKey: pageMeta.loaderKey }
        const pageItem: DashboardLayoutItem = { id: `dashboard-${effectiveHomeMode}`, widgetId: pageMeta.id, order: 0, priority: 0, size: 'full', settings: pageMeta.defaultSettings ?? null }
        return (
          <WidgetDataBatchProvider>
            <WidgetCardV2 layout={pageItem} meta={effectiveMeta} title={resolveWidgetTitle(effectiveMeta)} widgetModule={state.module} loading={state.loading} loadError={state.error} context={widgetContext} editing={false} settingsOpen={false} refreshToken={refreshToken} dragHandle={INERT_DRAG_HANDLE} dragging={false} onRetry={() => loadModule(pageMeta, true)} onRemove={() => {}} onDuplicate={() => {}} onSizeChange={() => {}} onHeightChange={() => {}} onAccentChange={() => {}} onSettingsChange={() => {}} onToggleSettings={() => {}} />
          </WidgetDataBatchProvider>
        )
      })() : gridItems.length === 0 ? (
        canConfigure && !viewingShared ? (
          <EmptyViewCreator
            onCompose={(goal) => { setComposeGoal(goal); setComposeOpen(true) }}
            onAddManually={handleAddFromHeader}
          />
        ) : (
          <EmptyState title={viewingShared ? t('dashboard.v2.emptyView') : t('dashboard.v2.emptyTitle')} />
        )
      ) : (
        <WidgetDataBatchProvider>
          <GridLayout items={gridItems} editing={editing && canConfigure && !viewingShared} onReorder={handleReorder} onResize={handleResize} renderItem={(item, dragHandle, dragging) => {
            const meta = metaById.get(item.widgetId)
            if (!meta) return null
            const state = modules[meta.loaderKey] ?? { loading: true, module: null, error: null }
            const effectiveMeta = { ...meta, ...(state.module?.metadata ?? {}), loaderKey: meta.loaderKey }
            const hasWizard = !!state.module?.SetupWizard
            return (
              <WidgetCardV2 layout={item} meta={effectiveMeta} title={resolveWidgetTitle(effectiveMeta)} widgetModule={state.module} loading={state.loading} loadError={state.error} context={widgetContext} editing={editing && canConfigure} settingsOpen={settingsId === item.id} refreshToken={refreshToken} dragHandle={dragHandle} dragging={dragging} onRetry={() => loadModule(meta, true)} onRemove={() => { const removedTitle = resolveWidgetTitle(effectiveMeta); updateLayout((prev) => prev.filter((entry) => entry.id !== item.id)); flash(t('dashboard.v2.edit.removedWidget', { title: removedTitle }), 'info') }} onDuplicate={() => { const newId = generateId(); updateLayout((prev) => { const index = prev.findIndex((entry) => entry.id === item.id); if (index === -1) return prev; const copy = { ...prev[index], id: newId }; const next = [...prev]; next.splice(index + 1, 0, copy); return next.map((entry, position) => ({ ...entry, order: position, priority: position })) }); setPendingScrollId(newId) }} onSizeChange={(size) => updateLayout((prev) => prev.map((entry) => entry.id === item.id ? { ...entry, size } : entry))} onHeightChange={(height) => updateLayout((prev) => prev.map((entry) => entry.id === item.id ? { ...entry, height } : entry))} onAccentChange={(accent) => updateLayout((prev) => prev.map((entry) => entry.id === item.id ? { ...entry, accent } : entry))} onSettingsChange={(settings) => updateLayout((prev) => prev.map((entry) => entry.id === item.id ? { ...entry, settings } : entry), `settings:${item.id}`)} onToggleSettings={() => setSettingsId((current) => current === item.id ? null : item.id)} onQueryChange={(query) => updateLayout((prev) => prev.map((entry) => entry.id === item.id ? { ...entry, query } : entry), `query:${item.id}`)} viewFilters={effectiveViewFilters} viewFilterLabels={viewFilterLabels} onEntityTypes={(entityTypes) => handleBlockEntityTypes(item.id, entityTypes)} onEditWizard={hasWizard ? () => {
                try {
                  const raw = item.settings ?? meta.defaultSettings ?? null
                  const initialSettings = state.module?.hydrateSettings ? state.module.hydrateSettings(raw) : raw
                  setWizard({ widgetId: item.widgetId, itemId: item.id, initialSettings })
                } catch (err) {
                  logger.warn('Failed to open dashboard widget settings', { err })
                  reportTelemetryError(err, { module: 'dashboards', code: 'dashboards.widget_settings_failed' })
                  setError(t('dashboard.v2.widgetLoadFailed'))
                }
              } : undefined} onEdit={canConfigure && !viewingShared ? () => { handleStartEditing(); setSettingsId(item.id) } : undefined} editorNote={composed?.items.find((entry) => entry.layout.id === item.id)?.rationale ?? null} />
            )
          }} />
        </WidgetDataBatchProvider>
      )}
      <InjectionSpot spotId="dashboard:after" context={injectionContext} />
      {viewingShared || (!editing && !toolsVisible && !pageMeta) ? null : (
        <DashboardToolbar
          mode={editing ? 'edit' : pageMeta ? 'brief' : 'view'}
          isDefault={(homeDefault ?? DASHBOARD_HOME_BRIEF) === (pageMeta ? DASHBOARD_HOME_BRIEF : activePresetId)}
          onSetDefault={canConfigure && (pageMeta || activePresetId) ? () => handleSetHomeDefault(pageMeta ? DASHBOARD_HOME_BRIEF : activePresetId as string) : undefined}
          onUnsetDefault={canConfigure && !pageMeta && activePresetId ? () => handleSetHomeDefault(DASHBOARD_HOME_BRIEF) : undefined}
          onAddWidget={canConfigure && !pageMeta && gridItems.length > 0 ? handleAddFromHeader : undefined}
          onComposeView={canConfigure && !pageMeta && gridItems.length > 0 ? () => { setComposeGoal(null); setComposeOpen(true) } : undefined}
          onStartEditing={canConfigure && !pageMeta ? handleStartEditing : undefined}
          onShare={canConfigure && activePresetId && !pageMeta ? () => setShareOpen(true) : undefined}
          onResetLayout={canConfigure && !pageMeta ? () => { void confirmResetLayout() } : undefined}
          onDeleteView={canConfigure && activePresetId && !pageMeta ? () => { void handleDeletePreset(activePresetId) } : undefined}
          dirty={draftDirty && !waitingForWidgets}
          canUndo={canUndo && !layoutBusy}
          canRedo={canRedo && !layoutBusy}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onCancelEditing={() => { void handleCancelEditing() }}
          onSaveDraft={() => { void handleSaveDraft() }}
          saving={layoutBusy}
        />
      )}
      {ConfirmDialogElement}
      {activePresetId && activePresetName ? (
        <ShareViewDialog open={shareOpen} presetId={activePresetId} presetName={activePresetName} onOpenChange={setShareOpen} onShared={() => { void loadSharedViews(); void loadOwnShares() }} />
      ) : null}
      <ComposeViewDialog open={composeOpen} initialGoal={composeGoal} onOpenChange={(next) => { setComposeOpen(next); if (!next) setComposeGoal(null) }} catalog={catalog} titleFor={resolveWidgetTitle} illustrationFor={resolveWidgetIllustration} onApply={handleApplyComposition} />
      <AddWidgetDrawer open={addOpen} widgets={availableWidgets} titleFor={resolveWidgetTitle} descriptionFor={resolveWidgetDescription} onOpenChange={setAddOpen} onAdd={handleAddWidget} illustrationFor={resolveWidgetIllustration} onCreateCustom={handleCreateCustom} countFor={(meta) => layout.filter((item) => item.widgetId === meta.id).length} />
      {wizard ? (() => {
        const wizardModule = moduleForWidget(wizard.widgetId)
        const Wizard = wizardModule?.SetupWizard
        if (!Wizard) return null
        return (
          <React.Suspense fallback={null}>
            <Wizard open initialSettings={wizard.initialSettings} context={widgetContext} onComplete={handleWizardComplete} onCancel={() => setWizard(null)} />
          </React.Suspense>
        )
      })() : null}
    </div>
    </DashboardCatalogProvider>
  )
}

function SkeletonGrid() {
  const placeholders: DashboardWidgetSize[] = ['sm', 'sm', 'sm', 'md', 'md']
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-6 xl:grid-cols-12">
      {placeholders.map((size, index) => (
        <div key={`${size}-${index}`} className={`min-h-40 rounded-2xl border border-border bg-card p-5 shadow-xs ${sizeToSpanClass(size)}`}>
          <div className="space-y-3" aria-hidden="true"><div className="h-5 w-24 animate-pulse rounded-md bg-muted" /><div className="h-16 animate-pulse rounded-md bg-muted" /><div className="h-4 w-2/3 animate-pulse rounded-md bg-muted" /></div>
        </div>
      ))}
    </div>
  )
}
