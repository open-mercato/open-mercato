import { z } from 'zod'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  EVENT_TRANSPORT_CONTRACT_VERSION,
  EventTransportError,
  isEventTransportError,
  type BrowserEventTransportDiagnostics,
  type BrowserEventTransportSelection,
  type EventTransportDefinition,
  type EventTransportManifest,
  type EventTransportPackageMetadata,
  type EventTransportRegistration,
  type EventTransportRuntime,
  type EventTransportState,
} from './types'

const logger = createLogger('events').child({ component: 'event-transport' })

const DEFAULT_TIMEOUT_MS = 10_000
const TIMER_LIMIT_MS = 2_147_483_647

const packageNameSchema = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/)
const packageVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
const providerIdSchema = z.string().min(1).max(214).regex(/^(?:@?[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/)
const namespaceSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)

const packageMetadataSchema = z.object({
  name: packageNameSchema,
  version: packageVersionSchema,
  openMercato: z.object({
    eventTransport: z.object({
      contractVersion: z.literal(EVENT_TRANSPORT_CONTRACT_VERSION),
      id: providerIdSchema.optional(),
      edition: z.enum(['oss', 'enterprise']),
    }),
  }),
})

export type EventTransportEnv = Record<string, string | undefined>

export type BrowserEventTransportStateListener = (
  state: EventTransportState,
  diagnostics: BrowserEventTransportDiagnostics,
) => void

export const DEFAULT_POSTGRES_EVENT_TRANSPORT_ID = 'open-mercato/postgres'
export const DEFAULT_POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME = '@open-mercato/event-transport-provider-postgres'

export function isDefaultPostgresEventTransportSelector(selector: string | undefined): boolean {
  const trimmed = selector?.trim()
  if (!trimmed) return true
  return trimmed === DEFAULT_POSTGRES_EVENT_TRANSPORT_ID
    || trimmed === DEFAULT_POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME
}

type RegisteredEventTransport = {
  registration: EventTransportRegistration
  metadata: EventTransportPackageMetadata
  providerId: string
}

type InitializedEventTransportRuntime = {
  selection: BrowserEventTransportSelection
  providerId: string
  packageName: string | null
  runtime: EventTransportRuntime | null
}

type EventTransportHostState = {
  loadManifest?: () => Promise<EventTransportManifest>
  manifestPromise?: Promise<void>
  registrationsById: Map<string, RegisteredEventTransport>
  registrationsByPackage: Map<string, RegisteredEventTransport>
  initialization?: {
    key: string
    promise: Promise<InitializedEventTransportRuntime>
  }
  resolved: InitializedEventTransportRuntime | null
  postgresRuntime: EventTransportRuntime | null
  postgresInitPromise: Promise<EventTransportRuntime> | null
  initFailed: {
    key: string
    providerId: string
    reasonCode: string
  } | null
  subscriptionState: EventTransportState
  subscriptionReasonCode?: string
  subscriptionActive: boolean
  stateListeners: Set<BrowserEventTransportStateListener>
  beforeCloseHooks: Set<() => Promise<void> | void>
  closing?: Promise<void>
  closeGeneration: number
}

const HOST_KEY = Symbol.for('@open-mercato/events/event-transport-runtime/v1')
const processScope = globalThis as typeof globalThis & { [HOST_KEY]?: EventTransportHostState }

function getHost(): EventTransportHostState {
  processScope[HOST_KEY] ??= {
    registrationsById: new Map(),
    registrationsByPackage: new Map(),
    resolved: null,
    postgresRuntime: null,
    postgresInitPromise: null,
    initFailed: null,
    subscriptionState: 'unavailable',
    subscriptionActive: false,
    stateListeners: new Set(),
    beforeCloseHooks: new Set(),
    closeGeneration: 0,
  }
  if (typeof processScope[HOST_KEY].closeGeneration !== 'number') {
    processScope[HOST_KEY].closeGeneration = 0
  }
  return processScope[HOST_KEY]
}

export function defineEventTransportRegistration(
  registration: EventTransportRegistration,
): EventTransportRegistration {
  return registration
}

export function validateEventTransportRegistrations(
  registrations: readonly EventTransportRegistration[],
): readonly EventTransportRegistration[] {
  if (!Array.isArray(registrations)) {
    throw new EventTransportError('invalid_registration')
  }
  const seenIds = new Set<string>()
  const seenPackages = new Set<string>()
  for (const entry of registrations) {
    if (!entry || typeof entry.load !== 'function') {
      throw new EventTransportError('invalid_registration')
    }
    if (entry.settings !== undefined && typeof entry.settings !== 'function') {
      throw new EventTransportError('invalid_registration')
    }
    const parsed = packageMetadataSchema.safeParse(entry.packageMetadata)
    if (!parsed.success) {
      throw new EventTransportError('invalid_registration')
    }
    const metadata = parsed.data
    const providerId = metadata.openMercato.eventTransport.id ?? metadata.name
    if (seenIds.has(providerId) || seenPackages.has(metadata.name)) {
      throw new EventTransportError('invalid_registration', undefined, {
        providerId,
        packageName: metadata.name,
      })
    }
    seenIds.add(providerId)
    seenPackages.add(metadata.name)
  }
  return registrations
}

function indexRegistrations(registrations: readonly EventTransportRegistration[]): void {
  const host = getHost()
  validateEventTransportRegistrations(registrations)
  host.registrationsById.clear()
  host.registrationsByPackage.clear()
  for (const registration of registrations) {
    const metadata = packageMetadataSchema.parse(registration.packageMetadata)
    const providerId = metadata.openMercato.eventTransport.id ?? metadata.name
    const entry: RegisteredEventTransport = { registration, metadata, providerId }
    host.registrationsById.set(providerId, entry)
    host.registrationsByPackage.set(metadata.name, entry)
  }
}

export function resolveBrowserEventTransportSelection(
  env: EventTransportEnv = process.env,
): BrowserEventTransportSelection {
  const raw = env.OM_BROWSER_EVENT_TRANSPORT?.trim()
  if (!raw || isDefaultPostgresEventTransportSelector(raw)) {
    return {
      mode: 'default',
      providerId: DEFAULT_POSTGRES_EVENT_TRANSPORT_ID,
    }
  }
  const parsed = providerIdSchema.safeParse(raw)
  if (!parsed.success) {
    throw new EventTransportError(
      'invalid_configuration',
      '[internal] OM_BROWSER_EVENT_TRANSPORT must be a valid provider id or registered package name.',
    )
  }
  return {
    mode: 'explicit',
    selector: parsed.data,
  }
}

export function isExplicitBrowserEventTransportSelected(
  env: EventTransportEnv = process.env,
): boolean {
  const raw = env.OM_BROWSER_EVENT_TRANSPORT?.trim()
  if (!raw) return false
  return !isDefaultPostgresEventTransportSelector(raw)
}

export function setEventTransportManifestLoader(
  loader: () => Promise<EventTransportManifest>,
): void {
  const host = getHost()
  if (!host.initialization) {
    host.loadManifest = loader
  }
}

export function setEventTransportRegistrations(
  registrations: readonly EventTransportRegistration[],
): void {
  indexRegistrations(registrations)
}

function resolveContextKey(env: EventTransportEnv, selection: BrowserEventTransportSelection): string {
  return JSON.stringify([
    selection.mode,
    selection.mode === 'explicit' ? selection.selector : selection.providerId,
    parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false),
  ])
}

