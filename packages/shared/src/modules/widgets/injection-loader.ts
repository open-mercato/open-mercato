import type { ModuleInjectionWidgetEntry } from '../registry'
import { matchWildcardPattern } from '@open-mercato/shared/lib/patterns/wildcard'
import type {
  InjectionAnyWidgetModule,
  InjectionDataWidgetModule,
  InjectionWidgetMetadata,
  InjectionWidgetModule,
  InjectionSpotId,
  ModuleInjectionSlot,
  ModuleInjectionTable,
  InjectionWidgetPlacement,
} from './injection'
import { createLogger } from '../../lib/logger'
import { extensionSpotChildId } from './extension-points'
import {
  applyInjectionWidgetOverridesToEntries,
  applyInjectionWidgetOverridesToTables,
} from '../overrides'

const logger = createLogger('widgets').child({ component: 'injection-loader' })

type LoadedWidgetModule = InjectionWidgetModule<any, any> & { metadata: InjectionWidgetMetadata }
type LoadedDataWidgetModule = InjectionDataWidgetModule & { metadata: InjectionWidgetMetadata }

export type LoadedInjectionWidget = LoadedWidgetModule & {
  moduleId: string
  key: string
  placement?: {
    groupId?: string
    groupLabel?: string
    groupDescription?: string
    column?: 1 | 2
    kind?: 'tab' | 'group' | 'stack'
    [k: string]: unknown
  }
}

export type LoadedInjectionDataWidget = LoadedDataWidgetModule & {
  moduleId: string
  key: string
  placement?: {
    groupId?: string
    groupLabel?: string
    groupDescription?: string
    column?: 1 | 2
    kind?: 'tab' | 'group' | 'stack'
    [k: string]: unknown
  }
}

type WidgetEntry = ModuleInjectionWidgetEntry & { moduleId: string }

// Registration pattern for publishable packages
let _coreInjectionWidgetEntries: ModuleInjectionWidgetEntry[] | null = null
let _coreInjectionTables: Array<{ moduleId: string; table: ModuleInjectionTable }> | null = null
let _enabledModuleIds: ReadonlySet<string> | null = null
let _injectionRegistryVersion = 0
let _injectionRegistryError: string | null = null
const GLOBAL_INJECTION_WIDGETS_KEY = '__openMercatoCoreInjectionWidgetEntries__'
const GLOBAL_INJECTION_TABLES_KEY = '__openMercatoCoreInjectionTables__'
const GLOBAL_ENABLED_MODULE_IDS_KEY = '__openMercatoEnabledModuleIds__'
const GLOBAL_INJECTION_REGISTRY_VERSION_KEY = '__openMercatoCoreInjectionRegistryVersion__'
const GLOBAL_INJECTION_REGISTRY_ERROR_KEY = '__openMercatoCoreInjectionRegistryError__'
const INJECTION_REGISTRY_CHANGED_EVENT = '__openMercatoInjectionRegistryChanged__'

function readGlobalInjectionWidgets(): ModuleInjectionWidgetEntry[] | null {
  try {
    const value = (globalThis as Record<string, unknown>)[GLOBAL_INJECTION_WIDGETS_KEY]
    return Array.isArray(value) ? (value as ModuleInjectionWidgetEntry[]) : null
  } catch {
    return null
  }
}

function writeGlobalInjectionWidgets(entries: ModuleInjectionWidgetEntry[]) {
  try {
    ;(globalThis as Record<string, unknown>)[GLOBAL_INJECTION_WIDGETS_KEY] = entries
  } catch {
    // ignore global assignment failures
  }
}

function readGlobalEnabledModuleIds(): ReadonlySet<string> | null {
  try {
    const value = (globalThis as Record<string, unknown>)[GLOBAL_ENABLED_MODULE_IDS_KEY]
    if (value instanceof Set) return value as ReadonlySet<string>
    return null
  } catch {
    return null
  }
}

function writeGlobalEnabledModuleIds(ids: ReadonlySet<string>) {
  try {
    ;(globalThis as Record<string, unknown>)[GLOBAL_ENABLED_MODULE_IDS_KEY] = ids
  } catch {
    // ignore global assignment failures
  }
}

function readGlobalInjectionTables(): Array<{ moduleId: string; table: ModuleInjectionTable }> | null {
  try {
    const value = (globalThis as Record<string, unknown>)[GLOBAL_INJECTION_TABLES_KEY]
    return Array.isArray(value) ? (value as Array<{ moduleId: string; table: ModuleInjectionTable }>) : null
  } catch {
    return null
  }
}

