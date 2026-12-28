import { z } from 'zod'
import { resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import { isExternalQueueSelected } from '@open-mercato/queue/driver-runtime'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { schedulerExecutionBacklogSchema } from './health.js'
import {
  SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
  SchedulerTriggerProviderError,
  isSchedulerTriggerProviderError,
  type SchedulerActiveClockCallbacks,
  type SchedulerTriggerExecutionBaseline,
  type SchedulerTriggerHealthSnapshot,
  type SchedulerTriggerProvider,
  type SchedulerTriggerProviderCapabilities,
  type SchedulerTriggerProviderDefinition,
  type SchedulerTriggerProviderManifest,
  type SchedulerTriggerProviderPackageMetadata,
  type SchedulerTriggerProviderRegistration,
  type SchedulerTriggerSelection,
  type SchedulerTriggerStatusResponse,
} from './types.js'

const logger = createLogger('scheduler').child({ component: 'trigger-provider' })

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_HEALTH_TIMEOUT_MS = 3_000
const DEFAULT_HEALTH_CACHE_TTL_MS = 5_000
const TIMER_LIMIT_MS = 2_147_483_647
const TRANSIENT_PROVIDER_ERROR_CODES = new Set(['timeout', 'unavailable', 'load_failed'])

function isTransientProviderFailure(error: unknown): boolean {
  if (!isSchedulerTriggerProviderError(error)) return true
  return TRANSIENT_PROVIDER_ERROR_CODES.has(error.code)
}

const packageNameSchema = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/)
const packageVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
const providerIdSchema = z.string().min(1).max(128).regex(/^(?:@?[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/)
const reasonCodeSchema = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9_.-]*$/)

const packageMetadataSchema = z.object({
  name: packageNameSchema,
  version: packageVersionSchema,
  openMercato: z.object({
    schedulerTriggerProvider: z.object({
      contractVersion: z.literal(SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION),
      id: providerIdSchema,
      edition: z.enum(['oss', 'enterprise']),
    }),
  }),
})

const capabilitiesSchema = z.object({
  activeClock: z.boolean(),
  requiredExecutionBaseline: z.enum(['async', 'local']),
  executionTransport: z.enum(['baseline-only', 'routed-queue']).optional(),
  supportsNativeInspection: z.boolean().optional(),
  supportsExecutionHistory: z.boolean().optional(),
})

const healthSnapshotSchema = z.object({
  state: z.enum(['healthy', 'degraded', 'unknown']),
  observedAt: z.string().datetime({ offset: true }).nullable(),
  reasonCode: reasonCodeSchema.optional(),
  attentionRequiredCount: z.number().int().min(0).optional(),
  executionBacklog: schedulerExecutionBacklogSchema.optional(),
})

export type SchedulerTriggerEnv = Record<string, string | undefined>

type RegisteredTriggerProvider = {
  registration: SchedulerTriggerProviderRegistration
  metadata: SchedulerTriggerProviderPackageMetadata
}

type InitializedProviderRuntime = {
  selection: SchedulerTriggerSelection
  provider: SchedulerTriggerProvider | null
  metadata: SchedulerTriggerProviderPackageMetadata | null
  capabilities: Readonly<SchedulerTriggerProviderCapabilities>
}

type CachedHealthEntry = {
  key: string
  expiresAt: number
  response: SchedulerTriggerStatusResponse
  attentionRequiredCount?: number
}

type SchedulerTriggerHostState = {
  loadManifest?: () => Promise<SchedulerTriggerProviderManifest>
  registrationsById: Map<string, RegisteredTriggerProvider>
  registrationsByPackage: Map<string, RegisteredTriggerProvider>
  initialization?: {
    key: string
    promise: Promise<InitializedProviderRuntime>
    timeoutMs: number
  }
  resolved: InitializedProviderRuntime | null
  defaultProviders: Map<SchedulerTriggerExecutionBaseline, Promise<SchedulerTriggerProvider | null>>
  resolvedDefaultProviders: Map<SchedulerTriggerExecutionBaseline, SchedulerTriggerProvider | null>
  healthCache?: CachedHealthEntry
  healthOverride?: (() => Promise<SchedulerTriggerHealthSnapshot> | SchedulerTriggerHealthSnapshot) | null
  closing?: Promise<void>
}

