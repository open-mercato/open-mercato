import { queueProtection } from '@open-mercato/queue-provider-kit/payload-encryption'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { DefaultQueueDriver } from '@open-mercato/queue-provider-kit/default-provider'
import { parseTimestampMs, recordJobExecution } from '@open-mercato/queue-provider-kit/metrics'
import {
  QUEUE_DRIVER_CONTRACT_VERSION,
  QueueDriverError,
  QueueRedriveError,
  type QueueDriverCapabilities,
  type QueueDriverConsumer,
  type QueueDriverDefinition,
  type QueueDriverDisposition,
  type QueueDriverEnvelope,
  type QueueDriverErrorCode,
  type QueueDriverPackageMetadata,
  type QueueDriverRuntime,
  type QueuePreparedRoute,
  type QueueProviderManifest,
  type QueueProviderRegistration,
  type QueueRedriveDelivery,
  type QueueRedriveProgress,
  type QueueRouteRequirements,
} from './driver'
import { validateEnqueueOptions } from './publication'
import { attachTraceMetadata, runJobInTrace } from './tracing'
import { attachTenantMetadata, readJobTenant, runWithJobTenant } from './attribution'
import type { EnqueueOptions, JobHandler, QueueOptions, QueueStrategyType } from './types'

const logger = createLogger('queue').child({ component: 'external-worker' })
const defaultTimeoutMs = 10_000
const timerLimitMs = 2_147_483_647
const packageNameSchema = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/)
const packageVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
const queueNameSchema = z.string().max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
const routeMapSchema = z.strictObject({
  baseline: z.enum(['local', 'async']),
  queues: z.record(queueNameSchema, z.unknown()).refine((queues) => Object.keys(queues).length > 0),
})
const packageMetadataSchema = z.object({
  name: packageNameSchema,
  version: packageVersionSchema,
  openMercato: z.object({
    queueDriver: z.object({ contractVersion: z.literal(QUEUE_DRIVER_CONTRACT_VERSION), edition: z.enum(['oss', 'enterprise']) }),
  }),
})
const callableSetting = z.custom<(...args: never[]) => unknown>((value) => typeof value === 'function')
const commonDefaultSettings = { concurrency: z.number().optional(), coalesceBy: callableSetting.optional() }
const defaultSettingsSchemas = {
  local: z.looseObject({ ...commonDefaultSettings, baseDir: z.string().optional(), pollInterval: z.number().optional() }),
  async: z.looseObject({
    ...commonDefaultSettings,
    connection: z.looseObject({
      url: z.string().optional(), host: z.string().optional(), port: z.number().optional(),
      username: z.string().optional(), password: z.string().optional(), db: z.number().optional(),
      tls: z.record(z.string(), z.unknown()).optional(), family: z.number().optional(),
    }).optional(),
    attempts: z.number().optional(), lockDuration: z.number().optional(), maxStalledCount: z.number().optional(),
    onJobAbandoned: callableSetting.optional(),
  }),
} as const
const resourceIdentitySchema = z.string().min(1).max(4096)
const capabilitiesSchema = z.object({
  maxPayloadBytes: z.number().int().positive(),
  maxDelayMs: z.number().int().nonnegative(),
  delayGranularityMs: z.number().int().positive().optional(),
  leaseRenewal: z.boolean(),
  abandonment: z.boolean(),
  deadLetter: z.enum(['none', 'best-effort', 'guaranteed']),
  deadLetterRetentionMs: z.number().int().positive().optional(),
  statusMetrics: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/)),
})
const preparedRouteSchema = z.object({
  settings: z.unknown(),
  sourceIdentity: resourceIdentitySchema,
  deadLetterIdentity: resourceIdentitySchema.optional(),
  exclusiveIdentities: z.array(resourceIdentitySchema).optional(),
  capabilities: capabilitiesSchema,
})
const requirementsSchema = z.strictObject({
  delayMs: z.number().int().nonnegative().optional(),
  leaseRenewal: z.boolean().optional(),
  abandonment: z.boolean().optional(),
  deadLetter: z.enum(['required', 'guaranteed']).optional(),
  minimumDeadLetterRetentionMs: z.number().int().positive().optional(),
})
const envelopeSchema = z.object({
  version: z.literal(QUEUE_DRIVER_CONTRACT_VERSION),
  queueName: queueNameSchema,
  id: z.string().min(1).regex(/^(?!\d+$)[a-zA-Z0-9_-]+$/),
  createdAt: z.iso.datetime({ offset: true }),
  availableAt: z.iso.datetime({ offset: true }).optional().catch(undefined),
  payload: z.unknown(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

const builtInQueueNames = ['events', 'scheduler-execution', 'scheduler-test', 'example-todos-bulk-dispatch'] as const
const reservedQueueNames = ['scheduler-test', 'example-todos-bulk-dispatch'] as const
const defaultPackageNames = {
  local: '@open-mercato/queue-provider-local',
  async: '@open-mercato/queue-provider-bullmq',
} as const
const defaultFallbacks = {
  local: () => import('@open-mercato/queue-provider-local'),
  async: () => import('@open-mercato/queue-provider-bullmq'),
}
const shippedQualifications: Readonly<Record<string, QueueRouteRequirements>> = Object.freeze({
  'example-todos-bulk-complete': { deadLetter: 'required' },
  events: { deadLetter: 'guaranteed' },
  'scheduler-execution': { deadLetter: 'guaranteed' },
})

export type QueueProviderEnv = Record<string, string | undefined>
export type QueueProviderSelection =
  | { mode: 'baseline'; baseline: QueueStrategyType }
  | { mode: 'npm'; baseline: QueueStrategyType; packageName: string; queues: Readonly<Record<string, unknown>> }

export type QueueExternalRoute = {
  queueName: string
  packageName: string
  capabilities: Readonly<QueueDriverCapabilities>
}

type RegisteredProvider = { registration: QueueProviderRegistration; metadata: QueueDriverPackageMetadata }
type DefaultSettings<Strategy extends QueueStrategyType> = { settings?: QueueOptions<Strategy> }
type CachedDefaultSettings = { options: DefaultSettings<QueueStrategyType> } | { error: QueueDriverError }
type ResolvedDefaultDriver<Strategy extends QueueStrategyType> = DefaultSettings<Strategy> & {
  driver: DefaultQueueDriver<Strategy>
}
type ProviderRuntime = {
  metadata: QueueDriverPackageMetadata
  driver: QueueDriverRuntime
  routes: ReadonlyMap<string, QueuePreparedRoute>
}

type InitializationOptions = {
  env?: QueueProviderEnv
  qualifications?: QueueProviderManifest['queueRouteQualifications']
  timeoutMs?: number
}

type QueueProviderHostState = {
  loadManifest?: () => Promise<QueueProviderManifest>
  initialization?: {
    key: string
    mode: QueueProviderSelection['mode']
    promise: Promise<ProviderRuntime | null>
    timeoutMs: number
  }
  selectionMemo?: { strategy: string; routes: string | undefined; selection: QueueProviderSelection }
  closing?: Promise<void>
  defaultRegistrations: Map<QueueStrategyType, RegisteredProvider>
  defaultSettings: Map<QueueStrategyType, CachedDefaultSettings>
  defaultPromises: Map<QueueStrategyType, Promise<ResolvedDefaultDriver<QueueStrategyType>>>
  resolvedDefault: Map<QueueStrategyType, ResolvedDefaultDriver<QueueStrategyType>>
}

const hostKey = Symbol.for('@open-mercato/queue/driver-runtime/v1')
const processScope = globalThis as typeof globalThis & { [hostKey]?: QueueProviderHostState }
const host: QueueProviderHostState = processScope[hostKey] ??= {
  defaultRegistrations: new Map(), defaultSettings: new Map(), defaultPromises: new Map(), resolvedDefault: new Map(),
}

function readJson(source: string): unknown {
  try {
    return JSON.parse(source)
  } catch {
    return undefined
  }
}

export function resolveQueueSelection(env: QueueProviderEnv = process.env): QueueProviderSelection {
  const rawStrategy = env.QUEUE_STRATEGY
  const routes = env.QUEUE_ROUTES
  if (!rawStrategy?.startsWith('npm:')) {
    if (routes?.trim()) throw new QueueDriverError('invalid_configuration')
    return { mode: 'baseline', baseline: rawStrategy === 'async' ? 'async' : 'local' }
  }
  if (host.selectionMemo?.strategy === rawStrategy && host.selectionMemo.routes === routes) return host.selectionMemo.selection
  const name = packageNameSchema.safeParse(rawStrategy.slice('npm:'.length))
  const parsed = routeMapSchema.safeParse(routes === undefined ? undefined : readJson(routes))
  if (!name.success || !parsed.success) throw new QueueDriverError('invalid_configuration')
  const selection: QueueProviderSelection = Object.freeze({
    mode: 'npm',
    packageName: name.data,
    baseline: parsed.data.baseline,
    queues: Object.freeze(parsed.data.queues),
  })
  host.selectionMemo = { strategy: rawStrategy, routes, selection }
  return selection
}

export function isExternalQueueSelected(name: string, env: QueueProviderEnv = process.env): boolean {
  const selection = resolveQueueSelection(env)
  if (host.initialization?.mode === 'npm' && contextKey(env, selection) !== host.initialization.key) {
    throw new QueueDriverError('invalid_configuration')
  }
  return selection.mode === 'npm' && Object.hasOwn(selection.queues, name)
}

export function setQueueProviderManifestLoader(loader: () => Promise<QueueProviderManifest>): void {
  if (!host.initialization) host.loadManifest ??= loader
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function qualifiedRoute(name: string, custom: QueueProviderManifest['queueRouteQualifications']): QueueRouteRequirements {
  if ((reservedQueueNames as readonly string[]).includes(name) || (name.startsWith('scheduler-') && name !== 'scheduler-execution')) {
    throw new QueueDriverError('invalid_route', { queueName: name })
  }
  const input = Object.hasOwn(shippedQualifications, name) ? shippedQualifications[name] : custom && Object.hasOwn(custom, name) ? custom[name] : undefined
  const parsed = requirementsSchema.safeParse(input)
  if (!parsed.success) throw new QueueDriverError('invalid_route', { queueName: name })
  return parsed.data
}

function registeredProviders(registrations: readonly QueueProviderRegistration[]): Map<string, RegisteredProvider> {
  if (!Array.isArray(registrations as unknown)) throw new QueueDriverError('invalid_registration')
  const packages = new Map<string, RegisteredProvider>()
  const defaultRegistrations = new Map<QueueStrategyType, RegisteredProvider>()
  for (const registration of registrations) {
    if (!registration || typeof registration.load !== 'function') throw new QueueDriverError('invalid_registration')
    const parsed = packageMetadataSchema.safeParse(registration.packageMetadata)
    if (!parsed.success) throw new QueueDriverError('invalid_registration')
    const metadata = parsed.data
    const packageName = metadata.name
    const strategy = registration.strategy
    if (packages.has(packageName)) throw new QueueDriverError('invalid_registration', { packageName })
    const registered = { registration, metadata }
    if (strategy !== undefined) {
      if ((strategy !== 'local' && strategy !== 'async') || defaultRegistrations.has(strategy)
        || metadata.name !== defaultPackageNames[strategy] || metadata.openMercato.queueDriver.edition !== 'oss'
        || (registration.settings !== undefined && typeof registration.settings !== 'function')) {
        throw new QueueDriverError('invalid_registration', { packageName })
      }
      defaultRegistrations.set(strategy, registered)
    } else if (registration.settings !== undefined || packageName === defaultPackageNames.local || packageName === defaultPackageNames.async) {
      throw new QueueDriverError('invalid_registration', { packageName })
    }
    packages.set(packageName, registered)
  }
  host.defaultRegistrations = defaultRegistrations
  return packages
}

export function getRegisteredDefaultQueueProvider<Strategy extends QueueStrategyType>(
  strategy: Strategy,
): ResolvedDefaultDriver<Strategy> | null {
  return (host.resolvedDefault.get(strategy) as ResolvedDefaultDriver<Strategy> | undefined) ?? null
}

export function getRegisteredDefaultQueueProviderOptions<Strategy extends QueueStrategyType>(
  strategy: Strategy,
): DefaultSettings<Strategy> | null {
  const entry = host.defaultRegistrations.get(strategy)
  if (!entry) return null
  const cached = host.defaultSettings.get(strategy)
  if (cached && 'error' in cached) throw cached.error
  if (cached) return cached.options as DefaultSettings<Strategy>
  try {
    const options = entry.registration.settings?.()
    const settings = options === undefined ? undefined : defaultSettingsSchemas[strategy].parse(options)
    const validated = Object.freeze({ settings: settings === undefined ? undefined : Object.freeze(settings) as QueueOptions<Strategy> })
    host.defaultSettings.set(strategy, { options: validated as DefaultSettings<QueueStrategyType> })
    return validated
  } catch {
    const error = new QueueDriverError('invalid_configuration', { packageName: entry.metadata.name })
    host.defaultSettings.set(strategy, { error })
    throw error
  }
}

export async function loadRegisteredDefaultQueueProvider<Strategy extends QueueStrategyType>(
  strategy: Strategy,
): Promise<ResolvedDefaultDriver<Strategy> | null> {
  const entry = host.defaultRegistrations.get(strategy)
  if (!entry) return null
  let pending = host.defaultPromises.get(strategy)
  if (!pending) {
    const options = getRegisteredDefaultQueueProviderOptions(strategy)
    pending = resolveDefaultDriver(strategy, entry, options ?? {})
    host.defaultPromises.set(strategy, pending)
  }
  return pending as Promise<ResolvedDefaultDriver<Strategy>>
}

async function resolveDefaultDriver<Strategy extends QueueStrategyType>(
  strategy: Strategy,
  { registration, metadata }: RegisteredProvider,
  options: DefaultSettings<Strategy>,
): Promise<ResolvedDefaultDriver<Strategy>> {
  const context = { packageName: metadata.name }
  const driver = await withDeadline(() => registration.load(), host.initialization?.timeoutMs ?? defaultTimeoutMs, 'load_failed', context)
  const value = objectRecord(driver)
  if (!value || value.strategy !== strategy || value.contractVersion !== QUEUE_DRIVER_CONTRACT_VERSION
    || value.edition !== 'oss' || value.packageVersion !== metadata.version || typeof value.createQueue !== 'function'
    || typeof value.probe !== 'function' || typeof value.resourceIdentity !== 'function') {
    throw new QueueDriverError('incompatible_driver', context)
  }
  const resolved = { driver: driver as DefaultQueueDriver<Strategy>, ...options }
  host.resolvedDefault.set(strategy, resolved as ResolvedDefaultDriver<QueueStrategyType>)
  return resolved
}

function contextKey(env: QueueProviderEnv, selection: QueueProviderSelection): string {
  return JSON.stringify(selection.mode === 'baseline'
    ? selection
    : [env.QUEUE_STRATEGY, env.QUEUE_ROUTES, parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)])
}

export function initializeQueueProviders(
  registrations?: readonly QueueProviderRegistration[],
  options: InitializationOptions = {},
): Promise<void> {
  const env = options.env ?? process.env
  const selection = resolveQueueSelection(env)
  const key = contextKey(env, selection)
  if (host.closing || (host.initialization && host.initialization.key !== key)) throw new QueueDriverError('invalid_configuration')
  if (!host.initialization) {
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > timerLimitMs) throw new QueueDriverError('invalid_configuration')
    const enterpriseEnabled = parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
    const promise = Promise.resolve().then(() => bootstrap(selection, registrations, options.qualifications, timeoutMs, enterpriseEnabled))
    host.initialization = { key, mode: selection.mode, promise, timeoutMs }
  }
  return host.initialization.promise.then(() => undefined)
}

export function ensureQueueProvidersInitialized(): Promise<void> {
  return initializeQueueProviders()
}

async function bootstrap(
  selection: QueueProviderSelection,
  registrations: readonly QueueProviderRegistration[] | undefined,
  qualifications: QueueProviderManifest['queueRouteQualifications'],
  timeoutMs: number,
  enterpriseEnabled: boolean,
): Promise<ProviderRuntime | null> {
  const manifest = registrations === undefined && host.loadManifest
    ? await withDeadline(host.loadManifest, timeoutMs, 'load_failed')
    : { queueProviders: registrations ?? [] }
  const providers = registeredProviders(manifest.queueProviders)
  if (selection.mode === 'baseline') {
    await loadRegisteredDefaultQueueProvider(selection.baseline)
    return null
  }
  const context = { packageName: selection.packageName }
  const selected = providers.get(selection.packageName)
  if (!selected || selected.registration.strategy !== undefined) throw new QueueDriverError('not_registered', context)
  if (selected.metadata.openMercato.queueDriver.edition === 'enterprise' && !enterpriseEnabled) {
    throw new QueueDriverError('enterprise_required', context)
  }
  const requirements = new Map(Object.keys(selection.queues).map((name) => [name, qualifiedRoute(name, qualifications ?? manifest.queueRouteQualifications)]))
  const loaded = await withDeadline(selected.registration.load, timeoutMs, 'load_failed', context)
  const definition = objectRecord(loaded)
  if (!definition || definition.contractVersion !== QUEUE_DRIVER_CONTRACT_VERSION
    || definition.packageVersion !== selected.metadata.version || definition.edition !== selected.metadata.openMercato.queueDriver.edition
    || typeof definition.prepareRoute !== 'function' || typeof definition.createDriver !== 'function') {
    throw new QueueDriverError('incompatible_driver', context)
  }
  const factory = loaded as QueueDriverDefinition
  const routes = prepareRoutes(selection, factory, requirements)
  await loadRegisteredDefaultQueueProvider(selection.baseline)
  const runtime = await withDeadline(async (signal) => {
    const created = await factory.createDriver({ routes: new Map(routes), signal, timeoutMs })
    if (signal.aborted) await closeLateResource(created, timeoutMs, context)
    return created
  }, timeoutMs, 'unavailable', context)
  const driver = objectRecord(runtime)
  if (!driver || typeof driver.publish !== 'function' || typeof driver.startConsumer !== 'function' || typeof driver.close !== 'function'
    || (driver.status !== undefined && typeof driver.status !== 'function')
    || (driver.redrive !== undefined && typeof driver.redrive !== 'function')) {
    throw new QueueDriverError('incompatible_driver', context)
  }
  return { metadata: selected.metadata, driver: runtime, routes }
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function prepareRoutes(
  selection: Extract<QueueProviderSelection, { mode: 'npm' }>,
  factory: QueueDriverDefinition,
  requirements: ReadonlyMap<string, QueueRouteRequirements>,
): Map<string, QueuePreparedRoute> {
  const routes = new Map<string, QueuePreparedRoute>()
  const identities = new Set<string>()
  for (const [queueName, settings] of Object.entries(selection.queues)) {
    const context = { packageName: selection.packageName, queueName }
    let route: QueuePreparedRoute
    try {
      route = preparedRouteSchema.parse(factory.prepareRoute({ queueName, settings }))
    } catch {
      throw new QueueDriverError('invalid_route', context)
    }
    const requirement = requirements.get(queueName)
    if (!requirement || !supportsRoute(route.capabilities, requirement)) throw new QueueDriverError('incompatible_route', context)
    if ((route.capabilities.deadLetter !== 'none') !== Boolean(route.deadLetterIdentity)) throw new QueueDriverError('invalid_route', context)
    const resources = [route.sourceIdentity, ...(route.deadLetterIdentity ? [route.deadLetterIdentity] : []), ...route.exclusiveIdentities ?? []]
    for (const identity of resources) {
      if (identities.has(identity)) throw new QueueDriverError('invalid_route', context)
      identities.add(identity)
    }
    routes.set(queueName, Object.freeze({
      ...route,
      capabilities: Object.freeze({ ...route.capabilities, statusMetrics: Object.freeze([...new Set(route.capabilities.statusMetrics)].sort(compareCodeUnits)) }),
    }))
  }
  return routes
}

function supportsRoute(capabilities: QueueDriverCapabilities, requirements: QueueRouteRequirements): boolean {
  return (requirements.delayMs ?? 0) <= capabilities.maxDelayMs
    && (!requirements.leaseRenewal || capabilities.leaseRenewal)
    && (!requirements.abandonment || capabilities.abandonment)
    && (!requirements.deadLetter || capabilities.deadLetter !== 'none')
    && (requirements.deadLetter !== 'guaranteed' || capabilities.deadLetter === 'guaranteed')
    && (requirements.minimumDeadLetterRetentionMs ?? 0) <= (capabilities.deadLetterRetentionMs ?? 0)
}

async function withDeadline<Value>(
  operation: (signal: AbortSignal) => Value | Promise<Value>,
  timeoutMs: number,
  errorCode: QueueDriverErrorCode,
  context?: { packageName?: string; queueName?: string },
  mapError?: (code: QueueDriverErrorCode, cause: unknown) => QueueDriverError,
): Promise<Value> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new QueueDriverError(errorCode === 'publish_uncertain' ? 'publish_uncertain' : 'timeout', context))
        }, timeoutMs)
      }),
    ])
  } catch (cause) {
    const code = controller.signal.aborted && errorCode !== 'publish_uncertain' ? 'timeout' : errorCode
    throw mapError?.(code, cause) ?? new QueueDriverError(code, context)
  } finally {
    clearTimeout(timer)
  }
}