function writeGlobalInjectionTables(tables: Array<{ moduleId: string; table: ModuleInjectionTable }>) {
  try {
    ;(globalThis as Record<string, unknown>)[GLOBAL_INJECTION_TABLES_KEY] = tables
  } catch {
    // ignore global assignment failures
  }
}

function readGlobalInjectionRegistryVersion(): number | null {
  try {
    const value = (globalThis as Record<string, unknown>)[GLOBAL_INJECTION_REGISTRY_VERSION_KEY]
    return typeof value === 'number' ? value : null
  } catch {
    return null
  }
}

function writeGlobalInjectionRegistryVersion(version: number) {
  try {
    ;(globalThis as Record<string, unknown>)[GLOBAL_INJECTION_REGISTRY_VERSION_KEY] = version
  } catch {
    // ignore global assignment failures
  }
}

function notifyInjectionRegistryChanged() {
  _injectionRegistryVersion = (readGlobalInjectionRegistryVersion() ?? _injectionRegistryVersion) + 1
  writeGlobalInjectionRegistryVersion(_injectionRegistryVersion)
  invalidateInjectionWidgetCache()

  if (typeof window === 'undefined') return

  window.dispatchEvent(new CustomEvent(INJECTION_REGISTRY_CHANGED_EVENT, {
    detail: { version: _injectionRegistryVersion },
  }))
}

export type RegisterCoreInjectionWidgetsOptions = {
  /**
   * `replace` (default) publishes `entries` as the whole registry.
   *
   * `merge` adds only the entries the registry does not already carry, keeping whatever a
   * previous bootstrap published. A process may run more than one bootstrap partition (the
   * API-only one and the full page one share a Node process in a mixed web host), and the
   * partition that registers second must not shrink the registry the first one populated.
   */
  mode?: 'replace' | 'merge'
}

export function registerCoreInjectionWidgets(
  entries: ModuleInjectionWidgetEntry[],
  options: RegisterCoreInjectionWidgetsOptions = {},
) {
  if (_coreInjectionWidgetEntries !== null && process.env.NODE_ENV === 'development' && options.mode !== 'merge') {
    logger.debug('Core injection widgets re-registered (this may occur during HMR)')
  }
  const incoming = applyInjectionWidgetOverridesToEntries(entries)
  if (options.mode !== 'merge') {
    _coreInjectionWidgetEntries = incoming
    writeGlobalInjectionWidgets(incoming)
    notifyInjectionRegistryChanged()
    return
  }

  const existing = readGlobalInjectionWidgets() ?? _coreInjectionWidgetEntries ?? []
  const known = new Set(existing.map((entry) => entry.key))
  const added = incoming.filter((entry) => !known.has(entry.key))
  // Nothing to contribute: leave the registry exactly as it was. Publishing an empty array here
  // would turn "never registered" into "registered with no widgets", which downgrades the loud
  // bootstrap error into silently missing contributions.
  if (!added.length) return
  const finalEntries = [...existing, ...added]
  _coreInjectionWidgetEntries = finalEntries
  writeGlobalInjectionWidgets(finalEntries)
  notifyInjectionRegistryChanged()
}

export function getCoreInjectionWidgets(): ModuleInjectionWidgetEntry[] {
  const globalEntries = readGlobalInjectionWidgets()
  if (globalEntries) return globalEntries
  if (!_coreInjectionWidgetEntries) {
    // On client-side, bootstrap doesn't run - return empty array gracefully
    if (typeof window !== 'undefined') {
      return []
    }
    throw new Error('[Bootstrap] Core injection widgets not registered. Call registerCoreInjectionWidgets() at bootstrap.')
  }
  return _coreInjectionWidgetEntries
}

/**
 * `widgetEntries` is optional and carries the *unfiltered* generated entries so a
 * `key`-spelled injection-widget override can be resolved to the `widgetId` the table
 * slots reference (#5152). Bootstraps that skip core widget registration have no other
 * source for that mapping, since the registered entries are already override-filtered.
 */
export function registerCoreInjectionTables(
  tables: Array<{ moduleId: string; table: ModuleInjectionTable }>,
  widgetEntries?: readonly ModuleInjectionWidgetEntry[],
) {
  if (_coreInjectionTables !== null && process.env.NODE_ENV === 'development') {
    logger.debug('Core injection tables re-registered (this may occur during HMR)')
  }
  const finalTables = applyInjectionWidgetOverridesToTables(tables, undefined, widgetEntries)
  _coreInjectionTables = finalTables
  writeGlobalInjectionTables(finalTables)
  notifyInjectionRegistryChanged()
}