const HOST_KEY = Symbol.for('@open-mercato/scheduler/trigger-provider-runtime/v1')
const processScope = globalThis as typeof globalThis & { [HOST_KEY]?: SchedulerTriggerHostState }

function getHost(): SchedulerTriggerHostState {
  processScope[HOST_KEY] ??= {
    registrationsById: new Map(),
    registrationsByPackage: new Map(),
    resolved: null,
    defaultProviders: new Map(),
    resolvedDefaultProviders: new Map(),
  }
  return processScope[HOST_KEY]
}

export function defineSchedulerTriggerProviderRegistration(
  registration: SchedulerTriggerProviderRegistration,
): SchedulerTriggerProviderRegistration {
  return registration
}

export function validateSchedulerTriggerProviderRegistrations(
  registrations: readonly SchedulerTriggerProviderRegistration[],
): readonly SchedulerTriggerProviderRegistration[] {
  if (!Array.isArray(registrations)) {
    throw new SchedulerTriggerProviderError('invalid_registration')
  }
  const seenIds = new Set<string>()
  const seenPackages = new Set<string>()
  for (const entry of registrations) {
    if (!entry || typeof entry.load !== 'function') {
      throw new SchedulerTriggerProviderError('invalid_registration')
    }
    if (entry.settings !== undefined && typeof entry.settings !== 'function') {
      throw new SchedulerTriggerProviderError('invalid_registration')
    }
    const parsed = packageMetadataSchema.safeParse(entry.packageMetadata)
    if (!parsed.success) {
      throw new SchedulerTriggerProviderError('invalid_registration')
    }
    const metadata = parsed.data
    const providerId = metadata.openMercato.schedulerTriggerProvider.id
    if (seenIds.has(providerId) || seenPackages.has(metadata.name)) {
      throw new SchedulerTriggerProviderError('invalid_registration', undefined, {
        providerId,
        packageName: metadata.name,
      })
    }
    seenIds.add(providerId)
    seenPackages.add(metadata.name)
  }
  return registrations
}

function indexRegistrations(registrations: readonly SchedulerTriggerProviderRegistration[]): void {
  const host = getHost()
  validateSchedulerTriggerProviderRegistrations(registrations)
  host.registrationsById.clear()
  host.registrationsByPackage.clear()
  for (const registration of registrations) {
    const metadata = packageMetadataSchema.parse(registration.packageMetadata)
    const entry: RegisteredTriggerProvider = { registration, metadata }
    host.registrationsById.set(metadata.openMercato.schedulerTriggerProvider.id, entry)
    host.registrationsByPackage.set(metadata.name, entry)
  }
}

export function resolveSchedulerTriggerSelection(
  env: SchedulerTriggerEnv = process.env,
): SchedulerTriggerSelection {
  const rawBaseline = resolveQueueStrategySetting(env as NodeJS.ProcessEnv)
  const queueBaseline: SchedulerTriggerExecutionBaseline = rawBaseline === 'async' ? 'async' : 'local'
  const raw = env.OM_SCHEDULER_TRIGGER_PROVIDER?.trim()
  if (!raw) {
    return {
      mode: 'default',
      providerId: queueBaseline === 'async' ? 'open-mercato/bullmq' : 'open-mercato/local',
      queueBaseline,
    }
  }
  const parsed = providerIdSchema.safeParse(raw)
  if (!parsed.success) {
    throw new SchedulerTriggerProviderError(
      'invalid_configuration',
      '[internal] OM_SCHEDULER_TRIGGER_PROVIDER must be a valid provider id or registered package name.',
    )
  }
  return {
    mode: 'explicit',
    providerId: parsed.data,
    queueBaseline,
  }
}