async function closeLateResource(
  resource: { close(options: { signal: AbortSignal }): Promise<void> },
  timeoutMs: number,
  context: { packageName?: string; queueName?: string },
): Promise<void> {
  try {
    await withDeadline((signal) => resource.close({ signal }), timeoutMs, 'unavailable', context)
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'queue', code: 'queue.external_late_resource_close_failed', attributes: context,
    })
  }
}

async function routeFor(name: string): Promise<{ route: QueuePreparedRoute; runtime: ProviderRuntime } | null> {
  if (!isExternalQueueSelected(name)) return null
  await ensureQueueProvidersInitialized()
  const runtime = await host.initialization?.promise
  const route = runtime?.routes.get(name)
  if (!runtime || !route) throw new QueueDriverError('not_ready', { queueName: name })
  return { route, runtime }
}

export async function resolveExternalQueue(name: string): Promise<QueueExternalRoute | null> {
  const result = await routeFor(name)
  if (!result) return null
  return {
    queueName: name,
    packageName: result.runtime.metadata.name,
    capabilities: result.route.capabilities,
  }
}

function decodeQueueEnvelope(encoded: string, name: string, maxBytes: number): QueueDriverEnvelope | null {
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > maxBytes) return null
  const input = readJson(encoded)
  const parsed = envelopeSchema.safeParse(input)
  if (!parsed.success || parsed.data.queueName !== name || !input || !Object.hasOwn(input, 'payload')) return null
  return parsed.data
}

