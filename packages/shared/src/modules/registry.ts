import type { ReactNode } from 'react'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi/types'
import type { SyncCrudEventResult } from '../lib/crud/sync-event-types'
import type { DashboardWidgetModule } from './dashboard/widgets'
import type { InjectionAnyWidgetModule, ModuleInjectionTable } from './widgets/injection'
import type { IntegrationBundle, IntegrationDefinition } from './integrations/types'
import { createLogger } from '../lib/logger'
import {
  applyApiOverridesToManifests,
  applyModuleOverridesToModules,
  applyPageOverridesToManifests,
  composeApiRouteOverrides,
  composePageRouteOverrides,
} from './overrides'
import { bindMatchedApiRoutePath } from '../lib/modules/api-route-identity'

const logger = createLogger('shared').child({ component: 'cli-registry' })

// Context passed to dynamic metadata guards
export type RouteVisibilityContext = { path?: string; auth?: any }

/**
 * Portal sidebar navigation hint. When declared on a portal page's metadata,
 * the page is auto-listed in the portal sidebar (subject to RBAC) by the
 * `/api/customer_accounts/portal/nav` endpoint.
 *
 * Absence of `nav` means the page is routable but not auto-listed (useful for
 * detail pages, create forms, etc.).
 */
export type PortalNavMetadata = {
  label: string
  labelKey?: string
  group?: 'main' | 'account'
  order?: number
  icon?: string
}