export function setSchedulerTriggerProviderManifestLoader(
  loader: () => Promise<SchedulerTriggerProviderManifest>,
): void {
  const host = getHost()
  if (!host.initialization) {
    host.loadManifest = loader
  }
}

export function setSchedulerTriggerProviderRegistrations(
  registrations: readonly SchedulerTriggerProviderRegistration[],
): void {
  indexRegistrations(registrations)
}

function isSchedulerExecutionExternallySelected(env: SchedulerTriggerEnv): boolean {
  return isExternalQueueSelected('scheduler-execution', env)
}

function resolveContextKey(env: SchedulerTriggerEnv, selection: SchedulerTriggerSelection): string {
  let externalExecution = false
  try {
    externalExecution = isSchedulerExecutionExternallySelected(env)
  } catch {
    externalExecution = false
  }
  return JSON.stringify([
    selection.mode,
    selection.providerId,
    selection.queueBaseline,
    externalExecution,
    parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false),
  ])
}

async function withDeadline<Value>(
  operation: (signal: AbortSignal) => Value | Promise<Value>,
  timeoutMs: number,
  errorCode: 'load_failed' | 'unavailable' | 'timeout',
  context?: { providerId?: string; packageName?: string },
): Promise<Value> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new SchedulerTriggerProviderError('timeout', undefined, context))
        }, timeoutMs)
      }),
    ])
  } catch (error) {
    if (isSchedulerTriggerProviderError(error)) throw error
    throw new SchedulerTriggerProviderError(
      controller.signal.aborted ? 'timeout' : errorCode,
      undefined,
      { ...context, cause: error },
    )
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function assertExecutionRouteCompatible(
  capabilities: SchedulerTriggerProviderCapabilities,
  selection: SchedulerTriggerSelection,
  context: { providerId: string; packageName: string },
  env: SchedulerTriggerEnv,
): void {
  let externalExecutionSelected = false
  try {
    externalExecutionSelected = isSchedulerExecutionExternallySelected(env)
  } catch (error) {
    throw new SchedulerTriggerProviderError('incompatible_execution_route', undefined, {
      ...context,
      cause: error,
    })
  }
  if (externalExecutionSelected) {
    if (capabilities.executionTransport !== 'routed-queue') {
      throw new SchedulerTriggerProviderError(
        'incompatible_execution_route',
        `[internal] Scheduler trigger provider "${context.providerId}" does not support externally routed "scheduler-execution" queues.`,
        context,
      )
    }
    return
  }
  if (capabilities.requiredExecutionBaseline !== selection.queueBaseline) {
    throw new SchedulerTriggerProviderError(
      'incompatible_execution_route',
      `[internal] Scheduler trigger provider "${context.providerId}" requires the "${capabilities.requiredExecutionBaseline}" execution queue baseline, but the effective baseline is "${selection.queueBaseline}".`,
      context,
    )
  }
}

function validateLoadedDefinition(
  loaded: unknown,
  metadata: SchedulerTriggerProviderPackageMetadata,
): SchedulerTriggerProviderDefinition {
  const providerId = metadata.openMercato.schedulerTriggerProvider.id
  const context = { providerId, packageName: metadata.name }
  if (!loaded || typeof loaded !== 'object') {
    throw new SchedulerTriggerProviderError('incompatible_provider', undefined, context)
  }
  const def = loaded as Partial<SchedulerTriggerProviderDefinition>
  const parsedCaps = capabilitiesSchema.safeParse(def.capabilities)
  if (
    def.contractVersion !== SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION
    || def.id !== providerId
    || def.packageVersion !== metadata.version
    || def.edition !== metadata.openMercato.schedulerTriggerProvider.edition
    || !parsedCaps.success
    || typeof def.createProvider !== 'function'
  ) {
    throw new SchedulerTriggerProviderError('incompatible_provider', undefined, context)
  }
  return def as SchedulerTriggerProviderDefinition
}

function validateProviderInstance(
  instance: unknown,
  metadata: SchedulerTriggerProviderPackageMetadata,
  capabilities: SchedulerTriggerProviderCapabilities,
): SchedulerTriggerProvider {
  const providerId = metadata.openMercato.schedulerTriggerProvider.id
  const context = { providerId, packageName: metadata.name }
  if (!instance || typeof instance !== 'object') {
    throw new SchedulerTriggerProviderError('incompatible_provider', undefined, context)
  }
  const provider = instance as Partial<SchedulerTriggerProvider>
  if (
    provider.contractVersion !== SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION
    || provider.id !== providerId
    || provider.packageVersion !== metadata.version
    || provider.edition !== metadata.openMercato.schedulerTriggerProvider.edition
    || typeof provider.reconcile !== 'function'
    || typeof provider.getNextRun !== 'function'
    || typeof provider.checkHealth !== 'function'
    || typeof provider.close !== 'function'
    || (capabilities.activeClock && typeof provider.start !== 'function')
  ) {
    throw new SchedulerTriggerProviderError('incompatible_provider', undefined, context)
  }
  return provider as SchedulerTriggerProvider
}

function findRegisteredProvider(selector: string): RegisteredTriggerProvider | null {
  const host = getHost()
  return host.registrationsById.get(selector) ?? host.registrationsByPackage.get(selector) ?? null
}

async function instantiateRegisteredProvider(
  entry: RegisteredTriggerProvider,
  options: {
    selection: SchedulerTriggerSelection
    env: SchedulerTriggerEnv
    timeoutMs: number
    enterpriseEnabled: boolean
  },
): Promise<SchedulerTriggerProvider> {
  const providerId = entry.metadata.openMercato.schedulerTriggerProvider.id
  const context = { providerId, packageName: entry.metadata.name }

  if (entry.metadata.openMercato.schedulerTriggerProvider.edition === 'enterprise' && !options.enterpriseEnabled) {
    throw new SchedulerTriggerProviderError('enterprise_required', undefined, context)
  }

  let settings: unknown
  if (entry.registration.settings) {
    try {
      settings = entry.registration.settings()
    } catch (error) {
      throw new SchedulerTriggerProviderError('invalid_configuration', undefined, {
        ...context,
        cause: error,
      })
    }
  }

  const loaded = await withDeadline(
    () => entry.registration.load(),
    options.timeoutMs,
    'load_failed',
    context,
  )
  const definition = validateLoadedDefinition(loaded, entry.metadata)
  assertExecutionRouteCompatible(definition.capabilities, options.selection, context, options.env)

  const instance = await withDeadline(
    (signal) => definition.createProvider({ settings, env: options.env, signal }),
    options.timeoutMs,
    'unavailable',
    context,
  )
  return validateProviderInstance(instance, entry.metadata, definition.capabilities)
}

async function bootstrapTriggerProviders(
  selection: SchedulerTriggerSelection,
  registrations: readonly SchedulerTriggerProviderRegistration[] | undefined,
  env: SchedulerTriggerEnv,
  timeoutMs: number,
  enterpriseEnabled: boolean,
): Promise<InitializedProviderRuntime> {
  const host = getHost()
  if (registrations !== undefined) {
    indexRegistrations(registrations)
  } else if (host.registrationsById.size === 0 && host.loadManifest) {
    const manifest = await withDeadline(host.loadManifest, timeoutMs, 'load_failed')
    if (!manifest || !Array.isArray(manifest.schedulerProviders)) {
      throw new SchedulerTriggerProviderError('invalid_registration')
    }
    indexRegistrations(manifest.schedulerProviders)
  }

  if (selection.mode === 'default') {
    let externalExecutionSelected = false
    try {
      externalExecutionSelected = isSchedulerExecutionExternallySelected(env)
    } catch (error) {
      throw new SchedulerTriggerProviderError('incompatible_execution_route', undefined, {
        providerId: selection.providerId,
        cause: error,
      })
    }
    if (externalExecutionSelected) {
      throw new SchedulerTriggerProviderError(
        'incompatible_execution_route',
        `[internal] Routing "scheduler-execution" to an external queue driver requires an explicit occurrence-fenced trigger provider (such as "open-mercato/postgres") via OM_SCHEDULER_TRIGGER_PROVIDER.`,
        { providerId: selection.providerId },
      )
    }
    const capabilities: SchedulerTriggerProviderCapabilities = {
      activeClock: selection.queueBaseline === 'local',
      requiredExecutionBaseline: selection.queueBaseline,
      executionTransport: 'baseline-only',
      supportsNativeInspection: selection.queueBaseline === 'async',
      supportsExecutionHistory: selection.queueBaseline === 'async',
    }
    const resolved: InitializedProviderRuntime = {
      selection,
      provider: null,
      metadata: null,
      capabilities: Object.freeze(capabilities),
    }
    host.resolved = resolved
    return resolved
  }

  const entry = findRegisteredProvider(selection.providerId)
  if (!entry) {
    throw new SchedulerTriggerProviderError('not_registered', undefined, {
      providerId: selection.providerId,
    })
  }

  const provider = await instantiateRegisteredProvider(entry, {
    selection,
    env,
    timeoutMs,
    enterpriseEnabled,
  })
  const canonicalSelection: SchedulerTriggerSelection = {
    mode: 'explicit',
    providerId: entry.metadata.openMercato.schedulerTriggerProvider.id,
    queueBaseline: selection.queueBaseline,
  }
  const resolved: InitializedProviderRuntime = {
    selection: canonicalSelection,
    provider,
    metadata: entry.metadata,
    capabilities: Object.freeze({ ...provider.capabilities }),
  }
  host.resolved = resolved
  logger.info('Initialized scheduler trigger provider', {
    providerId: provider.id,
    packageName: entry.metadata.name,
    activeClock: provider.capabilities.activeClock,
    executionBaseline: canonicalSelection.queueBaseline,
  })
  return resolved
}

export function initializeSchedulerTriggerProviders(
  registrations?: readonly SchedulerTriggerProviderRegistration[],
  options: { env?: SchedulerTriggerEnv; timeoutMs?: number } = {},
): Promise<void> {
  const host = getHost()
  const env = options.env ?? process.env
  const selection = resolveSchedulerTriggerSelection(env)
  const key = resolveContextKey(env, selection)
  if (host.closing) {
    return Promise.reject(new SchedulerTriggerProviderError('invalid_configuration', '[internal] Scheduler trigger provider runtime is closing.'))
  }
  if (host.initialization && host.initialization.key !== key) {
    return Promise.reject(
      new SchedulerTriggerProviderError(
        'invalid_configuration',
        '[internal] Scheduler trigger provider configuration changed after initialization.',
      ),
    )
  }
  if (!host.initialization) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TIMER_LIMIT_MS) {
      return Promise.reject(new SchedulerTriggerProviderError('invalid_configuration'))
    }
    const enterpriseEnabled = parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
    const promise = Promise.resolve()
      .then(() => bootstrapTriggerProviders(selection, registrations, env, timeoutMs, enterpriseEnabled))
      .catch((error: unknown) => {
        if (host.initialization?.promise === promise && isTransientProviderFailure(error)) {
          host.initialization = undefined
        }
        throw error
      })
    host.initialization = { key, promise, timeoutMs }
  }
  return host.initialization.promise.then(() => undefined)
}