function isPermanentEventTransportInitError(error: unknown): boolean {
  if (!isEventTransportError(error)) return false
  return error.code === 'invalid_configuration'
    || error.code === 'invalid_registration'
    || error.code === 'not_registered'
    || error.code === 'incompatible_provider'
    || error.code === 'enterprise_required'
}

function closeLateTransportInstance(instance: unknown): Promise<void> | void {
  const closeable = instance as Partial<EventTransportRuntime> | null | undefined
  if (typeof closeable?.close === 'function') {
    return closeable.close()
  }
}

async function withDeadline<Value>(
  operation: (signal: AbortSignal) => Value | Promise<Value>,
  timeoutMs: number,
  errorCode: 'load_failed' | 'unavailable' | 'timeout',
  context?: { providerId?: string; packageName?: string },
  onLateResolve?: (value: Value) => void | Promise<void>,
): Promise<Value> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const opPromise = Promise.resolve().then(() => operation(controller.signal))
  if (onLateResolve) {
    opPromise.then(
      (value) => {
        if (!settled) return
        void Promise.resolve(onLateResolve(value)).catch(() => undefined)
      },
      () => undefined,
    )
  }
  try {
    return await Promise.race([
      opPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          settled = true
          controller.abort()
          reject(new EventTransportError('timeout', undefined, context))
        }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
  } catch (error) {
    settled = true
    if (isEventTransportError(error)) throw error
    throw new EventTransportError(
      controller.signal.aborted ? 'timeout' : errorCode,
      undefined,
      { ...context, cause: error },
    )
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function validateLoadedDefinition(
  loaded: unknown,
  entry: RegisteredEventTransport,
): EventTransportDefinition {
  const context = { providerId: entry.providerId, packageName: entry.metadata.name }
  if (!loaded || typeof loaded !== 'object') {
    throw new EventTransportError('incompatible_provider', undefined, context)
  }
  const def = loaded as Partial<EventTransportDefinition>
  if (
    def.contractVersion !== EVENT_TRANSPORT_CONTRACT_VERSION
    || def.id !== entry.providerId
    || def.packageName !== entry.metadata.name
    || def.packageVersion !== entry.metadata.version
    || def.edition !== entry.metadata.openMercato.eventTransport.edition
    || typeof def.createTransport !== 'function'
  ) {
    throw new EventTransportError('incompatible_provider', undefined, context)
  }
  return def as EventTransportDefinition
}

function validateTransportRuntime(
  instance: unknown,
  entry: RegisteredEventTransport,
): EventTransportRuntime {
  const context = { providerId: entry.providerId, packageName: entry.metadata.name }
  if (!instance || typeof instance !== 'object') {
    throw new EventTransportError('incompatible_provider', undefined, context)
  }
  const runtime = instance as Partial<EventTransportRuntime>
  const parsedNamespace = namespaceSchema.safeParse(runtime.namespace)
  if (
    runtime.id !== entry.providerId
    || !parsedNamespace.success
    || typeof runtime.publish !== 'function'
    || typeof runtime.subscribe !== 'function'
    || typeof runtime.healthcheck !== 'function'
    || typeof runtime.close !== 'function'
  ) {
    throw new EventTransportError(
      !parsedNamespace.success ? 'invalid_configuration' : 'incompatible_provider',
      !parsedNamespace.success
        ? `[internal] Browser event transport "${entry.providerId}" requires a nonempty deployment namespace.`
        : undefined,
      context,
    )
  }
  return runtime as EventTransportRuntime
}

function findRegisteredProvider(selector: string): RegisteredEventTransport | null {
  const host = getHost()
  return host.registrationsById.get(selector) ?? host.registrationsByPackage.get(selector) ?? null
}

function notifyStateListeners(): void {
  const host = getHost()
  const diagnostics = getBrowserEventTransportDiagnostics()
  for (const listener of Array.from(host.stateListeners)) {
    try {
      listener(diagnostics.state, diagnostics)
    } catch {
      const message = 'Browser event transport state listener error'
      const code = 'events.browser_transport_state_listener_failed'
      logger.warn(message, {
        providerId: diagnostics.providerId,
        lane: diagnostics.lane,
        state: diagnostics.state,
        code,
      })
      reportTelemetryError(new Error(message), { module: 'events', code })
    }
  }
}

export function reportBrowserEventTransportSubscriptionState(
  state: EventTransportState,
  reasonCode?: string,
): void {
  const host = getHost()
  const changed = host.subscriptionState !== state || host.subscriptionReasonCode !== reasonCode
  host.subscriptionActive = true
  host.subscriptionState = state
  host.subscriptionReasonCode = reasonCode
  if (changed) {
    const diagnostics = getBrowserEventTransportDiagnostics()
    logger.info('Browser event transport state changed', {
      providerId: diagnostics.providerId,
      lane: diagnostics.lane,
      state: diagnostics.state,
      ...(diagnostics.reasonCode ? { reasonCode: diagnostics.reasonCode } : {}),
    })
    notifyStateListeners()
  }
}

export function clearBrowserEventTransportSubscriptionState(): void {
  const host = getHost()
  host.subscriptionActive = false
  host.subscriptionState = 'unavailable'
  host.subscriptionReasonCode = undefined
}

async function ensureTransportManifest(timeoutMs: number): Promise<void> {
  const host = getHost()
  if (host.registrationsById.size > 0 || !host.loadManifest) return
  if (!host.manifestPromise) {
    const manifestPromise = withDeadline(host.loadManifest, timeoutMs, 'load_failed')
      .then((manifest) => {
        if (!manifest || !Array.isArray(manifest.eventTransportProviders)) {
          throw new EventTransportError('invalid_registration')
        }
        indexRegistrations(manifest.eventTransportProviders)
      })
      .catch((error) => {
        if (host.manifestPromise === manifestPromise) {
          host.manifestPromise = undefined
        }
        throw error
      })
    host.manifestPromise = manifestPromise
  }
  await host.manifestPromise
}

async function bootstrapEventTransports(
  selection: BrowserEventTransportSelection,
  registrations: readonly EventTransportRegistration[] | undefined,
  env: EventTransportEnv,
  timeoutMs: number,
  enterpriseEnabled: boolean,
  key: string,
): Promise<InitializedEventTransportRuntime> {
  const host = getHost()
  const generation = host.closeGeneration
  try {
    if (registrations !== undefined) {
      indexRegistrations(registrations)
    } else {
      await ensureTransportManifest(timeoutMs)
    }

    if (selection.mode === 'default') {
      const postgresEntry = findRegisteredProvider(DEFAULT_POSTGRES_EVENT_TRANSPORT_ID)
        ?? findRegisteredProvider(DEFAULT_POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME)
      if (postgresEntry) await resolvePostgresEventTransport({ env, timeoutMs })
      if (host.closeGeneration !== generation || host.closing) {
        throw new EventTransportError('unavailable', '[internal] Browser event transport runtime closed during initialization.')
      }
      const resolved: InitializedEventTransportRuntime = {
        selection,
        providerId: DEFAULT_POSTGRES_EVENT_TRANSPORT_ID,
        packageName: postgresEntry?.metadata.name ?? DEFAULT_POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME,
        runtime: null,
      }
      host.resolved = resolved
      host.initFailed = null
      return resolved
    }

    const entry = findRegisteredProvider(selection.selector)
    if (!entry) {
      throw new EventTransportError('not_registered', undefined, {
        providerId: selection.selector,
      })
    }

    const context = { providerId: entry.providerId, packageName: entry.metadata.name }

    if (entry.metadata.openMercato.eventTransport.edition === 'enterprise' && !enterpriseEnabled) {
      throw new EventTransportError('enterprise_required', undefined, context)
    }

    let settings: unknown
    if (entry.registration.settings) {
      try {
        settings = entry.registration.settings()
      } catch (error) {
        throw new EventTransportError('invalid_configuration', undefined, {
          ...context,
          cause: error,
        })
      }
    }

    const loaded = await withDeadline(
      () => entry.registration.load(),
      timeoutMs,
      'load_failed',
      context,
    )
    const definition = validateLoadedDefinition(loaded, entry)

    const instance = await withDeadline(
      (signal) => definition.createTransport({ settings, env, signal }),
      timeoutMs,
      'unavailable',
      context,
      closeLateTransportInstance,
    )
    let runtime: EventTransportRuntime
    try {
      runtime = validateTransportRuntime(instance, entry)
    } catch (validationError) {
      await Promise.resolve(closeLateTransportInstance(instance)).catch(() => undefined)
      throw validationError
    }
    if (host.closeGeneration !== generation || host.closing) {
      await runtime.close().catch(() => undefined)
      throw new EventTransportError('unavailable', '[internal] Browser event transport runtime closed during initialization.', context)
    }

    const resolved: InitializedEventTransportRuntime = {
      selection,
      providerId: entry.providerId,
      packageName: entry.metadata.name,
      runtime,
    }
    host.resolved = resolved
    host.initFailed = null
    logger.info('Initialized browser event transport', {
      providerId: resolved.providerId,
      lane: 'browser',
      namespace: runtime.namespace,
    })
    return resolved
  } catch (error) {
    if (host.closeGeneration === generation && !host.closing) {
      const reasonCode = isEventTransportError(error) ? error.code : 'unavailable'
      const providerId = selection.mode === 'explicit' ? selection.selector : selection.providerId
      host.initFailed = { key, providerId, reasonCode }
      host.subscriptionState = 'unavailable'
      host.subscriptionReasonCode = reasonCode
      try {
        getTelemetryRuntime()?.reportError(error, {
          module: 'events',
          code: 'events.browser_transport_init_failed',
        })
      } catch {
        // ignore telemetry failures during bootstrap
      }
      notifyStateListeners()
    }
    throw error
  }
}

export function initializeEventTransports(
  registrations?: readonly EventTransportRegistration[],
  options: { env?: EventTransportEnv; timeoutMs?: number } = {},
): Promise<void> {
  const host = getHost()
  const env = options.env ?? process.env
  if (host.closing) {
    return Promise.reject(
      new EventTransportError('invalid_configuration', '[internal] Browser event transport runtime is closing.'),
    )
  }

  let selection: BrowserEventTransportSelection
  try {
    selection = resolveBrowserEventTransportSelection(env)
  } catch (error) {
    const reasonCode = isEventTransportError(error) ? error.code : 'invalid_configuration'
    host.initFailed = {
      key: env.OM_BROWSER_EVENT_TRANSPORT?.trim() || 'invalid',
      providerId: 'invalid',
      reasonCode,
    }
    host.subscriptionState = 'unavailable'
    host.subscriptionReasonCode = reasonCode
    notifyStateListeners()
    return Promise.reject(error)
  }

  const key = resolveContextKey(env, selection)
  if (host.initialization && host.initialization.key !== key) {
    return Promise.reject(
      new EventTransportError(
        'invalid_configuration',
        '[internal] Browser event transport configuration changed after initialization.',
      ),
    )
  }

  if (!host.initialization) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TIMER_LIMIT_MS) {
      return Promise.reject(new EventTransportError('invalid_configuration'))
    }
    const enterpriseEnabled = parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
    const promise = Promise.resolve()
      .then(() => bootstrapEventTransports(selection, registrations, env, timeoutMs, enterpriseEnabled, key))
      .catch((error) => {
        // Clear cached initialization on transient failures so subsequent
        // retries (e.g. after a broker finishes starting) can recover.
        if (!isPermanentEventTransportInitError(error) && host.initialization?.promise === promise) {
          host.initialization = undefined
        }
        throw error
      })
    host.initialization = { key, promise }
  }
  return host.initialization.promise.then(() => undefined)
}