// Metadata you can export from page.meta.ts or directly from a server page
export type PageMetadata = {
  requireAuth?: boolean
  /** @deprecated Use `requireFeatures` instead — role names are mutable and can be spoofed */
  requireRoles?: readonly string[]
  // Optional fine-grained feature requirements (all must match)
  requireFeatures?: readonly string[]
  // Optional fine-grained feature requirements (at least one must match)
  requireAnyFeatures?: readonly string[]
  // Portal: require customer (portal user) authentication instead of staff auth
  requireCustomerAuth?: boolean
  // Portal: require customer-specific features (checked against CustomerRbacService)
  requireCustomerFeatures?: readonly string[]
  // Portal: optional sidebar presentation hint (auto-listed by portal nav endpoint)
  nav?: PortalNavMetadata
  // Titles and grouping (aliases supported)
  title?: string
  titleKey?: string
  pageTitle?: string
  pageTitleKey?: string
  group?: string
  groupKey?: string
  pageGroup?: string
  pageGroupKey?: string
  /**
   * Explicit nav parent href. When set, the page nests under the entry at
   * this exact href in the sidebar — overriding the default URL-prefix
   * detection. Use `null` to force a page to render as a top-level entry
   * even when its URL would otherwise nest it under another page (e.g.
   * `/backend/reports/dashboards` is the Dashboards root, not a child of
   * `/backend/reports`).
   */
  pageParent?: string | null
  // Ordering and visuals
  order?: number
  pageOrder?: number
  priority?: number
  pagePriority?: number
  icon?: ReactNode
  navHidden?: boolean
  // Dynamic flags
  visible?: (ctx: RouteVisibilityContext) => boolean | Promise<boolean>
  enabled?: (ctx: RouteVisibilityContext) => boolean | Promise<boolean>
  // Optional static breadcrumb trail for header
  breadcrumb?: Array<{ label: string; labelKey?: string; href?: string }>
  // Navigation context for tiered navigation:
  // - 'main' (default): Main sidebar business operations
  // - 'admin': Collapsible "Settings & Admin" section at bottom of sidebar
  // - 'settings': Hidden from sidebar, only accessible via Settings hub page
  // - 'profile': Profile dropdown items
  pageContext?: 'main' | 'admin' | 'settings' | 'profile'
  placement?: {
    section: string
    sectionLabel?: string
    sectionLabelKey?: string
    order?: number
  }
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export type ApiHandler = (req: Request, ctx?: any) => Promise<Response> | Response

export type ApiRouteBeforeAuth = (
  req: Request,
  context: { method: HttpMethod; params: Record<string, string | string[]> },
) => Promise<Response | null> | Response | null

export type ModuleSubscriberHandler = (
  payload: any,
  ctx: any
) => Promise<void | SyncCrudEventResult> | void | SyncCrudEventResult

export type ModuleWorkerHandler = (job: unknown, ctx: unknown) => Promise<void> | void

export type ModuleRoute = {
  pattern?: string
  path?: string
  requireAuth?: boolean
  /** @deprecated Use `requireFeatures` instead — role names are mutable and can be spoofed */
  requireRoles?: string[]
  // Optional fine-grained feature requirements (all must match)
  requireFeatures?: string[]
  // Optional fine-grained feature requirements (at least one must match)
  requireAnyFeatures?: string[]
  // Portal: require customer (portal user) authentication instead of staff auth
  requireCustomerAuth?: boolean
  // Portal: require customer-specific features (checked against CustomerRbacService)
  requireCustomerFeatures?: string[]
  // Portal: optional sidebar presentation hint (auto-listed by portal nav endpoint)
  nav?: PortalNavMetadata
  title?: string
  titleKey?: string
  group?: string
  groupKey?: string
  icon?: ReactNode
  order?: number
  priority?: number
  navHidden?: boolean
  /** See PageMetadata.pageParent. */
  pageParent?: string | null
  visible?: (ctx: RouteVisibilityContext) => boolean | Promise<boolean>
  enabled?: (ctx: RouteVisibilityContext) => boolean | Promise<boolean>
  breadcrumb?: Array<{ label: string; labelKey?: string; href?: string }>
  pageContext?: 'main' | 'admin' | 'settings' | 'profile'
  placement?: {
    section: string
    sectionLabel?: string
    sectionLabelKey?: string
    order?: number
  }
  Component: (props: any) => ReactNode | Promise<ReactNode>
}

export type ModuleRouteMetadata = Omit<ModuleRoute, 'Component'>

export type ModuleApiLegacy = {
  method: HttpMethod
  path: string
  handler: ApiHandler
  metadata?: Record<string, unknown>
  docs?: OpenApiMethodDoc
}

export type ModuleApiRouteFile = {
  path: string
  handlers: Partial<Record<HttpMethod, ApiHandler>>
  requireAuth?: boolean
  /** @deprecated Use `requireFeatures` instead — role names are mutable and can be spoofed */
  requireRoles?: string[]
  // Optional fine-grained feature requirements for the entire route file
  // Note: per-method feature requirements should be expressed inside metadata
  requireFeatures?: string[]
  docs?: OpenApiRouteDoc
  metadata?: Partial<Record<HttpMethod, unknown>>
}

export type ModuleApi = ModuleApiLegacy | ModuleApiRouteFile

export type RouteMatchParams = Record<string, string | string[]>

export type FrontendRouteMetadataInput = {
  params: RouteMatchParams
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}

export type FrontendRouteGenerateMetadata = (
  input: FrontendRouteMetadataInput,
  parent: unknown,
) => unknown

export type FrontendRouteManifestEntry = Omit<ModuleRoute, 'Component'> & {
  moduleId: string
  load: () => Promise<ModuleRoute['Component']>
  /** Present only when the page module exports `generateMetadata`; resolves to that export. */
  loadMetadata?: () => Promise<FrontendRouteGenerateMetadata | undefined>
}

export type BackendRouteManifestEntry = Omit<ModuleRoute, 'Component'> & {
  moduleId: string
  load: () => Promise<ModuleRoute['Component']>
}

export type ApiRouteManifestEntry = {
  moduleId: string
  kind: 'route-file' | 'legacy'
  path: string
  methods: HttpMethod[]
  method?: HttpMethod
  load: () => Promise<Record<string, unknown>>
}

export type ModuleCli = {
  databaseAccess?: 'tenant-or-maintenance' | 'maintenance'
  command: string
  run: (argv: string[]) => Promise<void> | void
  // Usage text printed by the `mercato` dispatcher when the command is invoked with --help/-h.
  help?: string
  // Set when the command parses --help/-h itself; the dispatcher then forwards the flag
  // instead of intercepting it, so the command can print its own richer usage text.
  handlesHelp?: boolean
}

export type ModuleSubscriber = {
  id: string
  moduleId?: string
  event: string
  persistent?: boolean
  sync?: boolean
  priority?: number
  /**
   * Sync `*.queried` subscribers only: the subscriber never drops or hides rows
   * (it only enriches), so SQL aggregates over the entity stay row-safe.
   */
  aggregateSafe?: boolean
  handler: ModuleSubscriberHandler
}

export type ModuleWorker = {
  id: string
  moduleId?: string
  queue: string
  concurrency: number
  /**
   * Resolves the worker's `metadata.concurrency` at worker startup.
   *
   * Present only for workers whose `metadata.concurrency` cannot be resolved statically at
   * generate time (for example env-driven expressions or helper calls). Keeps static
   * `concurrency` as the fallback for manifests and older generated registries.
   */
  resolveConcurrency?: () => Promise<number | undefined>
  lockDuration?: number
  maxStalledCount?: number
  /**
   * Reports a job the queue abandoned without running the handler.
   *
   * Present only for workers whose metadata declares it; the generator emits it as a lazy import
   * beside the handler, because the registry serializes metadata as literals and a function cannot
   * survive that.
   */
  onJobAbandoned?: (payload: unknown, info: { jobId: string | null; reason: string }) => void | Promise<void>
  handler: ModuleWorkerHandler
  /** Opt-in flag exposing this queue as a user-facing scheduler target (issue #5213). */
  schedulerSafe?: boolean
  /** Creator features required beyond scheduler.jobs.manage when schedulerSafe is set. */
  schedulerRequiredFeatures?: string[]
}

export type ModuleInfo = {
  name?: string
  locator?: string
  title?: string
  version?: string
  description?: string
  author?: string
  license?: string
  homepage?: string
  copyright?: string
  // Optional hard dependencies: module IDs or canonical package/repository locators
  requires?: string[]
  /** Module ids that add capabilities when enabled and are safe to omit. */
  optionalRequires?: string[]
  // Whether this module can be ejected into the app's src/modules/ for customization
  ejectable?: boolean
}

export type ModuleDashboardWidgetEntry = {
  moduleId: string
  key: string
  source: 'app' | 'package'
  loader: () => Promise<DashboardWidgetModule<any>>
}

export type ModuleInjectionWidgetEntry = {
  moduleId: string
  key: string
  source: 'app' | 'package'
  widgetId?: string
  loader: () => Promise<InjectionAnyWidgetModule<any, any>>
}

export type Module = {
  id: string
  info?: ModuleInfo
  backendRoutes?: ModuleRoute[]
  frontendRoutes?: ModuleRoute[]
  apis?: ModuleApi[]
  cli?: ModuleCli[]
  translations?: Record<string, Record<string, string>>
  // Optional: per-module feature declarations discovered from acl.ts (module root)
  features?: Array<{ id: string; title: string; module: string }>
  // Auto-discovered event subscribers
  subscribers?: ModuleSubscriber[]
  // Auto-discovered queue workers
  workers?: ModuleWorker[]
  // Optional: per-module declared entity extensions and custom fields (static)
  // Extensions discovered from data/extensions.ts; Custom fields discovered from ce.ts (entities[].fields)
  entityExtensions?: import('./entities').EntityExtension[]
  customFieldSets?: import('./entities').CustomFieldSet[]
  // Optional: per-module declared custom entities (virtual/logical entities)
  // Discovered from ce.ts (module root). Each entry represents an entityId with optional label/description.
  customEntities?: Array<{ id: string; label?: string; description?: string }>
  dashboardWidgets?: ModuleDashboardWidgetEntry[]
  injectionWidgets?: ModuleInjectionWidgetEntry[]
  injectionTable?: ModuleInjectionTable
  // Optional: per-module vector search configuration (discovered from vector.ts)
  vector?: import('./vector').VectorModuleConfig
  // Optional: module-specific tenant setup configuration (from setup.ts)
  setup?: import('./setup').ModuleSetupConfig
  // Optional: a long-lived process-wide runtime the module starts itself (from runtime.ts).
  // Invoked once per process by `mercato server start` and `mercato queue worker`.
  runtime?: import('./runtime').ModuleRuntime
  // Optional: default encryption maps owned by the module (from encryption.ts)
  defaultEncryptionMaps?: import('./encryption').ModuleEncryptionMap[]
  // Optional: inert data-exit declaration (from data-exit.ts), executed only by the enterprise data_exit module
  dataExit?: import('./data-exit').DataExitModuleDeclaration
  // Optional: inert privacy data-class declaration (from privacy.ts), executed only by enterprise privacy / data_exit runners
  privacy?: import('./privacy').PrivacyModuleDeclaration
  // Optional: server-only upgrade actions owned by the module (from upgrades.ts)
  upgradeActions?: import('./upgrade-actions').UpgradeActionDefinition[]
  // Optional: integration marketplace declarations discovered from integration.ts
  integrations?: IntegrationDefinition[]
  bundles?: IntegrationBundle[]
}

function normPath(s: string) {
  return (s.startsWith('/') ? s : '/' + s).replace(/\/+$/, '') || '/'
}

// 0 = literal (most specific), 1 = dynamic [param], 2 = catch-all [...param] or [[...param]]
function segmentSpecificity(seg: string): 0 | 1 | 2 {
  if (seg.startsWith('[[...') || seg.startsWith('[...')) return 2
  if (seg.startsWith('[')) return 1
  return 0
}

function compareRouteSpecificity(aPattern: string, bPattern: string): number {
  const aSegs = aPattern.split('/')
  const bSegs = bPattern.split('/')
  const len = Math.max(aSegs.length, bSegs.length)
  for (let i = 0; i < len; i++) {
    const av = i < aSegs.length ? segmentSpecificity(aSegs[i]) : -1
    const bv = i < bSegs.length ? segmentSpecificity(bSegs[i]) : -1
    if (av !== bv) return av - bv
  }
  return 0
}

export function sortRoutesBySpecificity<T extends { pattern?: string; path?: string }>(routes: T[]): T[] {
  return [...routes].sort((a, b) =>
    compareRouteSpecificity(a.pattern ?? a.path ?? '/', b.pattern ?? b.path ?? '/'),
  )
}

// Memoized per-array sorted view, so direct callers (e.g., the Next.js catch-all
// routes that import generated `frontendRoutes`/`backendRoutes`/`apiRoutes`
// arrays) match against a specificity-sorted view even if they never call
// `register*RouteManifests`. Keyed by array reference; generated arrays are
// module-level constants so this caches once per process.
const sortedRoutesCache = new WeakMap<object, readonly unknown[]>()

function ensureSortedRoutes<T extends { pattern?: string; path?: string }>(routes: readonly T[]): readonly T[] {
  const cached = sortedRoutesCache.get(routes) as readonly T[] | undefined
  if (cached) return cached
  const sorted = sortRoutesBySpecificity([...routes])
  sortedRoutesCache.set(routes, sorted)
  return sorted
}

export function matchRoutePattern(pattern: string, pathname: string): RouteMatchParams | undefined {
  const p = normPath(pattern)
  const u = normPath(pathname)
  const pSegs = p.split('/').slice(1)
  const uSegs = u.split('/').slice(1)
  const params: Record<string, string | string[]> = {}
  let i = 0
  for (let j = 0; j < pSegs.length; j++, i++) {
    const seg = pSegs[j]
    const mCatchAll = seg.match(/^\[\.\.\.(.+)\]$/)
    const mOptCatch = seg.match(/^\[\[\.\.\.(.+)\]\]$/)
    const mDyn = seg.match(/^\[(.+)\]$/)
    if (mCatchAll) {
      const key = mCatchAll[1]
      if (i >= uSegs.length) return undefined
      params[key] = uSegs.slice(i)
      return params
    } else if (mOptCatch) {
      const key = mOptCatch[1]
      params[key] = i < uSegs.length ? uSegs.slice(i) : []
      return params
    } else if (mDyn) {
      if (i >= uSegs.length) return undefined
      params[mDyn[1]] = uSegs[i]
    } else {
      if (i >= uSegs.length || uSegs[i].toLowerCase() !== seg.toLowerCase()) return undefined
    }
  }
  if (i !== uSegs.length) return undefined
  return params
}

function getPattern(r: ModuleRoute) {
  return r.pattern ?? r.path ?? '/'
}

export function findFrontendMatch(modules: Module[], pathname: string): { route: ModuleRoute; params: Record<string, string | string[]> } | undefined {
  for (const m of modules) {
    const routes = m.frontendRoutes ?? []
    for (const r of routes) {
      const params = matchRoutePattern(getPattern(r), pathname)
      if (params) return { route: r, params }
    }
  }
}

export function findBackendMatch(modules: Module[], pathname: string): { route: ModuleRoute; params: Record<string, string | string[]> } | undefined {
  for (const m of modules) {
    const routes = m.backendRoutes ?? []
    for (const r of routes) {
      const params = matchRoutePattern(getPattern(r), pathname)
      if (params) return { route: r, params }
    }
  }
}

export function findApi(modules: Module[], method: HttpMethod, pathname: string): { handler: ApiHandler; params: Record<string, string | string[]>; requireAuth?: boolean; requireRoles?: string[]; metadata?: any } | undefined {
  for (const m of modules) {
    const apis = m.apis ?? []
    for (const a of apis) {
      if ('handlers' in a) {
        const params = matchRoutePattern(a.path, pathname)
        const handler = (a.handlers as any)[method]
        if (params && handler) return { handler, params, requireAuth: a.requireAuth, requireRoles: (a as any).requireRoles, metadata: (a as any).metadata }
      } else {
        const al = a as ModuleApiLegacy
        if (al.method !== method) continue
        const params = matchRoutePattern(al.path, pathname)
        if (params) {
          return { handler: al.handler, params, metadata: al.metadata }
        }
      }
    }
  }
}

export function findRouteManifestMatch<T extends { pattern?: string; path?: string }>(
  routes: T[],
  pathname: string
): { route: T; params: RouteMatchParams } | undefined {
  for (const route of ensureSortedRoutes(routes)) {
    const params = matchRoutePattern(route.pattern ?? route.path ?? '/', pathname)
    if (params) {
      return { route, params }
    }
  }
}

export function findApiRouteManifestMatch<T extends { path: string; methods: HttpMethod[] }>(
  routes: T[],
  method: HttpMethod,
  pathname: string,
  request?: Request,
): { route: T; params: RouteMatchParams } | undefined {
  for (const route of ensureSortedRoutes(routes)) {
    if (!route.methods.includes(method)) continue
    const params = matchRoutePattern(route.path, pathname)
    if (params) {
      if (request && !bindMatchedApiRoutePath(request, route.path, params)) return undefined
      return { route, params }
    }
  }
}

export { resolvePageRouteMetadata } from './pageRouteMetadata'

// Route manifests live on globalThis for the same reason as the modules registry
// (`../lib/modules/registry.ts`): Next.js and tsx can load this file as several module
// instances. The API catch-all registers the API manifest in its own bundle, while code
// running from a page bundle (a backend page render that started the in-process queue,
// a persistent subscriber executing a CALL_OPEN_MERCATO business rule) reads it from
// another; with module-local state that read was empty.
const BACKEND_ROUTE_MANIFESTS_KEY = '__openMercatoBackendRouteManifests__'
const FRONTEND_ROUTE_MANIFESTS_KEY = '__openMercatoFrontendRouteManifests__'
const API_ROUTE_MANIFESTS_KEY = '__openMercatoApiRouteManifests__'

type RouteManifestGlobalScope = typeof globalThis & {
  [BACKEND_ROUTE_MANIFESTS_KEY]?: BackendRouteManifestEntry[] | null
  [FRONTEND_ROUTE_MANIFESTS_KEY]?: FrontendRouteManifestEntry[] | null
  [API_ROUTE_MANIFESTS_KEY]?: ApiRouteManifestEntry[] | null
}

function routeManifestGlobals(): RouteManifestGlobalScope {
  return globalThis as RouteManifestGlobalScope
}

export function registerBackendRouteManifests(routes: BackendRouteManifestEntry[]) {
  const pageOverrides = composePageRouteOverrides()
  const finalRoutes = Object.keys(pageOverrides).length === 0
    ? routes
    : applyPageOverridesToManifests(routes, pageOverrides, 'backend')
  routeManifestGlobals()[BACKEND_ROUTE_MANIFESTS_KEY] = sortRoutesBySpecificity(finalRoutes)
}

export function getBackendRouteManifests(): BackendRouteManifestEntry[] {
  return routeManifestGlobals()[BACKEND_ROUTE_MANIFESTS_KEY] ?? []
}

export function registerFrontendRouteManifests(routes: FrontendRouteManifestEntry[]) {
  const pageOverrides = composePageRouteOverrides()
  const finalRoutes = Object.keys(pageOverrides).length === 0
    ? routes
    : applyPageOverridesToManifests(routes, pageOverrides, 'frontend')
  routeManifestGlobals()[FRONTEND_ROUTE_MANIFESTS_KEY] = sortRoutesBySpecificity(finalRoutes)
}

export function getFrontendRouteManifests(): FrontendRouteManifestEntry[] {
  return routeManifestGlobals()[FRONTEND_ROUTE_MANIFESTS_KEY] ?? []
}

export function registerApiRouteManifests(routes: ApiRouteManifestEntry[]) {
  // Apply any `entry.overrides.routes.api` overrides registered through the
  // unified `modules.ts` dispatcher or programmatic API before storing the
  // manifest. The composer is cheap and returns an empty object when no
  // overrides exist, so this is a no-op for apps that do not opt in.
  const routeOverrides = composeApiRouteOverrides()
  const finalRoutes = Object.keys(routeOverrides).length === 0
    ? routes
    : applyApiOverridesToManifests(routes, routeOverrides)
  routeManifestGlobals()[API_ROUTE_MANIFESTS_KEY] = sortRoutesBySpecificity(finalRoutes)
}

export function getApiRouteManifests(): ApiRouteManifestEntry[] {
  return routeManifestGlobals()[API_ROUTE_MANIFESTS_KEY] ?? []
}

// CLI modules registry - populated ONLY by the `mercato` bin (packages/cli/src/bin.ts
// plus the `init` and `seed:defaults` commands). Runtime code MUST NOT read it: it
// fails open (see getCliModules below), so outside a CLI process a reader gets an
// empty list and silently does nothing. The events worker made exactly that mistake
// and dropped every persistent subscriber. Runtime code uses the app registry
// (`getModules` from ../lib/modules/registry) or a DI-resolved service.
// Enforced by src/modules/__tests__/cli-registry-boundary.test.ts.
let _cliModules: Module[] | null = null

export function registerCliModules(modules: Module[]) {
  if (_cliModules !== null && process.env.NODE_ENV === 'development') {
    logger.debug('CLI modules re-registered (this may occur during HMR)')
  }
  _cliModules = applyModuleOverridesToModules(modules)
}

export function getCliModules(): Module[] {
  // Return empty array if not registered - allows generate command to work without bootstrap
  return _cliModules ?? []
}

export function hasCliModules(): boolean {
  return _cliModules !== null && _cliModules.length > 0
}

export function getDefaultEncryptionMaps(modules: Module[]): import('./encryption').ModuleEncryptionMap[] {
  const byEntityId = new Map<string, { moduleId: string; map: import('./encryption').ModuleEncryptionMap }>()

  for (const mod of modules) {
    for (const entry of mod.defaultEncryptionMaps ?? []) {
      const previous = byEntityId.get(entry.entityId)
      if (previous) {
        throw new Error(
          `[registry] Duplicate default encryption map for "${entry.entityId}" declared by "${previous.moduleId}" and "${mod.id}"`
        )
      }
      byEntityId.set(entry.entityId, {
        moduleId: mod.id,
        map: {
          entityId: entry.entityId,
          ...(entry.keyScope ? { keyScope: entry.keyScope } : {}),
          fields: entry.fields.map((field) => ({
            field: field.field,
            hashField: field.hashField ?? null,
            ...(field.requireKeyedHash ? { requireKeyedHash: true } : {}),
          })),
        },
      })
    }
  }

  return Array.from(byEntityId.values(), ({ map }) => map)
}

function ensureLazyHandler<T extends (...args: any[]) => any>(
  loaded: unknown,
  kind: 'subscriber' | 'worker',
  id: string
): T {
  const handler = typeof loaded === 'function'
    ? loaded
    : loaded && typeof loaded === 'object' && 'default' in loaded
      ? (loaded as Record<string, unknown>).default
      : null
  if (typeof handler !== 'function') {
    throw new Error(`[registry] Invalid ${kind} module "${id}" (missing default export handler)`)
  }
  return handler as T
}

export function createLazyModuleSubscriber(
  loadModule: () => Promise<unknown>,
  id: string
): ModuleSubscriberHandler {
  let handlerPromise: Promise<ModuleSubscriberHandler> | null = null
  return async (payload, ctx) => {
    handlerPromise ??= loadModule().then((loaded) =>
      ensureLazyHandler<ModuleSubscriberHandler>(loaded, 'subscriber', id)
    )
    const handler = await handlerPromise
    return handler(payload, ctx)
  }
}

export function createLazyModuleWorker(
  loadModule: () => Promise<unknown>,
  id: string
): ModuleWorkerHandler {
  let handlerPromise: Promise<ModuleWorkerHandler> | null = null
  return async (job, ctx) => {
    handlerPromise ??= loadModule().then((loaded) =>
      ensureLazyHandler<ModuleWorkerHandler>(loaded, 'worker', id)
    )
    const handler = await handlerPromise
    return handler(job, ctx)
  }
}

/**
 * Resolves a worker's `metadata.onJobAbandoned` on first use.
 *
 * The generator serializes worker metadata as literals, so a function declared there cannot be
 * emitted inline the way `concurrency` or `lockDuration` are. It is emitted as this thunk instead —
 * the same lazy-import treatment the handler already gets — and only for workers whose metadata
 * declares the callback, so no other queue acquires one (and with it, a sweep) by accident.
 */
export function createLazyModuleWorkerAbandonHook(
  loadModule: () => Promise<unknown>,
  id: string
): (payload: unknown, info: { jobId: string | null; reason: string }) => Promise<void> {
  let hookPromise: Promise<((payload: unknown, info: { jobId: string | null; reason: string }) => unknown) | null> | null = null
  return async (payload, info) => {
    hookPromise ??= loadModule().then((loaded) => {
      const metadata = (loaded as { metadata?: { onJobAbandoned?: unknown } } | null)?.metadata
      return typeof metadata?.onJobAbandoned === 'function'
        ? (metadata.onJobAbandoned as (payload: unknown, info: { jobId: string | null; reason: string }) => unknown)
        : null
    })
    const hook = await hookPromise
    if (!hook) {
      throw new Error(`[registry] Worker "${id}" was registered with an abandoned-job hook but its metadata no longer declares one`)
    }
    await hook(payload, info)
  }
}

/**
 * Resolves a worker's `metadata.concurrency` at worker startup.
 *
 * The generator serializes literal worker metadata into the registry, so a worker whose
 * `metadata.concurrency` reads `process.env` or calls a helper function gets this lazy
 * resolver alongside the static fallback `concurrency`. Emitted only for workers with
 * dynamic concurrency so static workers avoid eagerly importing their module at startup.
 */
export function createLazyModuleWorkerConcurrencyResolver(
  loadModule: () => Promise<unknown>,
): () => Promise<number | undefined> {
  let concurrencyPromise: Promise<number | undefined> | null = null
  return () => {
    concurrencyPromise ??= loadModule()
      .then((loaded) => {
        const metadata = (loaded as { metadata?: { concurrency?: unknown } } | null)?.metadata
        const value = metadata?.concurrency
        if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
        const floored = Math.floor(value)
        return floored > 0 ? floored : undefined
      })
      .catch((error) => {
        concurrencyPromise = null
        throw error
      })
    return concurrencyPromise
  }
}