export function ensureSchedulerTriggerProvidersInitialized(
  options: { env?: SchedulerTriggerEnv; timeoutMs?: number } = {},
): Promise<void> {
  return initializeSchedulerTriggerProviders(undefined, options)
}

export function getActiveSchedulerTriggerProvider(): SchedulerTriggerProvider | null {
  return getHost().resolved?.provider ?? null
}

export function getInitializedSchedulerTriggerRuntime(): Readonly<InitializedProviderRuntime> | null {
  return getHost().resolved
}

/**
 * Resolves the registered default trigger provider for the active execution
 * queue baseline (`open-mercato/local` for `local`, `open-mercato/bullmq` for
 * `async`), or returns the explicitly selected provider when one is active.
 */
export async function resolveSchedulerTriggerProviderForOperations(
  options: { env?: SchedulerTriggerEnv } = {},
): Promise<SchedulerTriggerProvider | null> {
  const env = options.env ?? process.env
  await ensureSchedulerTriggerProvidersInitialized({ env })
  const host = getHost()
  const resolved = host.resolved
  if (!resolved) {
    return null
  }
  if (resolved.provider) {
    return resolved.provider
  }
  const baseline = resolved.selection.queueBaseline
  if (host.resolvedDefaultProviders.has(baseline)) {
    return host.resolvedDefaultProviders.get(baseline) ?? null
  }
  const defaultEntry = baseline === 'async'
    ? (host.registrationsById.get('open-mercato/bullmq')
      ?? host.registrationsByPackage.get('@open-mercato/scheduler-provider-bullmq'))
    : (host.registrationsById.get('open-mercato/local')
      ?? host.registrationsByPackage.get('@open-mercato/scheduler-provider-local'))
  if (!defaultEntry) {
    return null
  }
  let pending = host.defaultProviders.get(baseline)
  if (!pending) {
    const timeoutMs = host.initialization?.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const enterpriseEnabled = parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
    const created = instantiateRegisteredProvider(defaultEntry, {
      selection: resolved.selection,
      env,
      timeoutMs,
      enterpriseEnabled,
    })
      .then((provider) => {
        host.resolvedDefaultProviders.set(baseline, provider)
        return provider
      })
      .catch((error: unknown) => {
        if (host.defaultProviders.get(baseline) === created && isTransientProviderFailure(error)) {
          host.defaultProviders.delete(baseline)
        }
        throw error
      })
    host.defaultProviders.set(baseline, created)
    pending = created
  }
  return pending
}