/**
 * Register the canonical set of enabled module IDs for the running app.
 *
 * This is the authoritative signal used by `requiredModules` widget gating —
 * deriving "enabled" from injection tables or widget entries is unreliable
 * because modules without injection widgets (for example `ai_assistant`) do
 * not contribute entries to either source. Bootstrap callers should pass
 * every module ID present in the app's module registry.
 */
export function registerEnabledModuleIds(moduleIds: Iterable<string>) {
  const next = new Set<string>()
  for (const moduleId of moduleIds) {
    if (typeof moduleId === 'string' && moduleId.length > 0) next.add(moduleId)
  }
  if (_enabledModuleIds !== null && process.env.NODE_ENV === 'development') {
    logger.debug('Enabled module IDs re-registered (this may occur during HMR)')
  }
  _enabledModuleIds = next
  writeGlobalEnabledModuleIds(next)
  notifyInjectionRegistryChanged()
}

export function getEnabledModuleIds(): ReadonlySet<string> | null {
  return readGlobalEnabledModuleIds() ?? _enabledModuleIds
}

export function getInjectionRegistryVersion(): number {
  const globalVersion = readGlobalInjectionRegistryVersion()
  if (globalVersion !== null) return globalVersion
  return _injectionRegistryVersion
}

/** @internal */
export function getInjectionRegistryError(): string | null {
  try {
    const value = (globalThis as Record<string, unknown>)[GLOBAL_INJECTION_REGISTRY_ERROR_KEY]
    if (value === null || typeof value === 'string') return value
  } catch {
    return _injectionRegistryError
  }
  return _injectionRegistryError
}

/** @internal */
export function setInjectionRegistryError(error: string | null): void {
  _injectionRegistryError = error === null ? null : error || '[internal] Injection registry registration failed'
  try {
    ;(globalThis as Record<string, unknown>)[GLOBAL_INJECTION_REGISTRY_ERROR_KEY] = _injectionRegistryError
  } catch {
    notifyInjectionRegistryChanged()
    return
  }
  notifyInjectionRegistryChanged()
}

/** @internal */
export function isInjectionRegistryReady(): boolean {
  return (readGlobalInjectionWidgets() ?? _coreInjectionWidgetEntries) !== null
    && (readGlobalInjectionTables() ?? _coreInjectionTables) !== null
}

const injectionRegistryChangeSubscribers = new Set<() => void>()
let injectionRegistryDomListenerAttached = false

function dispatchInjectionRegistryChangeToSubscribers() {
  // Snapshot so a subscriber that unsubscribes during fan-out does not skip others.
  for (const subscriber of Array.from(injectionRegistryChangeSubscribers)) {
    subscriber()
  }
}

/**
 * Subscribe to injection-registry version changes.
 *
 * All subscribers share a single browser-level DOM listener: the first
 * subscriber attaches the `window` listener and the last one to unsubscribe
 * detaches it. Registry-change notifications fan out to every subscriber
 * through an internal callback set so mounting many widget surfaces does not
 * register one DOM listener per surface (#3320).
 */
export function subscribeToInjectionRegistryChanges(listener: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => {}
  }

  injectionRegistryChangeSubscribers.add(listener)
  if (!injectionRegistryDomListenerAttached) {
    window.addEventListener(INJECTION_REGISTRY_CHANGED_EVENT, dispatchInjectionRegistryChangeToSubscribers)
    injectionRegistryDomListenerAttached = true
  }

  return () => {
    injectionRegistryChangeSubscribers.delete(listener)
    if (injectionRegistryChangeSubscribers.size === 0 && injectionRegistryDomListenerAttached) {
      window.removeEventListener(INJECTION_REGISTRY_CHANGED_EVENT, dispatchInjectionRegistryChangeToSubscribers)
      injectionRegistryDomListenerAttached = false
    }
  }
}

export function getCoreInjectionTables(): Array<{ moduleId: string; table: ModuleInjectionTable }> {
  const globalTables = readGlobalInjectionTables()
  if (globalTables) return globalTables
  if (!_coreInjectionTables) {
    // On client-side, bootstrap doesn't run - return empty array gracefully
    if (typeof window !== 'undefined') {
      return []
    }
    throw new Error('[Bootstrap] Core injection tables not registered. Call registerCoreInjectionTables() at bootstrap.')
  }
  return _coreInjectionTables
}