export function ensureEventTransportsInitialized(
  options: { env?: EventTransportEnv; timeoutMs?: number } = {},
): Promise<void> {
  return initializeEventTransports(undefined, options)
}

export function getActiveBrowserEventTransport(): EventTransportRuntime | null {
  return getHost().resolved?.runtime ?? null
}

export function getInitializedPostgresEventTransport(): EventTransportRuntime | null {
  return getHost().postgresRuntime ?? null
}

export async function resolvePostgresEventTransport(
  options: { env?: EventTransportEnv; timeoutMs?: number } = {},
): Promise<EventTransportRuntime> {
  const host = getHost()
  if (host.postgresRuntime) return host.postgresRuntime
  if (host.postgresInitPromise) return host.postgresInitPromise

  const generation = host.closeGeneration
  host.postgresInitPromise = (async () => {
    const env = options.env ?? process.env
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    await ensureTransportManifest(timeoutMs)
    const postgresEntry = findRegisteredProvider(DEFAULT_POSTGRES_EVENT_TRANSPORT_ID)
      ?? findRegisteredProvider(DEFAULT_POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME)
    if (postgresEntry) {
      const context = {
        providerId: postgresEntry.providerId,
        packageName: postgresEntry.metadata.name,
      }
      let settings: unknown
      if (postgresEntry.registration.settings) {
        try {
          settings = postgresEntry.registration.settings()
        } catch (error) {
          throw new EventTransportError('invalid_configuration', undefined, {
            ...context,
            cause: error,
          })
        }
      }
      const loaded = await withDeadline(
        () => postgresEntry.registration.load(),
        timeoutMs,
        'load_failed',
        context,
      )
      const definition = validateLoadedDefinition(loaded, postgresEntry)
      const instance = await withDeadline(
        (signal) => definition.createTransport({ settings, env, signal }),
        timeoutMs,
        'unavailable',
        context,
        closeLateTransportInstance,
      )
      let runtime: EventTransportRuntime
      try {
        runtime = validateTransportRuntime(instance, postgresEntry)
      } catch (validationError) {
        await Promise.resolve(closeLateTransportInstance(instance)).catch(() => undefined)
        throw validationError
      }
      if (host.closeGeneration !== generation || host.closing) {
        await runtime.close().catch(() => undefined)
        throw new EventTransportError('unavailable', '[internal] PostgreSQL event transport closed during initialization.', context)
      }
      host.postgresRuntime = runtime
      return runtime
    }
    const { createPostgresEventTransport } = await import('@open-mercato/event-transport-provider-postgres')
    const fallback = createPostgresEventTransport(undefined, env)
    if (host.closeGeneration !== generation || host.closing) {
      await fallback.close().catch(() => undefined)
      throw new EventTransportError('unavailable', '[internal] PostgreSQL event transport closed during initialization.')
    }
    host.postgresRuntime = fallback
    return fallback
  })().finally(() => {
    host.postgresInitPromise = null
  })

  return host.postgresInitPromise
}