export function isExplicitSchedulerTriggerProviderSelected(env: SchedulerTriggerEnv = process.env): boolean {
  return Boolean(env.OM_SCHEDULER_TRIGGER_PROVIDER?.trim())
}

export function shouldAutoSpawnSchedulerController(env: SchedulerTriggerEnv = process.env): boolean {
  const selection = resolveSchedulerTriggerSelection(env)
  if (selection.mode === 'default') {
    return selection.queueBaseline === 'local'
  }
  const runtime = getHost().resolved
  if (runtime?.provider) {
    return runtime.provider.capabilities.activeClock
  }
  return selection.providerId === 'open-mercato/local'
    || selection.providerId === '@open-mercato/scheduler-provider-local'
    || selection.providerId === 'open-mercato/postgres'
    || selection.providerId === '@open-mercato/scheduler-provider-postgres'
}

export function normalizeTriggerHealthSnapshot(
  raw: unknown,
): SchedulerTriggerHealthSnapshot {
  const parsed = healthSnapshotSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      state: 'unknown',
      observedAt: null,
      reasonCode: 'invalid_health_snapshot',
    }
  }
  return {
    state: parsed.data.state,
    observedAt: parsed.data.observedAt,
    ...(parsed.data.reasonCode ? { reasonCode: parsed.data.reasonCode } : {}),
    ...(parsed.data.attentionRequiredCount !== undefined
      ? { attentionRequiredCount: parsed.data.attentionRequiredCount }
      : {}),
    ...(parsed.data.executionBacklog ? { executionBacklog: parsed.data.executionBacklog } : {}),
  }
}