let widgetEntriesPromise: Promise<WidgetEntry[]> | null = null
type TableEntry = {
  widgetId: string
  moduleId: string
  priority: number
  placement?: ModuleInjectionSlot extends infer S
    ? S extends { widgetId: string }
      ? Omit<S, 'widgetId' | 'priority'>
      : never
    : never
}
let injectionTablePromise: Promise<Map<InjectionSpotId, TableEntry[]>> | null = null
type WidgetLookupIndex = {
  widgetsById: Map<string, LoadedInjectionWidget>
  dataWidgetsById: Map<string, LoadedInjectionDataWidget>
}
let widgetLookupIndexPromise: { version: number; promise: Promise<WidgetLookupIndex> } | null = null

function isInjectionSlotObject(value: ModuleInjectionSlot): value is InjectionWidgetPlacement & { widgetId: string; priority?: number } {
  return typeof value === 'object' && value !== null && 'widgetId' in value
}

/**
 * Invalidate the widget entries and widget module cache.
 * Call this when the generated registry is updated or modules are reloaded.
 */
export function invalidateInjectionWidgetCache() {
  widgetEntriesPromise = null
  injectionTablePromise = null
  widgetLookupIndexPromise = null
  widgetCache.clear()
  warnedRequiredModuleSkips.clear()
}

async function loadWidgetEntries(): Promise<WidgetEntry[]> {
  if (!widgetEntriesPromise) {
    const promise = Promise.resolve().then(() =>
      getCoreInjectionWidgets().map((entry) => ({
        ...entry,
        moduleId: entry.moduleId || 'unknown',
      }))
    )
    const trackedPromise = promise.catch((err) => {
      if (widgetEntriesPromise === trackedPromise) {
        widgetEntriesPromise = null
      }
      throw err
    })
    widgetEntriesPromise = trackedPromise
  }
  return widgetEntriesPromise
}

async function loadInjectionTable(): Promise<Map<InjectionSpotId, TableEntry[]>> {
  if (!injectionTablePromise) {
    const promise = Promise.resolve().then(() => {
      const list = getCoreInjectionTables()
      const table = new Map<InjectionSpotId, TableEntry[]>()

      for (const entry of list) {
        const injectionTable = entry.table ?? {}
        for (const [spotId, widgetIds] of Object.entries(injectionTable)) {
          const widgets = Array.isArray(widgetIds) ? widgetIds : [widgetIds]
          const existing = table.get(spotId) ?? []
          for (const widgetEntry of widgets) {
            if (typeof widgetEntry === 'string') {
              existing.push({ widgetId: widgetEntry, moduleId: entry.moduleId, priority: 0 })
              continue
            }
            if (isInjectionSlotObject(widgetEntry)) {
              const { widgetId, priority = 0, ...placement } = widgetEntry
              existing.push({
                widgetId,
                moduleId: entry.moduleId,
                priority: typeof priority === 'number' ? priority : 0,
                placement,
              })
              continue
            }
          }
          table.set(spotId, existing)
        }
      }

      for (const [spotId, widgets] of table.entries()) {
        table.set(spotId, widgets.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0)))
      }

      return table
    })
    const trackedPromise = promise.catch((err) => {
      if (injectionTablePromise === trackedPromise) {
        injectionTablePromise = null
      }
      throw err
    })
    injectionTablePromise = trackedPromise
  }
  return injectionTablePromise
}

const widgetCache = new Map<string, Promise<InjectionAnyWidgetModule<any, any> & { metadata: InjectionWidgetMetadata }>>()

function isDataWidgetModule(widget: Record<string, unknown>): widget is LoadedDataWidgetModule {
  const keys = [
    'columns',
    'rowActions',
    'bulkActions',
    'filters',
    'fields',
    'steps',
    'badge',
    'menuItems',
  ]
  return keys.some((key) => key in widget)
}

function ensureValidInjectionModule(mod: unknown, key: string, moduleId: string): (InjectionAnyWidgetModule<any, any> & { metadata: InjectionWidgetMetadata }) {
  if (!mod || typeof mod !== 'object') {
    throw new Error(`Invalid injection widget module "${key}" from "${moduleId}" (expected object export)`)
  }
  const widget = (mod as { default?: InjectionAnyWidgetModule<any, any> }).default ?? (mod as InjectionAnyWidgetModule<any, any>)
  if (!widget || typeof widget !== 'object') {
    throw new Error(`Invalid injection widget export "${key}" from "${moduleId}" (missing default export)`) 
  }
  if (!('metadata' in widget) || !widget.metadata || typeof widget.metadata !== 'object') {
    throw new Error(`Injection widget "${key}" from "${moduleId}" is missing metadata`)
  }
  const metadata = widget.metadata
  if (typeof metadata.id !== 'string' || metadata.id.length === 0) {
    throw new Error(`Injection widget "${key}" from "${moduleId}" metadata.id must be a non-empty string`)
  }
  const normalized = {
    ...widget,
    metadata,
  }

  if ('Widget' in normalized && typeof normalized.Widget === 'function') {
    if (typeof metadata.title !== 'string' || metadata.title.length === 0) {
      throw new Error(`Injection widget "${metadata.id}" from "${moduleId}" must have a title`)
    }
    return normalized
  }

  if (!isDataWidgetModule(normalized as Record<string, unknown>)) {
    throw new Error(
      `Injection widget "${metadata.id}" from "${moduleId}" must export either Widget component or a declarative data payload`
    )
  }

  return normalized
}