function toLoggableError(error: unknown): Error & { code?: string | number } {
  try {
    if (!(error instanceof Error)) return new Error(String(error))
    const chain: Array<Error & { code?: unknown }> = []
    for (let current: unknown = error; current instanceof Error && !chain.includes(current); current = current.cause) {
      chain.push(current)
    }
    const loggable: Error & { code?: string | number } = new Error(chain.map((entry) => entry.message).join(': '))
    loggable.name = error.name === 'Error' ? error.constructor.name : error.name
    loggable.stack = chain.map((entry) => entry.stack ?? entry.message).join('\ncaused by: ')
    const code = chain.map((entry) => entry.code).find((value) => typeof value === 'string' || typeof value === 'number')
    if (code !== undefined) loggable.code = code
    return loggable
  } catch {
    return new Error('Handler threw a value that could not be formatted')
  }
}

export function createExternalQueueProducer<Payload = unknown>(name: string): {
  name: string
  enqueue(payload: Payload, options?: EnqueueOptions): Promise<string>
} {
  return {
    name,
    async enqueue(payload, options) {
      validateEnqueueOptions(options)
      const selected = await routeFor(name)
      if (!selected) throw new QueueDriverError('not_ready', { queueName: name })
      const { route, runtime } = selected
      const context = { queueName: name, packageName: runtime.metadata.name }
      const delayMs = options?.delayMs ?? 0
      if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > route.capabilities.maxDelayMs) {
        throw new QueueDriverError('unsupported_delay', context)
      }
      const id = options?.jobId ?? randomUUID()
      const now = Date.now()
      const policy = await queueProtection()
      const envelope: QueueDriverEnvelope<unknown> = {
        version: QUEUE_DRIVER_CONTRACT_VERSION,
        queueName: name,
        id,
        createdAt: new Date(now).toISOString(),
        payload: policy?.mode === 'write'
          ? { omQueue: await policy.seal({ queue: name, provider: runtime.metadata.name, id }, payload) }
          : payload,
      }
      const traceMetadata = attachTraceMetadata(undefined)
      const attributedMetadata = attachTenantMetadata(traceMetadata, payload)
      let encoded: string
      try {
        if (payload === undefined) throw new QueueDriverError('invalid_envelope', context)
        encoded = JSON.stringify(envelope)
      } catch {
        throw new QueueDriverError('invalid_envelope', context)
      }
      const maxBytes = route.capabilities.maxPayloadBytes
      const traceField = traceMetadata ? `,"metadata":${JSON.stringify(traceMetadata)}` : ''
      if (Buffer.byteLength(encoded) + Buffer.byteLength(traceField) > maxBytes) {
        throw new QueueDriverError('payload_too_large', context)
      }
      if (route.capabilities.maxDelayMs > 0) {
        const granularityMs = route.capabilities.delayGranularityMs ?? 1
        const effectiveDelayMs = Math.ceil(delayMs / granularityMs) * granularityMs
        const readyAt = new Date(now + effectiveDelayMs)
        if (Number.isFinite(readyAt.getTime())) {
          const withTiming = `${encoded.slice(0, -1)},"availableAt":${JSON.stringify(readyAt.toISOString())}}`
          if (Buffer.byteLength(withTiming) + Buffer.byteLength(traceField) <= maxBytes) encoded = withTiming
        }
      }
      const attributedField = attributedMetadata ? `,"metadata":${JSON.stringify(attributedMetadata)}` : ''
      const metadataField = Buffer.byteLength(encoded) + Buffer.byteLength(attributedField) <= maxBytes
        ? attributedField
        : traceField
      if (metadataField) encoded = `${encoded.slice(0, -1)}${metadataField}}`
      if (!decodeQueueEnvelope(encoded, name, maxBytes)) throw new QueueDriverError('invalid_envelope', context)
      const timeoutMs = Math.min(options?.timeoutMs ?? defaultTimeoutMs, host.initialization?.timeoutMs ?? defaultTimeoutMs)
      await withDeadline((signal) => runtime.driver.publish(route, encoded, { delayMs, signal }), timeoutMs, 'publish_uncertain', context)
      return id
    },
  }
}