export function setSchedulerTriggerHealthOverrideForTests(
  override: (() => Promise<SchedulerTriggerHealthSnapshot> | SchedulerTriggerHealthSnapshot) | null,
): void {
  const host = getHost()
  host.healthOverride = override
  host.healthCache = undefined
}

function readFixtureStatusOverride(env: SchedulerTriggerEnv): SchedulerTriggerHealthSnapshot | null {
  if (env.NODE_ENV === 'production' && env.OM_SCHEDULER_TEST_STATUS_OVERRIDE_ALLOWED !== 'true') {
    return null
  }
  const raw = env.OM_SCHEDULER_TEST_TRIGGER_STATUS?.trim()
  if (!raw) return null
  try {
    return normalizeTriggerHealthSnapshot(JSON.parse(raw))
  } catch {
    return null
  }
}

export async function readSchedulerTriggerStatus(options: {
  env?: SchedulerTriggerEnv
  fresh?: boolean
  timeoutMs?: number
  callbacks?: Pick<SchedulerActiveClockCallbacks, 'readDeploymentHealth'>
} = {}): Promise<{
  status: SchedulerTriggerStatusResponse
  attentionRequiredCount?: number
}> {
  const env = options.env ?? process.env
  const host = getHost()
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS

  let selection: SchedulerTriggerSelection
  try {
    selection = resolveSchedulerTriggerSelection(env)
  } catch (error) {
    logger.warn('Scheduler trigger selection is invalid while reading status', { err: error })
    return {
      status: {
        provider: 'unknown',
        mode: 'explicit',
        state: 'degraded',
        observedAt: new Date().toISOString(),
        reasonCode: 'invalid_configuration',
      },
    }
  }

  const hasHealthReader = Boolean(options.callbacks?.readDeploymentHealth)
  const cacheKey = `${selection.mode}:${selection.providerId}:${selection.queueBaseline}:${hasHealthReader ? 'reader' : 'no-reader'}`
  if (!options.fresh && !host.healthOverride && !env.OM_SCHEDULER_TEST_TRIGGER_STATUS) {
    const cached = host.healthCache
    if (cached && cached.key === cacheKey && cached.expiresAt > Date.now()) {
      return {
        status: cached.response,
        ...(cached.attentionRequiredCount !== undefined
          ? { attentionRequiredCount: cached.attentionRequiredCount }
          : {}),
      }
    }
  }

  if (host.healthOverride) {
    const normalized = normalizeTriggerHealthSnapshot(await host.healthOverride())
    return {
      status: {
        provider: selection.providerId,
        mode: selection.mode,
        state: normalized.state,
        observedAt: normalized.observedAt,
        ...(normalized.reasonCode ? { reasonCode: normalized.reasonCode } : {}),
        ...(normalized.executionBacklog ? { executionBacklog: normalized.executionBacklog } : {}),
      },
      ...(normalized.attentionRequiredCount !== undefined
        ? { attentionRequiredCount: normalized.attentionRequiredCount }
        : {}),
    }
  }

  const fixtureOverride = readFixtureStatusOverride(env)
  if (fixtureOverride) {
    return {
      status: {
        provider: selection.providerId,
        mode: selection.mode,
        state: fixtureOverride.state,
        observedAt: fixtureOverride.observedAt,
        ...(fixtureOverride.reasonCode ? { reasonCode: fixtureOverride.reasonCode } : {}),
        ...(fixtureOverride.executionBacklog ? { executionBacklog: fixtureOverride.executionBacklog } : {}),
      },
      ...(fixtureOverride.attentionRequiredCount !== undefined
        ? { attentionRequiredCount: fixtureOverride.attentionRequiredCount }
        : {}),
    }
  }

  try {
    const provider = await resolveSchedulerTriggerProviderForOperations({ env })
    if (!provider) {
      if (selection.mode === 'default' && selection.queueBaseline === 'local') {
        const response: SchedulerTriggerStatusResponse = {
          provider: 'open-mercato/local',
          mode: 'default',
          state: 'healthy',
          observedAt: new Date().toISOString(),
        }
        host.healthCache = { key: cacheKey, expiresAt: Date.now() + DEFAULT_HEALTH_CACHE_TTL_MS, response }
        return { status: response }
      }
      const response: SchedulerTriggerStatusResponse = {
        provider: selection.providerId,
        mode: selection.mode,
        state: 'unknown',
        observedAt: null,
        reasonCode: 'provider_not_initialized',
      }
      return { status: response }
    }

    const rawSnapshot = await withDeadline(
      (signal) => provider.checkHealth({ timeoutMs, signal, callbacks: options.callbacks }),
      timeoutMs,
      'timeout',
      { providerId: provider.id },
    )
    const normalized = normalizeTriggerHealthSnapshot(rawSnapshot)
    const response: SchedulerTriggerStatusResponse = {
      provider: provider.id,
      mode: selection.mode,
      state: normalized.state,
      observedAt: normalized.observedAt,
      ...(normalized.reasonCode ? { reasonCode: normalized.reasonCode } : {}),
      ...(normalized.executionBacklog ? { executionBacklog: normalized.executionBacklog } : {}),
    }
    if (normalized.reasonCode !== 'health_reader_unavailable') {
      host.healthCache = {
        key: cacheKey,
        expiresAt: Date.now() + DEFAULT_HEALTH_CACHE_TTL_MS,
        response,
        attentionRequiredCount: normalized.attentionRequiredCount,
      }
    }
    return {
      status: response,
      ...(normalized.attentionRequiredCount !== undefined
        ? { attentionRequiredCount: normalized.attentionRequiredCount }
        : {}),
    }
  } catch (error) {
    const reasonCode = isSchedulerTriggerProviderError(error) ? error.code : 'health_check_failed'
    logger.warn('Scheduler trigger health check failed', {
      providerId: selection.providerId,
      reasonCode,
      err: error,
    })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'scheduler',
        code: 'scheduler.trigger_health_check_failed',
      })
    } catch {
      // ignore telemetry failures during health read
    }
    return {
      status: {
        provider: selection.providerId,
        mode: selection.mode,
        state: reasonCode === 'invalid_configuration' || reasonCode === 'incompatible_execution_route'
          ? 'degraded'
          : 'unknown',
        observedAt: null,
        reasonCode,
      },
    }
  }
}