function isLoadedInjectionWidget(
  module: InjectionAnyWidgetModule<any, any> & { metadata: InjectionWidgetMetadata }
): module is LoadedWidgetModule {
  return 'Widget' in module && typeof module.Widget === 'function'
}

function isLoadedInjectionDataWidget(
  module: InjectionAnyWidgetModule<any, any> & { metadata: InjectionWidgetMetadata }
): module is LoadedDataWidgetModule {
  return !isLoadedInjectionWidget(module)
}

async function loadEntry(entry: WidgetEntry): Promise<InjectionAnyWidgetModule<any, any> & { metadata: InjectionWidgetMetadata }> {
  if (!widgetCache.has(entry.key)) {
    const promise = Promise.resolve()
      .then(() => entry.loader())
      .then((mod) => ensureValidInjectionModule(mod, entry.key, entry.moduleId))
    widgetCache.set(entry.key, promise)
    // Evict transient failures only if this exact promise is still current, so a
    // concurrent re-registration or invalidation is never clobbered.
    promise.catch(() => {
      if (widgetCache.get(entry.key) === promise) widgetCache.delete(entry.key)
    })
  }
  return widgetCache.get(entry.key)!
}

async function loadWidgetLookupIndex(skipKeys?: ReadonlySet<string>): Promise<WidgetLookupIndex> {
  const version = getInjectionRegistryVersion()
  const hasSkipKeys = Boolean(skipKeys && skipKeys.size > 0)
  if (!hasSkipKeys && widgetLookupIndexPromise && widgetLookupIndexPromise.version === version) {
    return widgetLookupIndexPromise.promise
  }

  let cacheEntry: { version: number; promise: Promise<WidgetLookupIndex> } | null = null
  const promise = Promise.resolve().then(async () => {
    const widgetEntries = await loadWidgetEntries()
    const settled = await Promise.allSettled(
      widgetEntries.map((entry) => {
        if (skipKeys?.has(entry.key)) {
          return Promise.reject(new Error(`[internal] Skipped failed widget entry "${entry.key}" in fallback lookup`))
        }
        return loadEntry(entry)
      }),
    )
    const widgetsById = new Map<string, LoadedInjectionWidget>()
    const dataWidgetsById = new Map<string, LoadedInjectionDataWidget>()
    let hasFailures = false

    settled.forEach((result, index) => {
      if (result.status !== 'fulfilled') {
        hasFailures = true
        return
      }
      const entry = widgetEntries[index]
      const module = result.value
      if (isLoadedInjectionWidget(module)) {
        if (!widgetsById.has(module.metadata.id)) {
          widgetsById.set(module.metadata.id, { ...module, moduleId: entry.moduleId, key: entry.key })
        }
        return
      }
      if (!dataWidgetsById.has(module.metadata.id)) {
        dataWidgetsById.set(module.metadata.id, { ...module, moduleId: entry.moduleId, key: entry.key })
      }
    })

    // Keep healthy siblings usable immediately, but do not permanently cache an
    // incomplete fallback index: the next lookup will reuse cached healthy entries
    // and retry only the evicted failed loaders.
    if (hasFailures && cacheEntry && widgetLookupIndexPromise === cacheEntry) {
      widgetLookupIndexPromise = null
    }

    return { widgetsById, dataWidgetsById }
  })

  if (!hasSkipKeys) {
    cacheEntry = { version, promise }
    widgetLookupIndexPromise = cacheEntry
    promise.catch(() => {
      if (widgetLookupIndexPromise === cacheEntry) widgetLookupIndexPromise = null
    })
  }
  return promise
}