export async function startExternalQueueWorker<Payload = unknown>(
  name: string,
  handler: JobHandler<Payload>,
  options: { concurrency: number },
): Promise<QueueDriverConsumer | null> {
  const selected = await routeFor(name)
  if (!selected) return null
  const { route, runtime } = selected
  const context = { queueName: name, packageName: runtime.metadata.name }
  const timeout = host.initialization?.timeoutMs ?? defaultTimeoutMs
  const { concurrency } = options
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 20) {
    throw new QueueDriverError('invalid_configuration', context)
  }
  let accepting = true
  let inflight = 0
  const deliver = async (encoded: string, attempt: number): Promise<QueueDriverDisposition> => {
    const envelope = decodeQueueEnvelope(encoded, name, route.capabilities.maxPayloadBytes)
    const delivery = { ...context, jobId: envelope?.id, attemptNumber: attempt }
    if (!envelope || !Number.isSafeInteger(attempt) || attempt < 1) {
      logger.warn('Job quarantined', { ...delivery, disposition: 'quarantine' })
      return 'quarantine'
    }
    if (!accepting || inflight >= concurrency) {
      logger.debug('Job delivery refused', { ...delivery, disposition: 'retry' })
      return 'retry'
    }
    inflight += 1
    const { id, payload, createdAt, availableAt, metadata } = envelope
    // External brokers do not carry a per-retry ready timestamp on the envelope,
    // so emit wait_time only on first delivery to avoid counting prior attempt
    // execution and visibility-timeout backoff as queue wait.
    // Older and full-size envelopes on routes with delay may lack readiness.
    const createdAtMs = parseTimestampMs(createdAt)
    const readyAtMs = parseTimestampMs(availableAt)
    const granularityMs = route.capabilities.delayGranularityMs ?? 1
    let availableAtMs: number | undefined
    if (attempt === 1) {
      if (readyAtMs !== undefined && createdAtMs !== undefined) {
        availableAtMs = createdAtMs + Math.ceil((readyAtMs - createdAtMs) / granularityMs) * granularityMs
      } else {
        availableAtMs = readyAtMs ?? (route.capabilities.maxDelayMs === 0 ? createdAtMs : undefined)
      }
    }
    const startedAtMs = Date.now()
    const startedPerfMs = performance.now()
    let outcome: 'ok' | 'failed' = 'ok'
    let durationMs = 0
    try {
      const policy = await queueProtection()
      let data = payload
      if (payload && typeof payload === 'object' && 'omQueue' in payload) {
        const record = payload.omQueue as { payload: object; sealedPayload: string }
        if (!policy) throw new Error('[internal] QUEUE_PROTECTION_NOT_READY')
        data = await policy.open({ queue: name, provider: runtime.metadata.name, id }, record.payload, record.sealedPayload)
      } else if (policy?.mode === 'write') throw new Error('[internal] QUEUE_UNPROTECTED_RECORD')
      await runWithJobTenant(metadata, () => runJobInTrace(name, metadata, () => handler({ id, payload: data as Payload, createdAt, metadata }, {
        jobId: id,
        attemptNumber: attempt,
        queueName: name,
      })))
      durationMs = performance.now() - startedPerfMs
      logger.info('Job completed', { ...delivery, disposition: 'ack' })
      return 'ack'
    } catch (error) {
      durationMs = performance.now() - startedPerfMs
      outcome = 'failed'
      logger.error('Job failed', { ...delivery, disposition: 'retry', err: toLoggableError(error) })
      try {
        getTelemetryRuntime()?.reportError(error, {
          module: 'queue', code: 'queue.external_job_failed', attributes: context,
        })
      } catch {
        logger.warn('Job error reporting failed', delivery)
      }
      return 'retry'
    } finally {
      recordJobExecution({
        queueName: name,
        attemptNumber: attempt,
        availableAtMs,
        startedAtMs,
        durationMs,
        outcome,
        tenantId: readJobTenant(metadata) ?? null,
      })
      inflight -= 1
    }
  }
  const consumer = await withDeadline(async (signal) => {
    signal.addEventListener('abort', () => { accepting = false }, { once: true })
    const started = await runtime.driver.startConsumer(route, { concurrency, signal, deliver })
    if (signal.aborted) await closeLateResource(started, timeout, context)
    return started
  }, timeout, 'unavailable', context)
  if (!consumer || typeof consumer.close !== 'function' || typeof consumer.stopped?.then !== 'function') {
    throw new QueueDriverError('incompatible_driver', context)
  }
  const stopped = Promise.resolve(consumer.stopped)
    .catch(() => { throw new QueueDriverError('unavailable', context) })
    .finally(() => { accepting = false })
  void stopped.catch(() => undefined)
  let closed: Promise<void> | undefined
  return {
    stopped,
    close: ({ signal }) => {
      accepting = false
      closed ??= withDeadline((deadline) => consumer.close({ signal: AbortSignal.any([signal, deadline]) }), timeout, 'unavailable', context)
      return closed
    },
  }
}