export function closeSchedulerTriggerProviders(): Promise<void> {
  const host = getHost()
  host.closing ??= (async () => {
    const targets: SchedulerTriggerProvider[] = []
    const addTarget = (provider: SchedulerTriggerProvider | null | undefined) => {
      if (provider && !targets.includes(provider)) {
        targets.push(provider)
      }
    }

    if (host.initialization?.promise) {
      const settled = await host.initialization.promise.catch(() => null)
      addTarget(settled?.provider)
    }
    if (host.defaultProviders.size > 0) {
      const settledDefaults = await Promise.all(
        Array.from(host.defaultProviders.values()).map((pending) => pending.catch(() => null)),
      )
      for (const provider of settledDefaults) {
        addTarget(provider)
      }
    }
    addTarget(host.resolved?.provider)
    for (const defaultProvider of host.resolvedDefaultProviders.values()) {
      addTarget(defaultProvider)
    }

    host.initialization = undefined
    host.resolved = null
    host.defaultProviders.clear()
    host.resolvedDefaultProviders.clear()
    host.healthCache = undefined

    for (const provider of targets) {
      try {
        await provider.stop?.()
      } catch (error) {
        logger.warn('Failed to stop scheduler trigger provider during close', {
          providerId: provider.id,
          err: error,
        })
      }
      try {
        await provider.close()
      } catch (error) {
        logger.warn('Failed to close scheduler trigger provider', {
          providerId: provider.id,
          err: error,
        })
      }
    }
  })().finally(() => { host.closing = undefined })
  return host.closing
}

export async function resetSchedulerTriggerProviderRuntimeForTests(): Promise<void> {
  const host = getHost()
  try {
    await closeSchedulerTriggerProviders()
  } catch {
    // ignore errors in test reset
  }
  host.loadManifest = undefined
  host.registrationsById.clear()
  host.registrationsByPackage.clear()
  host.initialization = undefined
  host.resolved = null
  host.defaultProviders.clear()
  host.resolvedDefaultProviders.clear()
  host.healthCache = undefined
  host.healthOverride = undefined
  host.closing = undefined
}