function applyRequiredModuleGate<T extends LoadedInjectionWidget | LoadedInjectionDataWidget>(
  widget: T,
  enabledModuleIds: ReadonlySet<string>,
): T | null {
  const missing = widgetMissingRequiredModules(widget.metadata, enabledModuleIds)
  if (missing.length > 0) {
    warnSkippedWidget(widget.metadata.id, missing)
    return null
  }
  return widget
}

type HintedLookupResult<T> =
  | { resolved: true; widget: T | null }
  | { resolved: false; failedKey?: string }

async function tryLoadHintedWidgetById<T extends LoadedInjectionWidget | LoadedInjectionDataWidget>(
  widgetId: string,
  isExpectedKind: (module: InjectionAnyWidgetModule<any, any> & { metadata: InjectionWidgetMetadata }) => boolean,
  enabledModuleIds: ReadonlySet<string>,
): Promise<HintedLookupResult<T>> {
  const widgetEntries = await loadWidgetEntries()
  const entry = widgetEntries.find((candidate) => candidate.widgetId === widgetId)
  if (!entry) return { resolved: false }

  let module: Awaited<ReturnType<typeof loadEntry>>
  try {
    module = await loadEntry(entry)
  } catch {
    // Only fall back to the full lookup index when another entry could plausibly
    // provide this widgetId (another entry with the same widgetId or an unhinted
    // entry). In the standard generated-registry case, avoid eagerly scanning every
    // unrelated widget chunk in the app.
    const hasAlternativeCandidate = widgetEntries.some(
      (candidate) => candidate.key !== entry.key && (!candidate.widgetId || candidate.widgetId === widgetId),
    )
    if (!hasAlternativeCandidate) {
      return { resolved: true, widget: null }
    }
    return { resolved: false, failedKey: entry.key }
  }
  if (!module || module.metadata.id !== widgetId || !isExpectedKind(module)) {
    return { resolved: false }
  }

  const widget = { ...module, moduleId: entry.moduleId, key: entry.key } as T
  return { resolved: true, widget: applyRequiredModuleGate(widget, enabledModuleIds) }
}

function getEnabledModuleIdsForInjection(): ReadonlySet<string> {
  // Prefer the explicit enabled-modules registry populated by bootstrap.
  // This is the only signal that includes modules without injection widgets
  // (for example `ai_assistant`), so it is required for `requiredModules`
  // gating to be sound.
  const explicit = readGlobalEnabledModuleIds() ?? _enabledModuleIds
  if (explicit) return explicit

  // Fallback: derive from injection tables and widget entries. This keeps
  // older bootstrap paths (and callers that have not yet wired
  // `registerEnabledModuleIds`) working — at the cost of mis-classifying
  // dependency modules that ship no widgets. New apps MUST call
  // `registerEnabledModuleIds` to get accurate gating.
  const enabled = new Set<string>()
  const tables = readGlobalInjectionTables() ?? _coreInjectionTables ?? []
  for (const entry of tables) {
    if (entry?.moduleId) enabled.add(entry.moduleId)
  }
  const entries = readGlobalInjectionWidgets() ?? _coreInjectionWidgetEntries ?? []
  for (const entry of entries) {
    if (entry?.moduleId) enabled.add(entry.moduleId)
  }
  return enabled
}

function widgetMissingRequiredModules(
  metadata: InjectionWidgetMetadata,
  enabledModuleIds: ReadonlySet<string>,
): string[] {
  const required = metadata.requiredModules
  if (!Array.isArray(required) || required.length === 0) return []
  const missing: string[] = []
  for (const moduleId of required) {
    if (typeof moduleId !== 'string' || moduleId.length === 0) continue
    if (!enabledModuleIds.has(moduleId)) missing.push(moduleId)
  }
  return missing
}

const warnedRequiredModuleSkips = new Set<string>()

function warnSkippedWidget(metadataId: string, missingModules: string[]) {
  const key = `${metadataId}:${missingModules.join(',')}`
  if (warnedRequiredModuleSkips.has(key)) return
  warnedRequiredModuleSkips.add(key)
  if (process.env.NODE_ENV === 'development') {
    logger.debug('Skipping widget — required module(s) not enabled', { metadataId, missingModules })
  }
}

type ResolvedTableEntry = TableEntry & { requiresProjectionKind: boolean }