export async function getExternalQueueStatus(name: string): Promise<{ queueName: string; packageName: string; metrics: Record<string, number | null> } | null> {
  const selected = await routeFor(name)
  if (!selected) return null
  const { route, runtime } = selected
  const context = { queueName: name, packageName: runtime.metadata.name }
  const timeout = host.initialization?.timeoutMs ?? defaultTimeoutMs
  const raw = runtime.driver.status
    ? await withDeadline((signal) => runtime.driver.status?.(route, { signal }), timeout, 'unavailable', context)
    : undefined
  const metrics = Object.fromEntries(route.capabilities.statusMetrics.map((key) => {
    const value = raw?.[key]
    return [key, typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null]
  }))
  return { ...context, metrics }
}

export async function redriveExternalQueue(name: string, limit: number): Promise<number> {
  const selected = await routeFor(name)
  if (!selected || !selected.runtime.driver.redrive) throw new QueueDriverError('unsupported_operation', { queueName: name })
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new QueueDriverError('invalid_configuration', { queueName: name })
  const { runtime, route } = selected
  const context = { queueName: name, packageName: runtime.metadata.name }
  const decode = (encoded: string) => decodeQueueEnvelope(encoded, name, route.capabilities.maxPayloadBytes)
  const deliveries: Array<QueueRedriveProgress['deliveries'][number]> = []
  const timeoutMs = host.initialization?.timeoutMs ?? defaultTimeoutMs
  const deadline = performance.now() + timeoutMs
  const checkDeadline = () => {
    if (performance.now() >= deadline) throw new QueueDriverError('timeout', context)
  }
  const observeDelivery = (encoded: string | null): QueueRedriveDelivery => {
    const delivery: QueueRedriveProgress['deliveries'][number] = {
      jobId: encoded === null ? undefined : decode(encoded)?.id,
      publication: 'not_attempted',
      removalRequest: 'not_requested',
      leftUnacknowledged: false,
    }
    deliveries.push(delivery)
    return {
      publishing(destination) {
        checkDeadline()
        delivery.destination = destination
        delivery.publication = 'uncertain'
      },
      accepted() { delivery.publication = 'accepted' },
      requestRemoval() {
        checkDeadline()
        delivery.removalRequest = 'outcome_unknown'
      },
      removalRequestCompleted() { delivery.removalRequest = 'completed' },
      leaveUnacknowledged() { delivery.leftUnacknowledged = true },
    }
  }
  const moved = await withDeadline(async (signal) => {
    const result = await runtime.driver.redrive?.(route, {
      limit, signal, isRecoverable: (encoded) => decode(encoded) !== null, observeDelivery,
    })
    checkDeadline()
    return result
  }, timeoutMs, 'unavailable', context, (code, cause) => {
    const removalRequestsCompleted = deliveries.filter((delivery) => delivery.removalRequest === 'completed').length
    const uncertainPublications = deliveries.filter((delivery) => delivery.publication === 'uncertain').length
    let failure = code
    if (failure !== 'timeout') {
      if (cause instanceof QueueDriverError && cause.code === 'timeout') {
        failure = 'timeout'
      } else if (uncertainPublications > 0 || (cause instanceof QueueDriverError && cause.code === 'publish_uncertain')) {
        failure = 'publish_uncertain'
      }
    }
    return new QueueRedriveError(failure, deliveries.length ? {
      observed: deliveries.length,
      acceptedTransfers: deliveries.filter((delivery) => delivery.publication === 'accepted' && delivery.destination === 'source').length,
      acceptedQuarantineTransfers: deliveries.filter((delivery) => delivery.publication === 'accepted' && delivery.destination === 'quarantine').length,
      removalRequested: deliveries.filter((delivery) => delivery.removalRequest !== 'not_requested').length,
      removalRequestsCompleted,
      leftUnacknowledged: deliveries.filter((delivery) => delivery.leftUnacknowledged).length,
      uncertainPublications,
      observedWithoutCompletedRemovalRequest: deliveries.length - removalRequestsCompleted,
      deliveries: deliveries.map((delivery) => ({ ...delivery })),
    } : null, context)
  })
  if (typeof moved !== 'number' || !Number.isSafeInteger(moved) || moved < 0 || moved > limit) {
    throw new QueueDriverError('incompatible_driver', { queueName: name, packageName: runtime.metadata.name })
  }
  return moved
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export async function describeQueueRouting(queueNames: readonly string[] = []): Promise<{
  selection: { mode: 'baseline' | 'npm'; baseline: QueueStrategyType; packageName?: string }
  fingerprint: string
  routes: ReadonlyArray<{ queueName: string; transport: string; resourceFingerprint: string }>
}> {
  await ensureQueueProvidersInitialized()
  const selection = resolveQueueSelection()
  const runtime = await host.initialization?.promise
  const strategy = selection.baseline
  const registered = await loadRegisteredDefaultQueueProvider(strategy)
  const defaultDriver = registered?.driver ?? (await defaultFallbacks[strategy]()).queueDriver
  const allNames = new Set([...builtInQueueNames, ...queueNames, ...runtime?.routes.keys() ?? []])
  const routes = await Promise.all([...allNames].sort(compareCodeUnits).map(async (queueName) => {
    const route = runtime?.routes.get(queueName)
    if (runtime && route) {
      return {
        queueName,
        transport: runtime.metadata.name,
        resourceFingerprint: digest([route.sourceIdentity, route.deadLetterIdentity, route.exclusiveIdentities, route.capabilities]),
      }
    }
    const resource = await withDeadline(() => defaultDriver.resourceIdentity(queueName, registered?.settings),
      host.initialization?.timeoutMs ?? defaultTimeoutMs, 'unavailable', { queueName, packageName: defaultPackageNames[strategy] })
    return { queueName, transport: defaultPackageNames[strategy], resourceFingerprint: digest(resource) }
  }))
  const publicSelection = selection.mode === 'npm'
    ? { mode: selection.mode, baseline: strategy, packageName: selection.packageName }
    : selection
  const fingerprintSelection = selection.mode === 'baseline' ? { mode: 'stock', baseline: strategy } : publicSelection
  return {
    selection: publicSelection,
    routes,
    fingerprint: digest([fingerprintSelection, defaultDriver.packageVersion, runtime?.metadata, routes]),
  }
}

export function closeQueueProviders(): Promise<void> {
  host.closing ??= (async () => {
    const runtime = await host.initialization?.promise
    if (!runtime) return
    await withDeadline((signal) => runtime.driver.close({ signal }), host.initialization?.timeoutMs ?? defaultTimeoutMs, 'unavailable', {
      packageName: runtime.metadata.name,
    })
  })()
  return host.closing
}

const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/)
const cutoverProcessSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
  role: z.enum(['producer', 'worker']),
})
const cutoverEvidenceSchema = z.strictObject({
  fingerprint: fingerprintSchema,
  expectedProcesses: z.array(cutoverProcessSchema).min(2),
  reports: z.array(cutoverProcessSchema.extend({ fingerprint: fingerprintSchema, ready: z.boolean().optional() })),
})

export type QueueCutoverEvidence = z.infer<typeof cutoverEvidenceSchema>

export function assertQueueCutoverReady(input: QueueCutoverEvidence): void {
  const { data, success } = cutoverEvidenceSchema.safeParse(input)
  if (!success) throw new QueueDriverError('invalid_configuration')
  const keys = new Set(data.expectedProcesses.map(({ id, role }) => `${role}:${id}`))
  const roles = new Set(data.expectedProcesses.map(({ role }) => role))
  if (keys.size !== data.expectedProcesses.length || roles.size !== 2) {
    throw new QueueDriverError('invalid_configuration')
  }
  if (data.reports.length !== keys.size) throw new QueueDriverError('not_ready')
  for (const report of data.reports) {
    if (!keys.delete(`${report.role}:${report.id}`) || report.fingerprint !== data.fingerprint
      || (report.role === 'worker' && report.ready !== true)) {
      throw new QueueDriverError('not_ready')
    }
  }
}
