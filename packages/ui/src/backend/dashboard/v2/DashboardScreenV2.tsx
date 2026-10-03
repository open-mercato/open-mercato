"use client"

import * as React from 'react'
import { Plus } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { InjectionSpot } from '../../injection/InjectionSpot'
import { getDashboardWidgets, loadDashboardWidgetModule } from '../widgetRegistry'
import { WidgetDataBatchProvider } from '../widgetData'
import type { DashboardGlobalDateRange, DashboardLayoutItem, DashboardWidgetModule, DashboardWidgetRenderContext, DashboardWidgetSize } from '@open-mercato/shared/modules/dashboard/widgets'
import { DashboardHeader } from './DashboardHeader'
import { GridLayout, sizeToSpanClass } from './GridLayout'
import { defaultGlobalRange, GLOBAL_RANGE_PRESETS, resolveGlobalDateRange, type DashboardDateRangeCompare, type DashboardDateRangePreset } from './dateRange'
import { emptyLayoutHistory, pushLayoutHistory, redoLayoutHistory, undoLayoutHistory, type LayoutHistory } from './layoutHistory'
import { AddWidgetDrawer } from './AddWidgetDrawer'
import { ShareViewDialog } from './ShareViewDialog'
import { sharedViewKey } from './PresetSwitcher'
import { WidgetCardV2, type DashboardWidgetCatalogItem } from './WidgetCardV2'

const logger = createLogger('ui').child({ component: 'DashboardScreenV2' })

type LayoutPreferences = { dateRange?: Partial<DashboardGlobalDateRange> | null }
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
type LayoutEnvelope = { items?: DashboardLayoutItem[]; preferences?: LayoutPreferences | null; presets?: DashboardPreset[]; activePresetId?: string | null }
type LayoutResponse = { layout?: LayoutEnvelope | DashboardLayoutItem[]; preferences?: LayoutPreferences | null; widgets?: DashboardWidgetCatalogItem[]; allowedWidgetIds?: string[]; canConfigure?: boolean; context?: DashboardWidgetRenderContext | null }

export const MAX_DASHBOARD_PRESETS = 12
type ModuleState = { loading: boolean; module: DashboardWidgetModule<any> | null; error: string | null }

const DEFAULT_SIZE: DashboardWidgetSize = 'md'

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
  const envelope = Array.isArray(data.layout) ? { items: data.layout, preferences: data.preferences, presets: undefined, activePresetId: undefined } : data.layout
  const rawPresets = (envelope && !Array.isArray(envelope) ? envelope.presets : undefined) ?? []
  const presets: DashboardPreset[] = rawPresets.map((preset) => ({ id: preset.id, name: preset.name, items: sortLayout(preset.items ?? []), preferences: preset.preferences ?? null }))
  const rawActive = (envelope && !Array.isArray(envelope) ? envelope.activePresetId : undefined) ?? null
  const activePresetId = presets.some((preset) => preset.id === rawActive) ? rawActive : null
  return {
    items: sortLayout(envelope?.items ?? []),
    dateRange: normalizeDateRange(envelope?.preferences?.dateRange ?? data.preferences?.dateRange),
    presets,
    activePresetId,
  }
}

function serializeItems(items: DashboardLayoutItem[]) {
  return items.map((item, index) => ({ id: item.id, widgetId: item.widgetId, order: index, priority: index, size: item.size ?? DEFAULT_SIZE, ...(item.height ? { height: item.height } : {}), ...(item.accent ? { accent: item.accent } : {}), settings: item.settings ?? null }))
}

function serializeDateRange(dateRange: DashboardGlobalDateRange) {
  return dateRange.preset === 'custom'
    ? { preset: dateRange.preset, from: dateRange.from, to: dateRange.to, compare: dateRange.compare }
    : { preset: dateRange.preset, compare: dateRange.compare }
}