async function getResolvedEntriesForSpot(spotId: InjectionSpotId, formRoot?: InjectionSpotId): Promise<ResolvedTableEntry[]> {
  const table = await loadInjectionTable()
  const exactEntries = (table.get(spotId) ?? []).map((entry) => ({ ...entry, requiresProjectionKind: true }))
  const wildcardEntries: ResolvedTableEntry[] = []
  const formSpots = formRoot && [formRoot, extensionSpotChildId(formRoot, 'header'), extensionSpotChildId(formRoot, 'fields')]

  for (const [candidateSpotId, candidateEntries] of table.entries()) {
    if (candidateSpotId === spotId) continue
    if (!candidateSpotId.includes('*')) continue
    if (!matchWildcardPattern(spotId, candidateSpotId)) continue
    const requiresProjectionKind = !formSpots || !formSpots.every((projection) => matchWildcardPattern(projection, candidateSpotId))
    wildcardEntries.push(...candidateEntries.map((entry) => ({ ...entry, requiresProjectionKind })))
  }

  const dedupedEntries = new Map<string, ResolvedTableEntry>()
  for (const entry of [...exactEntries, ...wildcardEntries]) {
    const cacheKey = `${entry.moduleId}:${entry.widgetId}`
    const previous = dedupedEntries.get(cacheKey)
    const winner = !previous || (entry.priority ?? 0) > (previous.priority ?? 0) ? entry : previous
    dedupedEntries.set(cacheKey, { ...winner, requiresProjectionKind: entry.requiresProjectionKind || previous?.requiresProjectionKind === true })
  }

  return Array.from(dedupedEntries.values()).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
}

export async function loadAllInjectionWidgets(): Promise<LoadedInjectionWidget[]> {
  const widgetEntries = await loadWidgetEntries()
  const enabledModuleIds = getEnabledModuleIdsForInjection()
  const loaded = await Promise.all(
    widgetEntries.map(async (entry) => {
      const module = await loadEntry(entry)
      if (!isLoadedInjectionWidget(module)) return null
      const missing = widgetMissingRequiredModules(module.metadata, enabledModuleIds)
      if (missing.length > 0) {
        warnSkippedWidget(module.metadata.id, missing)
        return null
      }
      return { ...module, moduleId: entry.moduleId, key: entry.key }
    })
  )
  const byId = new Map<string, LoadedInjectionWidget>()
  for (const widget of loaded) {
    if (!widget) continue
    if (!byId.has(widget.metadata.id)) {
      byId.set(widget.metadata.id, widget)
    }
  }
  return Array.from(byId.values())
}

export async function loadInjectionWidgetById(widgetId: string): Promise<LoadedInjectionWidget | null> {
  const enabledModuleIds = getEnabledModuleIdsForInjection()
  const hinted = await tryLoadHintedWidgetById<LoadedInjectionWidget>(widgetId, isLoadedInjectionWidget, enabledModuleIds)
  if (hinted.resolved) return hinted.widget

  const index = await loadWidgetLookupIndex(hinted.failedKey ? new Set([hinted.failedKey]) : undefined)
  const widget = index.widgetsById.get(widgetId)
  return widget ? applyRequiredModuleGate(widget, enabledModuleIds) : null
}

export async function loadInjectionDataWidgetById(widgetId: string): Promise<LoadedInjectionDataWidget | null> {
  const enabledModuleIds = getEnabledModuleIdsForInjection()
  const hinted = await tryLoadHintedWidgetById<LoadedInjectionDataWidget>(widgetId, isLoadedInjectionDataWidget, enabledModuleIds)
  if (hinted.resolved) return hinted.widget

  const index = await loadWidgetLookupIndex(hinted.failedKey ? new Set([hinted.failedKey]) : undefined)
  const widget = index.dataWidgetsById.get(widgetId)
  return widget ? applyRequiredModuleGate(widget, enabledModuleIds) : null
}

export async function loadInjectionWidgetsForSpot(spotId: InjectionSpotId): Promise<LoadedInjectionWidget[]> {
  const entries = await getResolvedEntriesForSpot(spotId)
  const enabledModuleIds = getEnabledModuleIdsForInjection()
  const widgets: LoadedInjectionWidget[] = []
  const failedHintKeys = new Set<string>()
  const pendingIndexes: number[] = []
  const results = new Array<LoadedInjectionWidget | null>(entries.length).fill(null)

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    const hinted = await tryLoadHintedWidgetById<LoadedInjectionWidget>(entry.widgetId, isLoadedInjectionWidget, enabledModuleIds)
    if (hinted.resolved) {
      results[index] = hinted.widget
    } else {
      if (hinted.failedKey) failedHintKeys.add(hinted.failedKey)
      pendingIndexes.push(index)
    }
  }

  if (pendingIndexes.length > 0) {
    const lookupIndex = await loadWidgetLookupIndex(failedHintKeys.size > 0 ? failedHintKeys : undefined)
    for (const index of pendingIndexes) {
      const widget = lookupIndex.widgetsById.get(entries[index].widgetId)
      results[index] = widget ? applyRequiredModuleGate(widget, enabledModuleIds) : null
    }
  }

  for (let index = 0; index < entries.length; index += 1) {
    const widget = results[index]
    if (!widget) continue
    const { placement, priority } = entries[index]
    const combinedPlacement = placement
      ? { ...placement, priority: typeof priority === 'number' ? priority : 0 }
      : { priority: typeof priority === 'number' ? priority : 0 }
    widgets.push({ ...widget, placement: combinedPlacement })
  }
  return widgets
}