export function getBrowserEventTransportDiagnostics(
  env: EventTransportEnv = process.env,
): BrowserEventTransportDiagnostics {
  const host = getHost()
  if (!isExplicitBrowserEventTransportSelected(env)) {
    return {
      mode: 'default',
      providerId: 'open-mercato/postgres',
      lane: 'browser',
      state: 'ready',
    }
  }
  if (host.initFailed) {
    return {
      mode: 'explicit',
      providerId: host.initFailed.providerId,
      lane: 'browser',
      state: 'unavailable',
      reasonCode: host.initFailed.reasonCode,
    }
  }
  if (!host.resolved?.runtime) {
    let providerId = env.OM_BROWSER_EVENT_TRANSPORT?.trim() || 'unknown'
    try {
      const selection = resolveBrowserEventTransportSelection(env)
      providerId = selection.mode === 'explicit' ? selection.selector : selection.providerId
    } catch {
      return {
        mode: 'explicit',
        providerId: 'invalid',
        lane: 'browser',
        state: 'unavailable',
        reasonCode: 'invalid_configuration',
      }
    }
    return {
      mode: 'explicit',
      providerId,
      lane: 'browser',
      state: 'unavailable',
      reasonCode: 'not_initialized',
    }
  }
  const state: EventTransportState = host.subscriptionActive ? host.subscriptionState : 'unavailable'
  return {
    mode: 'explicit',
    providerId: host.resolved.providerId,
    lane: 'browser',
    state,
    ...(state === 'unavailable' && host.subscriptionReasonCode
      ? { reasonCode: host.subscriptionReasonCode }
      : {}),
  }
}