function buildPayload(items: DashboardLayoutItem[], dateRange: DashboardGlobalDateRange, presets: DashboardPreset[] = [], activePresetId: string | null = null) {
  const preferences = { dateRange: serializeDateRange(dateRange) }
  const payload: Record<string, unknown> = { items: serializeItems(items), preferences }
  if (presets.length > 0) {
    // Mirror the live layout into the active preset so switching back is lossless.
    payload.presets = presets.map((preset) => preset.id === activePresetId
      ? { id: preset.id, name: preset.name, items: serializeItems(items), preferences }
      : { id: preset.id, name: preset.name, items: serializeItems(preset.items), ...(preset.preferences?.dateRange ? { preferences: { dateRange: preset.preferences.dateRange } } : {}) })
    if (activePresetId) payload.activePresetId = activePresetId
  }
  return payload
}

function registeredWidgetCount(): number {
  try { return getDashboardWidgets().length } catch { return 0 }
}

export function DashboardScreenV2() {
  const t = useT()
  const organizationScopeVersion = useOrganizationScopeVersion()
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'dashboard.v2.layout', blockedMessage: t('dashboard.v2.saveFailed') })
  const [loading, setLoading] = React.useState(true)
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
  const [wizard, setWizard] = React.useState<{ widgetId: string; itemId: string | null; initialSettings: unknown } | null>(null)
  const [pendingScrollId, setPendingScrollId] = React.useState<string | null>(null)
  const [modules, setModules] = React.useState<Record<string, ModuleState>>({})
  const [refreshToken, setRefreshToken] = React.useState(0)
  const [presets, setPresets] = React.useState<DashboardPreset[]>([])
  const [activePresetId, setActivePresetId] = React.useState<string | null>(null)
  const [sharedViews, setSharedViews] = React.useState<SharedDashboardView[]>([])
  const [viewingShared, setViewingShared] = React.useState<SharedDashboardView | null>(null)
  const [shareOpen, setShareOpen] = React.useState(false)
  const appliedSharedDefaultRef = React.useRef(false)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  // Draft editing session: while `editing` is true nothing is persisted — operations
  // stack onto the history and only Save flushes them; Cancel restores the baseline.
  const historyRef = React.useRef<LayoutHistory>(emptyLayoutHistory())
  const historyTagRef = React.useRef<string | null>(null)
  const draftBaselineRef = React.useRef<DashboardLayoutItem[] | null>(null)
  const [historyVersion, setHistoryVersion] = React.useState(0)
  const saveQueueRef = React.useRef(Promise.resolve())
  const layoutRef = React.useRef(layout)
  const dateRangeRef = React.useRef(dateRange)
  const presetsRef = React.useRef(presets)
  const activePresetIdRef = React.useRef(activePresetId)
  // load() re-runs on i18n identity and org-scope version changes; once the user picked
  // a range, a background reload must never clobber it with the server-stored one.
  const dateRangeTouchedRef = React.useRef(false)
  const editingRef = React.useRef(false)
  React.useEffect(() => { editingRef.current = editing }, [editing])

  React.useEffect(() => { layoutRef.current = layout }, [layout])
  React.useEffect(() => { dateRangeRef.current = dateRange }, [dateRange])
  React.useEffect(() => { presetsRef.current = presets }, [presets])
  React.useEffect(() => { activePresetIdRef.current = activePresetId }, [activePresetId])

  const queueLayoutSave = React.useCallback((items: DashboardLayoutItem[], range = dateRangeRef.current, presetList = presetsRef.current, activeId = activePresetIdRef.current) => {
    const payload = buildPayload(items, range, presetList, activeId)
    saveQueueRef.current = saveQueueRef.current.then(async () => {
      try {
        await runMutation({
          operation: async () => {
            const call = await apiCall('/api/dashboards/layout', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
            if (!call.ok) throw new Error(`Failed with status ${call.status}`)
            return call
          },
          context: { entityId: 'dashboards.layout', operation: 'update', retryLastMutation },
          mutationPayload: payload,
        })
        setError(null)
      } catch (err) {
        logger.error('Failed to save dashboard layout', { err })
        setError(t('dashboard.v2.saveFailed'))
      }
    })
  }, [retryLastMutation, runMutation, t])

  const load = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const call = await apiCall<LayoutResponse>('/api/dashboards/layout')
      if (!call.ok || !call.result) throw new Error(`Failed with status ${call.status}`)
      const normalized = normalizeLayout(call.result)
      // A background reload (i18n identity change, org-scope tick) must not clobber the
      // layout mid-customization — replacing the items recreates the sortable context and
      // cancels an in-flight drag. Outside editing, only swap state when content changed
      // so item identity stays stable.
      if (!editingRef.current && JSON.stringify(normalized.items) !== JSON.stringify(layoutRef.current)) {
        setLayout(normalized.items)
      }
      if (!dateRangeTouchedRef.current) setDateRange(normalized.dateRange)
      if (!editingRef.current) {
        setPresets(normalized.presets)
        presetsRef.current = normalized.presets
        setActivePresetId(normalized.activePresetId)
        activePresetIdRef.current = normalized.activePresetId
      }
      setCatalog(call.result.widgets ?? [])
      setAllowedWidgetIds(call.result.allowedWidgetIds ?? [])
      setCanConfigure(!!call.result.canConfigure)
      setContext(call.result.context ?? null)
      if (!call.result.canConfigure) {
        setEditing(false)
        setSettingsId(null)
      }
    } catch (err) {
      logger.error('Failed to load dashboard layout', { err })
      if (registeredWidgetCount() === 0) {
        setLayout([])
        setCatalog([])
        setCanConfigure(false)
        setContext(null)
        return
      }
      setError(t('dashboard.v2.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [t])

  React.useEffect(() => { void load() }, [load, organizationScopeVersion])
  const metaById = React.useMemo(() => new Map(catalog.map((meta) => [meta.id, meta])), [catalog])

  const loadModule = React.useCallback((meta: DashboardWidgetCatalogItem, force = false) => {
    const current = modules[meta.loaderKey]
    if (!force && (current?.loading || current?.module)) return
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
    for (const meta of catalog) if (ids.has(meta.id) || editing || addOpen) loadModule(meta)
  }, [addOpen, catalog, editing, layout, loadModule, viewingShared])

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

  const handleAddWidget = React.useCallback((meta: DashboardWidgetCatalogItem) => {
    const mod = modules[meta.loaderKey]?.module
    if (mod?.SetupWizard) {
      setAddOpen(false)
      const initial = mod.hydrateSettings ? mod.hydrateSettings(meta.defaultSettings ?? null) : (meta.defaultSettings ?? null)
      setWizard({ widgetId: meta.id, itemId: null, initialSettings: initial })
      return
    }
    const newId = generateId()
    updateLayout((prev) => [...prev, { id: newId, widgetId: meta.id, order: prev.length, priority: prev.length, size: meta.defaultSize ?? DEFAULT_SIZE, settings: meta.defaultSettings ?? null }])
    // The drawer stays open so several widgets can be added in one pass.
    setPendingScrollId(newId)
  }, [modules, updateLayout])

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
    dateRangeTouchedRef.current = true
    setDateRange(next)
    dateRangeRef.current = next
    setRefreshToken((value) => value + 1)
    // Persisting mid-draft would flush unsaved layout items; Save picks the range up.
    if (!editingRef.current) queueLayoutSave(layoutRef.current, next)
  }, [queueLayoutSave])

  const handleResetLayout = React.useCallback(() => {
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

  const handleReorder = React.useCallback((activeId: string, overId: string) => {
    updateLayout((prev) => reorderLayoutItems(prev, activeId, overId))
  }, [updateLayout])

  const resetEditingSession = React.useCallback(() => {
    draftBaselineRef.current = null
    historyRef.current = emptyLayoutHistory()
    historyTagRef.current = null
    setHistoryVersion((value) => value + 1)
  }, [])

  const handleStartEditing = React.useCallback(() => {
    if (!canConfigure || viewingShared) return
    draftBaselineRef.current = layoutRef.current
    historyRef.current = emptyLayoutHistory()
    historyTagRef.current = null
    setHistoryVersion((value) => value + 1)
    setEditing(true)
  }, [canConfigure, viewingShared])

  const isDraftDirty = React.useCallback(() => {
    const baseline = draftBaselineRef.current
    return baseline !== null && baseline !== layoutRef.current
  }, [])

  const handleSaveDraft = React.useCallback(() => {
    const dirty = isDraftDirty()
    if (dirty) queueLayoutSave(layoutRef.current)
    setEditing(false)
    setSettingsId(null)
    resetEditingSession()
    if (dirty) flash(t('dashboard.v2.edit.saved'), 'success')
  }, [isDraftDirty, queueLayoutSave, resetEditingSession, t])

  const handleCancelEditing = React.useCallback(async () => {
    const baseline = draftBaselineRef.current
    if (isDraftDirty() && baseline) {
      const confirmed = await confirm({
        title: t('dashboard.v2.edit.discardTitle'),
        text: t('dashboard.v2.edit.discardText'),
        confirmText: t('dashboard.v2.edit.discardConfirm'),
        cancelText: t('dashboard.v2.edit.discardCancel'),
        variant: 'destructive',
      })
      if (!confirmed) return
      layoutRef.current = baseline
      setLayout(baseline)
    }
    setEditing(false)
    setSettingsId(null)
    resetEditingSession()
  }, [confirm, isDraftDirty, resetEditingSession, t])

  const handleUndo = React.useCallback(() => {
    const result = undoLayoutHistory(historyRef.current, layoutRef.current)
    if (!result) return
    historyRef.current = result.history
    historyTagRef.current = null
    layoutRef.current = result.items
    setLayout(result.items)
    setHistoryVersion((value) => value + 1)
  }, [])

  const handleRedo = React.useCallback(() => {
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
      ? { ...preset, items: layoutRef.current, preferences: { dateRange: dateRangeRef.current } }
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
    setSettingsId(null)
    setRefreshToken((value) => value + 1)
  }, [])

  const handleSelectPreset = React.useCallback((id: string) => {
    if (editingRef.current) return
    setViewingShared(null)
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

  const handleSavePreset = React.useCallback((rawName: string) => {
    if (!canConfigure || editingRef.current) return
    const name = rawName.trim().slice(0, 80)
    if (!name || presetsRef.current.length >= MAX_DASHBOARD_PRESETS) return
    const id = generateId()
    const base = presetsWithLiveActive()
    const preset: DashboardPreset = { id, name, items: layoutRef.current, preferences: { dateRange: dateRangeRef.current } }
    const nextPresets = [...base, preset]
    presetsRef.current = nextPresets
    setPresets(nextPresets)
    activePresetIdRef.current = id
    setActivePresetId(id)
    queueLayoutSave(layoutRef.current, dateRangeRef.current, nextPresets, id)
  }, [canConfigure, presetsWithLiveActive, queueLayoutSave])

  const handleDeletePreset = React.useCallback((id: string) => {
    if (!canConfigure || editingRef.current) return
    const nextPresets = presetsWithLiveActive().filter((preset) => preset.id !== id)
    presetsRef.current = nextPresets
    setPresets(nextPresets)
    let nextActive = activePresetIdRef.current
    if (activePresetIdRef.current === id) {
      const fallback = nextPresets[0] ?? null
      nextActive = fallback?.id ?? null
      activePresetIdRef.current = nextActive
      setActivePresetId(nextActive)
      if (fallback) applyPresetContent(fallback)
    }
    queueLayoutSave(layoutRef.current, dateRangeRef.current, nextPresets, nextActive)
  }, [applyPresetContent, canConfigure, presetsWithLiveActive, queueLayoutSave])

  const loadSharedViews = React.useCallback(async () => {
    try {
      const call = await apiCall<{ views?: SharedDashboardView[] }>('/api/dashboards/views/shared')
      if (!call.ok || !call.result) return
      setSharedViews((call.result.views ?? []).filter((view) => !view.hidden).map((view) => ({ ...view, items: sortLayout(view.items ?? []) })))
    } catch (err) {
      logger.error('Failed to load shared dashboard views', { err })
    }
  }, [])

  React.useEffect(() => { void loadSharedViews() }, [loadSharedViews, organizationScopeVersion])

  const handleSelectShared = React.useCallback((view: SharedDashboardView) => {
    if (editingRef.current) return
    setViewingShared(view)
    setSettingsId(null)
    const nextRange = normalizeDateRange(view.preferences?.dateRange ?? undefined)
    dateRangeTouchedRef.current = true
    dateRangeRef.current = nextRange
    setDateRange(nextRange)
    setRefreshToken((value) => value + 1)
  }, [])

  // A shared default view greets users who have not picked a view of their own.
  React.useEffect(() => {
    if (loading || appliedSharedDefaultRef.current) return
    if (sharedViews.length === 0) return
    appliedSharedDefaultRef.current = true
    if (activePresetIdRef.current || editingRef.current) return
    const defaultView = sharedViews.find((view) => view.isDefault)
    if (defaultView) handleSelectShared(defaultView)
  }, [handleSelectShared, loading, sharedViews])

  const handleExitShared = React.useCallback(() => {
    setViewingShared(null)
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
      preferences: view.preferences ?? { dateRange: dateRangeRef.current },
    }
    const nextPresets = [...base, preset]
    presetsRef.current = nextPresets
    setPresets(nextPresets)
    activePresetIdRef.current = id
    setActivePresetId(id)
    setViewingShared(null)
    applyPresetContent(preset)
    queueLayoutSave(layoutRef.current, dateRangeRef.current, nextPresets, id)
    flash(t('dashboard.v2.share.savedCopy', { name: view.name }), 'success')
  }, [applyPresetContent, canConfigure, presetsWithLiveActive, queueLayoutSave, t, viewingShared])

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
  const availableWidgets = catalog

  const widgetContext = React.useMemo<DashboardWidgetRenderContext>(() => ({ userId: context?.userId ?? '', tenantId: context?.tenantId ?? null, organizationId: context?.organizationId ?? null, userName: context?.userName ?? null, userEmail: context?.userEmail ?? null, userLabel: context?.userLabel ?? null, dateRange, editing: editing && canConfigure }), [canConfigure, context, dateRange, editing])
  const injectionContext = React.useMemo(() => ({ layout, widgetCatalog: catalog, allowedWidgetIds, canConfigure, editing, userContext: widgetContext, dateRange }), [allowedWidgetIds, canConfigure, catalog, dateRange, editing, layout, widgetContext])

  if (loading) return <SkeletonGrid />
  if (error && layout.length === 0) return <ErrorMessage label={error} action={<Button type="button" variant="outline" onClick={load}>{t('dashboard.v2.refreshAll')}</Button>} />

  const canUndo = historyRef.current.past.length > 0
  const canRedo = historyRef.current.future.length > 0
  const draftDirty = editing && draftBaselineRef.current !== null && draftBaselineRef.current !== layout
  const activePresetName = presets.find((preset) => preset.id === activePresetId)?.name ?? null
  const gridItems = viewingShared ? viewingShared.items : layout
  void historyVersion

  return (
    <div className="space-y-6">
      <DashboardHeader dateRange={dateRange} canConfigure={canConfigure && !viewingShared} editing={editing} dirty={draftDirty} canUndo={canUndo} canRedo={canRedo} editingName={activePresetName} presets={presets} activePresetId={activePresetId} maxPresets={MAX_DASHBOARD_PRESETS} sharedViews={sharedViews} activeSharedKey={viewingShared ? sharedViewKey(viewingShared) : null} canShare={canConfigure && !viewingShared} onSelectPreset={handleSelectPreset} onSelectShared={handleSelectShared} onOpenShare={() => setShareOpen(true)} onSavePreset={handleSavePreset} onDeletePreset={handleDeletePreset} onDateRangeChange={handleDateRangeChange} onRefreshAll={() => setRefreshToken((value) => value + 1)} onResetLayout={handleResetLayout} onStartEditing={handleStartEditing} onCancelEditing={() => { void handleCancelEditing() }} onSaveDraft={handleSaveDraft} onUndo={handleUndo} onRedo={handleRedo} />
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
      <InjectionSpot spotId="dashboard:before" context={injectionContext} />
      {editing && canConfigure ? <Button type="button" variant="outline" onClick={() => setAddOpen(true)}><Plus className="size-4" />{t('dashboard.v2.addWidget')}</Button> : null}
      {gridItems.length === 0 ? (
        <EmptyState title={t('dashboard.v2.emptyTitle')} actions={canConfigure && !viewingShared ? <Button type="button" onClick={() => setAddOpen(true)}>{t('dashboard.v2.emptyCta')}</Button> : undefined} />
      ) : (
        <WidgetDataBatchProvider>
          <GridLayout items={gridItems} editing={editing && canConfigure && !viewingShared} onReorder={handleReorder} onResize={handleResize} renderItem={(item, dragHandle, dragging) => {
            const meta = metaById.get(item.widgetId)
            if (!meta) return null
            const state = modules[meta.loaderKey] ?? { loading: true, module: null, error: null }
            const effectiveMeta = { ...meta, ...(state.module?.metadata ?? {}), loaderKey: meta.loaderKey }
            const hasWizard = !!state.module?.SetupWizard
            const wizardInitial = state.module?.hydrateSettings ? state.module.hydrateSettings(item.settings ?? meta.defaultSettings ?? null) : (item.settings ?? meta.defaultSettings ?? null)
            return (
              <WidgetCardV2 layout={item} meta={effectiveMeta} title={resolveWidgetTitle(effectiveMeta)} description={resolveWidgetDescription(effectiveMeta)} widgetModule={state.module} loading={state.loading} loadError={state.error} context={widgetContext} editing={editing && canConfigure} settingsOpen={settingsId === item.id} refreshToken={refreshToken} dragHandle={dragHandle} dragging={dragging} onRetry={() => loadModule(meta, true)} onRemove={() => { const removedTitle = resolveWidgetTitle(effectiveMeta); updateLayout((prev) => prev.filter((entry) => entry.id !== item.id)); flash(t('dashboard.v2.edit.removedWidget', { title: removedTitle }), 'info') }} onDuplicate={() => { const newId = generateId(); updateLayout((prev) => { const index = prev.findIndex((entry) => entry.id === item.id); if (index === -1) return prev; const copy = { ...prev[index], id: newId }; const next = [...prev]; next.splice(index + 1, 0, copy); return next.map((entry, position) => ({ ...entry, order: position, priority: position })) }); setPendingScrollId(newId) }} onSizeChange={(size) => updateLayout((prev) => prev.map((entry) => entry.id === item.id ? { ...entry, size } : entry))} onHeightChange={(height) => updateLayout((prev) => prev.map((entry) => entry.id === item.id ? { ...entry, height } : entry))} onAccentChange={(accent) => updateLayout((prev) => prev.map((entry) => entry.id === item.id ? { ...entry, accent } : entry))} onSettingsChange={(settings) => updateLayout((prev) => prev.map((entry) => entry.id === item.id ? { ...entry, settings } : entry), `settings:${item.id}`)} onToggleSettings={() => setSettingsId((current) => current === item.id ? null : item.id)} onEditWizard={hasWizard ? () => setWizard({ widgetId: item.widgetId, itemId: item.id, initialSettings: wizardInitial }) : undefined} />
            )
          }} />
        </WidgetDataBatchProvider>
      )}
      <InjectionSpot spotId="dashboard:after" context={injectionContext} />
      {ConfirmDialogElement}
      {activePresetId && activePresetName ? (
        <ShareViewDialog open={shareOpen} presetId={activePresetId} presetName={activePresetName} onOpenChange={setShareOpen} onShared={() => { void loadSharedViews() }} />
      ) : null}
      <AddWidgetDrawer open={addOpen} widgets={availableWidgets} titleFor={resolveWidgetTitle} descriptionFor={resolveWidgetDescription} onOpenChange={setAddOpen} onAdd={handleAddWidget} />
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
  )
}

function SkeletonGrid() {
  const placeholders: DashboardWidgetSize[] = ['sm', 'sm', 'sm', 'md', 'md']
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-6 xl:grid-cols-12">
      {placeholders.map((size, index) => (
        <div key={`${size}-${index}`} className={`min-h-40 rounded-xl border border-border bg-card p-4 shadow-sm ${sizeToSpanClass(size)}`}>
          <div className="space-y-3" aria-hidden="true"><div className="h-5 w-24 animate-pulse rounded-md bg-muted" /><div className="h-16 animate-pulse rounded-md bg-muted" /><div className="h-4 w-2/3 animate-pulse rounded-md bg-muted" /></div>
        </div>
      ))}
    </div>
  )
}