export async function loadInjectionDataWidgetsForSpot(spotId: InjectionSpotId): Promise<LoadedInjectionDataWidget[]> {
  const entries = await getResolvedEntriesForSpot(spotId)
  const enabledModuleIds = getEnabledModuleIdsForInjection()
  const widgets: LoadedInjectionDataWidget[] = []
  const failedHintKeys = new Set<string>()
  const pendingIndexes: number[] = []
  const results = new Array<LoadedInjectionDataWidget | null>(entries.length).fill(null)

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    const hinted = await tryLoadHintedWidgetById<LoadedInjectionDataWidget>(entry.widgetId, isLoadedInjectionDataWidget, enabledModuleIds)
    if (hinted.resolved) {
      results[index] = hinted.widget
    } else {
      if (hinted.failedKey) failedHintKeys.add(hinted.failedKey)
      pendingIndexes.push(index)
    }
  }

  if (pendingIndexes.length > 0) {
    const lookupIndex = await loadWidgetLookupIndex(failedHintKeys.size > 0 ? failedHintKeys : undefined)
    for (const index of pendingIndexes) {
      const widget = lookupIndex.dataWidgetsById.get(entries[index].widgetId)
      results[index] = widget ? applyRequiredModuleGate(widget, enabledModuleIds) : null
    }
  }

  for (let index = 0; index < entries.length; index += 1) {
    const widget = results[index]
    if (!widget) continue
    const { placement, priority } = entries[index]
    const combinedPlacement = placement
      ? { ...placement, priority: typeof priority === 'number' ? priority : 0 }
      : { priority: typeof priority === 'number' ? priority : 0 }
    widgets.push({ ...widget, placement: combinedPlacement })
  }
  return widgets
}

/** Read explicitly bound widget dependencies without the fail-soft rendering fallback. */
export async function loadConfiguredMutationWidgetsForSpot(spotId: InjectionSpotId): Promise<LoadedInjectionWidget[]> {
  const registryError = getInjectionRegistryError()
  if (registryError !== null) throw new Error(registryError)
  if (!isInjectionRegistryReady()) throw new Error('[internal] Injection registry is not ready')
  const widgets = await loadConfiguredFormWidgetsForSpot(spotId, 'render')
  return widgets.filter((widget): widget is LoadedInjectionWidget => isLoadedInjectionWidget(widget))
}

export async function loadConfiguredFormWidgetsForSpot(
  spotId: InjectionSpotId,
  kind: 'render' | 'data',
  formRoot?: InjectionSpotId,
): Promise<(LoadedInjectionWidget | LoadedInjectionDataWidget)[]> {
  const slots = await getResolvedEntriesForSpot(spotId, formRoot)
  if (!slots.length) return []
  const entries = await loadWidgetEntries()
  const hinted = new Map<string, WidgetEntry>()
  for (const entry of entries) {
    if (entry.widgetId && !hinted.has(entry.widgetId)) hinted.set(entry.widgetId, entry)
  }
  const enabled = getEnabledModuleIdsForInjection()
  const widgets = await Promise.all(slots.map(async ({ widgetId, requiresProjectionKind }) => {
    const entry = hinted.get(widgetId)
    const widget = entry
      ? { ...await loadEntry(entry), moduleId: entry.moduleId, key: entry.key }
      : await loadWidgetLookupIndex().then((index) => index.widgetsById.get(widgetId) ?? index.dataWidgetsById.get(widgetId))
    if (!widget || widget.metadata.id !== widgetId) throw new Error('[internal] Invalid configured form widget binding')
    if (widget.metadata.enabled === false || !applyRequiredModuleGate(widget, enabled)) return null
    if ((kind === 'render') !== isLoadedInjectionWidget(widget)) {
      if (!requiresProjectionKind) return null
      throw new Error('[internal] Invalid configured form widget kind')
    }
    return widget
  }))
  return widgets.filter((widget) => widget !== null)
}