export function getBrowserEventTransportState(env: EventTransportEnv = process.env): EventTransportState {
  return getBrowserEventTransportDiagnostics(env).state
}

export function isBrowserEventTransportUnavailable(env: EventTransportEnv = process.env): boolean {
  return getBrowserEventTransportState(env) !== 'ready'
}

export function onBrowserEventTransportStateChange(
  listener: BrowserEventTransportStateListener,
): () => void {
  const host = getHost()
  host.stateListeners.add(listener)
  return () => {
    host.stateListeners.delete(listener)
  }
}

export function registerEventTransportBeforeCloseHook(
  hook: () => Promise<void> | void,
): () => void {
  const host = getHost()
  host.beforeCloseHooks.add(hook)
  return () => {
    host.beforeCloseHooks.delete(hook)
  }
}

export function closeEventTransports(): Promise<void> {
  const host = getHost()
  host.closing ??= (async () => {
    host.closeGeneration += 1
    for (const hook of Array.from(host.beforeCloseHooks)) {
      try {
        await hook()
      } catch {
        const message = 'Browser event transport before-close hook failed'
        const code = 'events.browser_transport_before_close_failed'
        logger.warn(message, { lane: 'browser', code })
        reportTelemetryError(new Error(message), { module: 'events', code })
      }
    }
    const initPromise = host.initialization?.promise
    const initializedEntry = initPromise ? await initPromise.catch(() => null) : null
    const runtime = host.resolved?.runtime ?? initializedEntry?.runtime ?? null
    const postgresRuntime = host.postgresRuntime ?? await host.postgresInitPromise?.catch(() => null)
    if (runtime) {
      try {
        await runtime.close()
      } catch {
        const message = 'Failed to close browser event transport'
        const code = 'events.browser_transport_close_failed'
        logger.warn(message, {
          providerId: host.resolved?.providerId ?? initializedEntry?.providerId,
          lane: 'browser',
          code,
        })
        reportTelemetryError(new Error(message), { module: 'events', code })
      }
    }
    if (postgresRuntime && postgresRuntime !== runtime) {
      try {
        await postgresRuntime.close()
      } catch {
        const message = 'Failed to close PostgreSQL event transport'
        const code = 'events.postgres_transport_close_failed'
        logger.warn(message, {
          providerId: DEFAULT_POSTGRES_EVENT_TRANSPORT_ID,
          lane: 'private',
          code,
        })
        reportTelemetryError(new Error(message), { module: 'events', code })
      }
    }
    host.resolved = null
    host.postgresRuntime = null
    host.postgresInitPromise = null
    host.initialization = undefined
    host.manifestPromise = undefined
    host.initFailed = null
    host.subscriptionActive = false
    host.subscriptionState = 'unavailable'
    host.subscriptionReasonCode = undefined
  })()
  return host.closing.finally(() => {
    host.closing = undefined
  })
}

export async function resetEventTransportRuntimeForTests(): Promise<void> {
  const host = getHost()
  await closeEventTransports()
  host.loadManifest = undefined
  host.registrationsById.clear()
  host.registrationsByPackage.clear()
  host.stateListeners.clear()
  host.initFailed = null
  host.subscriptionActive = false
  host.subscriptionState = 'unavailable'
  host.subscriptionReasonCode = undefined
}
