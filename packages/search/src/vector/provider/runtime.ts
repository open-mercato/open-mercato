import { z } from 'zod'
import { reportSearchError } from '../../lib/debug'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { VectorDriver, VectorDriverId } from '../types'
import {
  DEFAULT_VECTOR_STORE_PROVIDER_ID,
  VECTOR_STORE_PROVIDER_CONTRACT_VERSION,
  VECTOR_STORE_PROVIDER_ENV,
  VectorStoreProviderError,
  isVectorStoreProviderError,
  type ResolvedVectorStoreBinding,
  type VectorStoreActiveDescriptor,
  type VectorStoreCapabilities,
  type VectorStoreCapabilityName,
  type VectorStoreConfigFieldDescriptor,
  type VectorStoreHealthSnapshot,
  type VectorStoreProviderDefinition,
  type VectorStoreProviderEdition,
  type VectorStoreProviderHostContext,
  type VectorStoreProviderId,
  type VectorStoreProviderInstance,
  type VectorStoreProviderManifest,
  type VectorStoreProviderManifestLoader,
  type VectorStoreProviderPackageMetadata,
  type VectorStoreProviderRegistration,
  type VectorStoreProviderRegistrationInput,
  type VectorStoreRegisteredDescriptor,
  type VectorStoreResolver,
  type VectorStoreSelection,
  type VectorStoreSelectionMode,
} from './types'

const logger = createLogger('search').child({ component: 'vector-store-provider' })

const HOST_STATE_KEY = Symbol.for('@open-mercato/search/vector-store-provider-runtime/v1')
const RESERVED_NAMESPACE = 'open-mercato'
const FIRST_PARTY_PACKAGE_SCOPE = '@open-mercato/'
const DEFAULT_INIT_TIMEOUT_MS = 10_000
const DEFAULT_HEALTH_TIMEOUT_MS = 3_000
const TIMER_LIMIT_MS = 2_147_483_647

const PROVIDER_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/
const PACKAGE_NAME_REGEX = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const PACKAGE_VERSION_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const REASON_CODE_REGEX = /^[a-z0-9][a-z0-9_.-]{0,63}$/

const driverIdSchema = z.enum(['pgvector', 'qdrant', 'chromadb'])

const packageMetadataSchema = z.object({
  name: z.string().min(1).max(214).regex(PACKAGE_NAME_REGEX),
  version: z.string().regex(PACKAGE_VERSION_REGEX),
  openMercato: z.object({
    vectorStoreProvider: z.object({
      contractVersion: z.literal(VECTOR_STORE_PROVIDER_CONTRACT_VERSION),
      id: z.string().regex(PROVIDER_ID_REGEX),
      edition: z.enum(['oss', 'enterprise']),
      driverId: driverIdSchema.optional(),
      label: z.string().min(1).max(120).optional(),
    }),
  }),
})

const capabilitiesSchema = z.object({
  indexDocFilter: z.boolean(),
  accessTerms: z.boolean(),
  list: z.boolean(),
  count: z.boolean(),
  purge: z.boolean(),
  removeOrphans: z.boolean(),
  tableDimension: z.boolean(),
  deleteForPrivacy: z.boolean(),
})

const healthSnapshotSchema = z.object({
  status: z.enum(['checking', 'ready', 'unavailable']),
  reasonCode: z.string().regex(REASON_CODE_REGEX).nullable(),
})

export type VectorStoreEnv = Record<string, string | undefined>

export type DefaultVectorStoreFallbackFactory = (
  host: VectorStoreProviderHostContext,
) => ResolvedVectorStoreBinding

export type VectorStoreCompatPlaceholdersFactory = () => {
  qdrant: VectorDriver
  chromadb: VectorDriver
}

type RegisteredEntry = {
  registration: VectorStoreProviderRegistration
  metadata: VectorStoreProviderPackageMetadata
}

type InitializedRuntime = {
  generation: number
  contextKey: string
  selection: VectorStoreSelection
  defaultBinding: ResolvedVectorStoreBinding
  bindingsById: Map<VectorStoreProviderId, ResolvedVectorStoreBinding>
  bindingsByDriverId: Map<VectorDriverId, ResolvedVectorStoreBinding>
  registrations: ReadonlyArray<RegisteredEntry>
}

type VectorStoreHostState = {
  generation: number
  loadManifest: VectorStoreProviderManifestLoader | null
  registrationsById: Map<VectorStoreProviderId, RegisteredEntry>
  registrationsByPackage: Map<string, RegisteredEntry>
  registrationsList: RegisteredEntry[]
  initialization: {
    key: string
    promise: Promise<InitializedRuntime>
    timeoutMs: number
  } | null
  resolved: InitializedRuntime | null
  defaultFallbackFactory: DefaultVectorStoreFallbackFactory | null
  compatPlaceholdersFactory: VectorStoreCompatPlaceholdersFactory | null
  closing: Promise<void> | null
}

function getHostState(): VectorStoreHostState {
  const globals = globalThis as Record<symbol, unknown>
  let state = globals[HOST_STATE_KEY] as VectorStoreHostState | undefined
  if (!state) {
    state = {
      generation: 0,
      loadManifest: null,
      registrationsById: new Map(),
      registrationsByPackage: new Map(),
      registrationsList: [],
      initialization: null,
      resolved: null,
      defaultFallbackFactory: null,
      compatPlaceholdersFactory: null,
      closing: null,
    }
    globals[HOST_STATE_KEY] = state
  }
  return state
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isValidVectorStoreProviderId(value: unknown): value is VectorStoreProviderId {
  return typeof value === 'string' && PROVIDER_ID_REGEX.test(value)
}

function providerNamespace(id: string): string {
  return id.slice(0, id.indexOf('/'))
}

function inferDriverIdFromProviderId(id: string): VectorDriverId {
  const suffix = id.slice(id.indexOf('/') + 1).toLowerCase()
  if (suffix === 'qdrant' || suffix.includes('qdrant')) return 'qdrant'
  if (suffix === 'chromadb' || suffix.includes('chroma')) return 'chromadb'
  return 'pgvector'
}

function defaultLabelForProvider(id: string, driverId: VectorDriverId): string {
  if (id === 'open-mercato/pgvector') return 'PostgreSQL (pgvector)'
  if (id === 'open-mercato/qdrant') return 'Qdrant'
  if (id === 'open-mercato/chromadb') return 'ChromaDB'
  if (driverId === 'qdrant') return 'Qdrant'
  if (driverId === 'chromadb') return 'ChromaDB'
  return id
}

export function deriveCapabilitiesFromDriver(driver: VectorDriver): VectorStoreCapabilities {
  return Object.freeze({
    indexDocFilter: driver.supportsIndexDocFilter === true,
    accessTerms: driver.supportsAccessTerms === true,
    list: typeof driver.list === 'function',
    count: typeof driver.count === 'function',
    purge: typeof driver.purge === 'function',
    removeOrphans: typeof driver.removeOrphans === 'function',
    tableDimension: typeof driver.getTableDimension === 'function',
    deleteForPrivacy: typeof driver.deleteForPrivacy === 'function',
  })
}

export function sanitizeVectorStoreReasonCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return null
  if (REASON_CODE_REGEX.test(trimmed)) return trimmed
  if (trimmed.includes('extension') && trimmed.includes('vector')) return 'pgvector_extension_missing'
  if (trimmed.includes('timeout') || trimmed.includes('timed out') || trimmed.includes('abort')) return 'timeout'
  if (trimmed.includes('unauth') || trimmed.includes('401') || trimmed.includes('403')) return 'auth_failed'
  if (trimmed.includes('dimension')) return 'dimension_mismatch'
  if (trimmed.includes('collection')) return 'collection_unavailable'
  return 'store_unreachable'
}

export function normalizeVectorStoreHealthSnapshot(raw: unknown): VectorStoreHealthSnapshot {
  const parsed = healthSnapshotSchema.safeParse(raw)
  if (!parsed.success) {
    return { status: 'unavailable', reasonCode: 'invalid_health_snapshot' }
  }
  return {
    status: parsed.data.status,
    reasonCode: parsed.data.status === 'ready' ? null : parsed.data.reasonCode,
  }
}

export function createDefaultVectorStoreHostContext(options: {
  generation?: number
  env?: VectorStoreEnv
  signal?: AbortSignal
} = {}): VectorStoreProviderHostContext {
  return {
    generation: options.generation ?? getHostState().generation,
    env: options.env ?? process.env,
    signal: options.signal,
    logger: {
      debug: (message, meta) => logger.debug(message, meta),
      warn: (message, meta) => logger.warn(message, meta),
      error: (message, meta) => logger.error(message, meta),
    },
    reportError: (error, meta) => {
      try {
        getTelemetryRuntime()?.reportError(error, meta)
      } catch {
        // Telemetry errors must never mask vector store diagnostics or errors.
      }
    },
    createPgVectorHostDriver: async (settings) => {
      const { createDeferredPgVectorDriver } = await import('../drivers/pgvector')
      return createDeferredPgVectorDriver(settings)
    },
  }
}

export function defineVectorStoreProvider<TSettings = Record<string, unknown>>(
  definition: VectorStoreProviderDefinition<TSettings>,
): VectorStoreProviderDefinition<TSettings> {
  if (!isRecord(definition)) {
    throw new VectorStoreProviderError('invalid_registration', '[internal] Vector store provider descriptor must be an object.')
  }
  if (definition.contractVersion !== VECTOR_STORE_PROVIDER_CONTRACT_VERSION) {
    throw new VectorStoreProviderError('incompatible_contract', undefined, {
      providerId: typeof definition.id === 'string' ? definition.id : undefined,
    })
  }
  if (!isValidVectorStoreProviderId(definition.id)) {
    throw new VectorStoreProviderError('invalid_registration', '[internal] Vector store provider id must use scope/name format.')
  }
  if (!driverIdSchema.safeParse(definition.driverId).success) {
    throw new VectorStoreProviderError('invalid_registration', undefined, { providerId: definition.id })
  }
  if (definition.edition !== 'oss' && definition.edition !== 'enterprise') {
    throw new VectorStoreProviderError('invalid_registration', undefined, { providerId: definition.id })
  }
  if (typeof definition.packageVersion !== 'string' || !PACKAGE_VERSION_REGEX.test(definition.packageVersion)) {
    throw new VectorStoreProviderError('invalid_registration', undefined, { providerId: definition.id })
  }
  if (!capabilitiesSchema.safeParse(definition.capabilities).success) {
    throw new VectorStoreProviderError('invalid_registration', undefined, { providerId: definition.id })
  }
  if (!definition.settingsSchema || typeof definition.settingsSchema.safeParse !== 'function') {
    throw new VectorStoreProviderError('invalid_registration', undefined, { providerId: definition.id })
  }
  if (typeof definition.create !== 'function') {
    throw new VectorStoreProviderError('invalid_registration', undefined, { providerId: definition.id })
  }
  return Object.freeze({
    ...definition,
    capabilities: Object.freeze({ ...definition.capabilities }),
  })
}

export function defineVectorStoreProviderRegistration<TSettings = unknown>(
  input: VectorStoreProviderRegistrationInput<TSettings>,
): VectorStoreProviderRegistration<TSettings> {
  if (!isRecord(input)) {
    throw new VectorStoreProviderError('invalid_registration')
  }
  const parsed = packageMetadataSchema.safeParse(input.packageMetadata)
  if (!parsed.success) {
    throw new VectorStoreProviderError('invalid_registration')
  }
  const metadata = parsed.data as VectorStoreProviderPackageMetadata
  const descriptor = metadata.openMercato.vectorStoreProvider
  const providerId = descriptor.id as VectorStoreProviderId
  if (providerNamespace(providerId) === RESERVED_NAMESPACE && !metadata.name.startsWith(FIRST_PARTY_PACKAGE_SCOPE)) {
    throw new VectorStoreProviderError('reserved_id', undefined, {
      providerId,
      packageName: metadata.name,
    })
  }
  if (typeof input.load !== 'function') {
    throw new VectorStoreProviderError('invalid_registration', undefined, {
      providerId,
      packageName: metadata.name,
    })
  }
  if (input.settings !== undefined && typeof input.settings !== 'function') {
    throw new VectorStoreProviderError('invalid_registration', undefined, {
      providerId,
      packageName: metadata.name,
    })
  }
  if (input.describeConfigFields !== undefined && typeof input.describeConfigFields !== 'function') {
    throw new VectorStoreProviderError('invalid_registration', undefined, {
      providerId,
      packageName: metadata.name,
    })
  }
  const driverId = descriptor.driverId ?? inferDriverIdFromProviderId(providerId)
  const label = descriptor.label ?? defaultLabelForProvider(providerId, driverId)
  return Object.freeze({
    id: providerId,
    driverId,
    label,
    edition: descriptor.edition as VectorStoreProviderEdition,
    contractVersion: VECTOR_STORE_PROVIDER_CONTRACT_VERSION,
    packageName: metadata.name,
    packageVersion: metadata.version,
    packageMetadata: metadata,
    load: input.load,
    settings: input.settings ?? (() => ({})),
    ...(input.describeConfigFields ? { describeConfigFields: input.describeConfigFields } : {}),
  })
}

export function validateVectorStoreProviderRegistrations(
  registrations: ReadonlyArray<unknown>,
): VectorStoreProviderRegistration[] {
  if (!Array.isArray(registrations)) {
    throw new VectorStoreProviderError('invalid_registration')
  }
  const seenIds = new Set<string>()
  const seenPackages = new Set<string>()
  const valid: VectorStoreProviderRegistration[] = []
  for (const rawEntry of registrations) {
    if (!isRecord(rawEntry) || typeof rawEntry.load !== 'function' || typeof rawEntry.settings !== 'function') {
      throw new VectorStoreProviderError('invalid_registration')
    }
    const parsed = packageMetadataSchema.safeParse(rawEntry.packageMetadata)
    if (!parsed.success) {
      throw new VectorStoreProviderError('invalid_registration')
    }
    const metadata = parsed.data as VectorStoreProviderPackageMetadata
    const providerId = metadata.openMercato.vectorStoreProvider.id as VectorStoreProviderId
    if (providerNamespace(providerId) === RESERVED_NAMESPACE && !metadata.name.startsWith(FIRST_PARTY_PACKAGE_SCOPE)) {
      throw new VectorStoreProviderError('reserved_id', undefined, {
        providerId,
        packageName: metadata.name,
      })
    }
    if (seenIds.has(providerId) || seenPackages.has(metadata.name)) {
      throw new VectorStoreProviderError('duplicate_id', undefined, {
        providerId,
        packageName: metadata.name,
      })
    }
    seenIds.add(providerId)
    seenPackages.add(metadata.name)
    valid.push(rawEntry as unknown as VectorStoreProviderRegistration)
  }
  return valid
}

function indexRegistrations(registrations: ReadonlyArray<VectorStoreProviderRegistration>): RegisteredEntry[] {
  const host = getHostState()
  const validated = validateVectorStoreProviderRegistrations(registrations)
  host.registrationsById.clear()
  host.registrationsByPackage.clear()
  host.registrationsList = []
  for (const registration of validated) {
    const metadata = packageMetadataSchema.parse(registration.packageMetadata) as VectorStoreProviderPackageMetadata
    const entry: RegisteredEntry = { registration, metadata }
    host.registrationsById.set(registration.id, entry)
    host.registrationsByPackage.set(metadata.name, entry)
    host.registrationsList.push(entry)
  }
  return host.registrationsList
}

export function resolveVectorStoreSelection(env: VectorStoreEnv = process.env): VectorStoreSelection {
  const raw = env[VECTOR_STORE_PROVIDER_ENV]?.trim()
  if (!raw) {
    return {
      mode: 'default',
      selector: DEFAULT_VECTOR_STORE_PROVIDER_ID,
      providerId: DEFAULT_VECTOR_STORE_PROVIDER_ID,
    }
  }
  if (isValidVectorStoreProviderId(raw)) {
    return {
      mode: 'explicit',
      selector: raw,
      providerId: raw,
    }
  }
  if (PACKAGE_NAME_REGEX.test(raw)) {
    return {
      mode: 'explicit',
      selector: raw,
      providerId: null,
    }
  }
  throw new VectorStoreProviderError(
    'invalid_configuration',
    `[internal] ${VECTOR_STORE_PROVIDER_ENV} must be a registered provider id (scope/name) or package name.`,
  )
}

export function setVectorStoreProviderManifestLoader(loader: VectorStoreProviderManifestLoader): void {
  const host = getHostState()
  if (!host.initialization) {
    host.loadManifest = loader
  }
}

export function setVectorStoreProviderRegistrations(
  registrations: ReadonlyArray<VectorStoreProviderRegistration>,
): void {
  indexRegistrations(registrations)
}

export function registerDefaultVectorStoreFallbackFactory(
  factory: DefaultVectorStoreFallbackFactory,
  compatPlaceholdersFactory?: VectorStoreCompatPlaceholdersFactory,
): void {
  const host = getHostState()
  host.defaultFallbackFactory = factory
  if (compatPlaceholdersFactory) {
    host.compatPlaceholdersFactory = compatPlaceholdersFactory
  }
}

async function withDeadline<T>(
  operation: (signal: AbortSignal) => T | Promise<T>,
  timeoutMs: number,
  errorCode: 'load_failed' | 'unavailable' | 'timeout',
  context?: { providerId?: string; packageName?: string },
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new VectorStoreProviderError('timeout', undefined, context))
        }, timeoutMs)
      }),
    ])
  } catch (error) {
    if (isVectorStoreProviderError(error)) throw error
    throw new VectorStoreProviderError(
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
  entry: RegisteredEntry,
): VectorStoreProviderDefinition {
  const expected = entry.metadata.openMercato.vectorStoreProvider
  const context = { providerId: expected.id, packageName: entry.metadata.name }
  if (!isRecord(loaded)) {
    throw new VectorStoreProviderError('incompatible_contract', undefined, context)
  }
  const def = loaded as Partial<VectorStoreProviderDefinition>
  if (def.contractVersion !== VECTOR_STORE_PROVIDER_CONTRACT_VERSION) {
    throw new VectorStoreProviderError('incompatible_contract', undefined, context)
  }
  if (
    def.id !== expected.id
    || def.edition !== expected.edition
    || def.packageVersion !== entry.metadata.version
    || (expected.driverId && def.driverId !== expected.driverId)
    || !capabilitiesSchema.safeParse(def.capabilities).success
    || !def.settingsSchema
    || typeof def.settingsSchema.safeParse !== 'function'
    || typeof def.create !== 'function'
  ) {
    throw new VectorStoreProviderError('descriptor_mismatch', undefined, context)
  }
  return def as VectorStoreProviderDefinition
}

function validateProviderInstance(
  instance: unknown,
  entry: RegisteredEntry,
  definition: VectorStoreProviderDefinition,
): VectorStoreProviderInstance {
  const context = { providerId: definition.id, packageName: entry.metadata.name }
  if (!isRecord(instance)) {
    throw new VectorStoreProviderError('descriptor_mismatch', undefined, context)
  }
  const inst = instance as Partial<VectorStoreProviderInstance>
  const driver = inst.driver as Partial<VectorDriver> | undefined
  if (
    inst.contractVersion !== VECTOR_STORE_PROVIDER_CONTRACT_VERSION
    || inst.id !== definition.id
    || inst.driverId !== definition.driverId
    || inst.edition !== definition.edition
    || inst.packageVersion !== definition.packageVersion
    || typeof inst.getHealth !== 'function'
    || typeof inst.close !== 'function'
    || !driver
    || typeof driver.ensureReady !== 'function'
    || typeof driver.upsert !== 'function'
    || typeof driver.delete !== 'function'
    || typeof driver.query !== 'function'
    || typeof driver.getChecksum !== 'function'
  ) {
    throw new VectorStoreProviderError('descriptor_mismatch', undefined, context)
  }
  return inst as VectorStoreProviderInstance
}

function toBinding(
  instance: VectorStoreProviderInstance,
  entry: RegisteredEntry,
  definition: VectorStoreProviderDefinition,
  rawSettings: unknown,
): ResolvedVectorStoreBinding {
  const capabilities = Object.freeze({ ...instance.capabilities })
  return {
    providerId: instance.id,
    driverId: instance.driverId,
    label: instance.label || entry.registration.label,
    packageName: entry.metadata.name,
    qualified: definition.qualified === true,
    capabilities,
    driver: instance.driver,
    getHealth: async (options) => {
      const timeoutMs = options?.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS
      try {
        const snapshot = await withDeadline(
          () => instance.getHealth({ fresh: options?.fresh, timeoutMs }),
          timeoutMs,
          'timeout',
          { providerId: instance.id, packageName: entry.metadata.name },
        )
        return normalizeVectorStoreHealthSnapshot(snapshot)
      } catch (error) {
        const reasonCode = isVectorStoreProviderError(error) ? error.code : 'health_check_failed'
        reportSearchError('vector-store-provider', new Error('[internal] Vector store health check failed'), 'search.vector_store_health_failed', { providerId: instance.id })
        return { status: 'unavailable', reasonCode }
      }
    },
    describeConfigFields: (env) => {
      if (typeof instance.describeConfigFields === 'function') {
        return instance.describeConfigFields(env)
      }
      if (typeof definition.describeConfigFields === 'function') {
        return definition.describeConfigFields(rawSettings, env)
      }
      if (typeof entry.registration.describeConfigFields === 'function') {
        return entry.registration.describeConfigFields(env)
      }
      return []
    },
    close: async () => {
      await instance.close()
    },
  }
}

async function instantiateRegisteredEntry(
  entry: RegisteredEntry,
  options: {
    generation: number
    env: VectorStoreEnv
    timeoutMs: number
    enterpriseEnabled: boolean
    requireQualified: boolean
  },
): Promise<ResolvedVectorStoreBinding> {
  const providerId = entry.registration.id
  const context = { providerId, packageName: entry.metadata.name }

  if (entry.registration.edition === 'enterprise' && !options.enterpriseEnabled) {
    throw new VectorStoreProviderError('enterprise_required', undefined, context)
  }

  let rawSettings: unknown
  try {
    rawSettings = entry.registration.settings()
  } catch (error) {
    throw new VectorStoreProviderError('invalid_settings', undefined, { ...context, cause: error })
  }

  const loaded = await withDeadline(
    () => entry.registration.load(),
    options.timeoutMs,
    'load_failed',
    context,
  )
  const definition = validateLoadedDefinition(loaded, entry)

  if (options.requireQualified && !definition.qualified) {
    throw new VectorStoreProviderError('unqualified_provider', undefined, context)
  }

  const parsedSettings = definition.settingsSchema.safeParse(rawSettings)
  if (!parsedSettings.success) {
    throw new VectorStoreProviderError('invalid_settings', undefined, {
      ...context,
      issues: parsedSettings.error.issues.map((issue) => ({ path: issue.path, code: issue.code })),
    })
  }

  const instance = await withDeadline(
    async (signal) => {
      const created = await definition.create(parsedSettings.data, createDefaultVectorStoreHostContext({
        generation: options.generation,
        env: options.env,
        signal,
      }))
      if (signal.aborted) {
        await created.close()
        throw new VectorStoreProviderError('timeout', undefined, context)
      }
      return created
    },
    options.timeoutMs,
    'unavailable',
    context,
  )

  const validated = validateProviderInstance(instance, entry, definition)
  return toBinding(validated, entry, definition, rawSettings)
}

function findRegisteredEntry(selector: string): RegisteredEntry | null {
  const host = getHostState()
  if (isValidVectorStoreProviderId(selector)) {
    return host.registrationsById.get(selector) ?? null
  }
  return host.registrationsByPackage.get(selector) ?? null
}

function computeContextKey(selection: VectorStoreSelection, env: VectorStoreEnv): string {
  return JSON.stringify([
    selection.mode,
    selection.selector,
    parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false),
  ])
}

async function bootstrapRuntime(
  selection: VectorStoreSelection,
  registrations: ReadonlyArray<VectorStoreProviderRegistration> | undefined,
  env: VectorStoreEnv,
  timeoutMs: number,
  enterpriseEnabled: boolean,
): Promise<InitializedRuntime> {
  const host = getHostState()
  if (registrations !== undefined) {
    indexRegistrations(registrations)
  } else if (host.registrationsList.length === 0 && host.loadManifest) {
    const manifest = await withDeadline(host.loadManifest, timeoutMs, 'load_failed')
    if (!manifest || !Array.isArray(manifest.vectorProviders)) {
      throw new VectorStoreProviderError('invalid_registration')
    }
    indexRegistrations(manifest.vectorProviders as VectorStoreProviderRegistration[])
  }

  host.generation += 1
  const generation = host.generation
  const bindingsById = new Map<VectorStoreProviderId, ResolvedVectorStoreBinding>()
  const bindingsByDriverId = new Map<VectorDriverId, ResolvedVectorStoreBinding>()

  let defaultBinding: ResolvedVectorStoreBinding
  if (selection.mode === 'explicit') {
    const entry = findRegisteredEntry(selection.selector)
    if (!entry) {
      throw new VectorStoreProviderError('not_registered', undefined, { providerId: selection.selector })
    }
    defaultBinding = await instantiateRegisteredEntry(entry, {
      generation,
      env,
      timeoutMs,
      enterpriseEnabled,
      requireQualified: true,
    })
  } else {
    const registeredDefault = host.registrationsById.get(DEFAULT_VECTOR_STORE_PROVIDER_ID)
    if (registeredDefault) {
      defaultBinding = await instantiateRegisteredEntry(registeredDefault, {
        generation,
        env,
        timeoutMs,
        enterpriseEnabled,
        requireQualified: true,
      })
    } else if (host.defaultFallbackFactory) {
      defaultBinding = host.defaultFallbackFactory(createDefaultVectorStoreHostContext({ generation, env }))
    } else {
      throw new VectorStoreProviderError('not_registered', undefined, { providerId: DEFAULT_VECTOR_STORE_PROVIDER_ID })
    }
  }

  bindingsById.set(defaultBinding.providerId, defaultBinding)
  bindingsByDriverId.set(defaultBinding.driverId, defaultBinding)

  // Instantiate additional qualified registered providers that have valid settings
  // so explicit module/entity driverId overrides (e.g. driverId: 'qdrant') resolve
  // through the shared resolver without requiring them to be the deployment default.
  for (const entry of host.registrationsList) {
    if (bindingsById.has(entry.registration.id)) continue
    if (entry.registration.edition === 'enterprise' && !enterpriseEnabled) continue
    try {
      const binding = await instantiateRegisteredEntry(entry, {
        generation,
        env,
        timeoutMs,
        enterpriseEnabled,
        requireQualified: true,
      })
      bindingsById.set(binding.providerId, binding)
      if (!bindingsByDriverId.has(binding.driverId)) {
        bindingsByDriverId.set(binding.driverId, binding)
      }
    } catch (error) {
      // Non-selected registered providers with unset optional credentials stay inactive
      // until configured; invalid/unqualified explicitly selected providers already failed above.
      if (isVectorStoreProviderError(error) && (error.code === 'invalid_settings' || error.code === 'unqualified_provider')) {
        logger.debug('Skipping non-selected vector store provider without active configuration', {
          providerId: entry.registration.id,
          code: error.code,
        })
      } else {
        reportSearchError('vector-store-provider', new Error('[internal] Vector store initialization failed'), 'search.vector_store_initialization_failed', { providerId: entry.registration.id })
        logger.warn('Failed to pre-initialize non-selected vector store provider', {
          providerId: entry.registration.id,
          code: isVectorStoreProviderError(error) ? error.code : 'load_failed',
        })
      }
    }
  }

  const runtime: InitializedRuntime = {
    generation,
    contextKey: computeContextKey(selection, env),
    selection: {
      mode: selection.mode,
      selector: selection.selector,
      providerId: defaultBinding.providerId,
    },
    defaultBinding,
    bindingsById,
    bindingsByDriverId,
    registrations: [...host.registrationsList],
  }
  host.resolved = runtime
  logger.info('Initialized vector store provider', {
    providerId: defaultBinding.providerId,
    driverId: defaultBinding.driverId,
    mode: selection.mode,
    generation,
  })
  return runtime
}

export function initializeVectorStoreProviders(
  registrations?: ReadonlyArray<VectorStoreProviderRegistration>,
  options: { env?: VectorStoreEnv; timeoutMs?: number } = {},
): Promise<void> {
  const host = getHostState()
  const env = options.env ?? process.env
  const selection = resolveVectorStoreSelection(env)
  const key = computeContextKey(selection, env)

  if (host.closing) {
    return Promise.reject(
      new VectorStoreProviderError('invalid_configuration', '[internal] Vector store provider runtime is closing.'),
    )
  }
  if (host.initialization && host.initialization.key !== key) {
    return Promise.reject(
      new VectorStoreProviderError(
        'invalid_configuration',
        '[internal] Vector store provider selection changed after initialization.',
      ),
    )
  }
  if (!host.initialization) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_INIT_TIMEOUT_MS
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TIMER_LIMIT_MS) {
      return Promise.reject(new VectorStoreProviderError('invalid_configuration'))
    }
    const enterpriseEnabled = parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
    const promise = Promise.resolve().then(() =>
      bootstrapRuntime(selection, registrations, env, timeoutMs, enterpriseEnabled),
    )
    host.initialization = { key, promise, timeoutMs }
  }
  return host.initialization.promise.then(() => undefined)
}

export function ensureVectorStoreProvidersInitialized(
  options: { env?: VectorStoreEnv; timeoutMs?: number } = {},
): Promise<void> {
  return initializeVectorStoreProviders(undefined, options)
}

export function buildVectorStoreResolverFromRuntime(
  runtime: InitializedRuntime,
  options: {
    compatPlaceholders?: { qdrant: VectorDriver; chromadb: VectorDriver }
    env?: VectorStoreEnv
  } = {},
): VectorStoreResolver {
  const env = options.env ?? process.env
  const placeholders = options.compatPlaceholders ?? getHostState().compatPlaceholdersFactory?.()

  const getCompatDrivers = (): VectorDriver[] => {
    const ordered: VectorDriver[] = [runtime.defaultBinding.driver]
    const seen = new Set<VectorDriverId>([runtime.defaultBinding.driver.id])
    for (const binding of runtime.bindingsById.values()) {
      if (!seen.has(binding.driver.id)) {
        ordered.push(binding.driver)
        seen.add(binding.driver.id)
      }
    }
    if (placeholders) {
      if (!seen.has('chromadb')) {
        ordered.push(placeholders.chromadb)
        seen.add('chromadb')
      }
      if (!seen.has('qdrant')) {
        ordered.push(placeholders.qdrant)
        seen.add('qdrant')
      }
    }
    return ordered
  }

  const getDefaultBinding = (): ResolvedVectorStoreBinding => runtime.defaultBinding

  const resolveByDriverId = (driverId: VectorDriverId): ResolvedVectorStoreBinding | null => {
    if (runtime.defaultBinding.driverId === driverId) {
      return runtime.defaultBinding
    }
    const bound = runtime.bindingsByDriverId.get(driverId)
    if (bound && bound.qualified) {
      return bound
    }
    return null
  }

  const hasCapability = (
    capability: VectorStoreCapabilityName,
    binding: ResolvedVectorStoreBinding = runtime.defaultBinding,
  ): boolean => binding.capabilities[capability] === true

  const assertCapability = (
    capability: VectorStoreCapabilityName,
    binding: ResolvedVectorStoreBinding = runtime.defaultBinding,
  ): void => {
    if (!hasCapability(capability, binding)) {
      throw new VectorStoreProviderError('unsupported_operation', undefined, {
        providerId: binding.providerId,
        packageName: binding.packageName,
        capability,
        statusCode: 409,
      })
    }
  }

  const getActiveStoreDescriptor = async (
    opts?: { fresh?: boolean; timeoutMs?: number },
  ): Promise<VectorStoreActiveDescriptor> => {
    const active = runtime.defaultBinding
    const health = await active.getHealth(opts)
    return {
      id: active.providerId,
      label: active.label,
      status: health.status,
      reasonCode: health.reasonCode,
      capabilities: active.capabilities,
    }
  }

  const listRegisteredStores = async (
    opts?: { fresh?: boolean; timeoutMs?: number },
  ): Promise<VectorStoreRegisteredDescriptor[]> => {
    const results: VectorStoreRegisteredDescriptor[] = []
    const seenIds = new Set<VectorStoreProviderId>()

    for (const entry of runtime.registrations) {
      const providerId = entry.registration.id
      seenIds.add(providerId)
      const bound = runtime.bindingsById.get(providerId)
      if (bound) {
        const health = await bound.getHealth(opts)
        const envVars = bound.describeConfigFields(env)
        const configured = envVars.length === 0
          ? health.status !== 'unavailable'
          : envVars.filter((field) => field.required !== false).every((field) => field.set)
        results.push({
          id: bound.providerId,
          label: bound.label,
          driverId: bound.driverId,
          packageName: bound.packageName,
          configured,
          qualified: bound.qualified,
          status: health.status,
          reasonCode: health.reasonCode,
          capabilities: bound.capabilities,
          envVars,
        })
      } else {
        const envVars = entry.registration.describeConfigFields?.(env) ?? []
        const configured = envVars.length > 0
          && envVars.filter((field) => field.required !== false).every((field) => field.set)
        results.push({
          id: providerId,
          label: entry.registration.label,
          driverId: entry.registration.driverId,
          packageName: entry.metadata.name,
          configured,
          qualified: false,
          status: 'unavailable',
          reasonCode: configured ? 'not_initialized' : 'not_configured',
          capabilities: {
            indexDocFilter: false,
            accessTerms: false,
            list: false,
            count: false,
            purge: false,
            removeOrphans: false,
            tableDimension: false,
            deleteForPrivacy: false,
          },
          envVars,
        })
      }
    }

    if (!seenIds.has(runtime.defaultBinding.providerId)) {
      const active = runtime.defaultBinding
      const health = await active.getHealth(opts)
      const envVars = active.describeConfigFields(env)
      results.unshift({
        id: active.providerId,
        label: active.label,
        driverId: active.driverId,
        packageName: active.packageName,
        configured: envVars.length === 0
          ? health.status !== 'unavailable'
          : envVars.filter((field) => field.required !== false).every((field) => field.set),
        qualified: active.qualified,
        status: health.status,
        reasonCode: health.reasonCode,
        capabilities: active.capabilities,
        envVars,
      })
    }

    return results
  }

  return {
    generation: runtime.generation,
    selectionMode: runtime.selection.mode as VectorStoreSelectionMode,
    getDefaultBinding,
    resolveByDriverId,
    getCompatDrivers,
    getActiveStoreDescriptor,
    listRegisteredStores,
    hasCapability,
    assertCapability,
    close: async () => {
      const uniqueBindings = Array.from(runtime.bindingsById.values())
      await Promise.allSettled(uniqueBindings.map((binding) => binding.close()))
    },
  }
}

export function getActiveVectorStoreResolver(options?: {
  compatPlaceholders?: { qdrant: VectorDriver; chromadb: VectorDriver }
  env?: VectorStoreEnv
}): VectorStoreResolver | null {
  const runtime = getHostState().resolved
  if (!runtime) return null
  return buildVectorStoreResolverFromRuntime(runtime, options)
}

export function createStaticVectorStoreResolver(options: {
  defaultBinding: ResolvedVectorStoreBinding
  extraBindings?: ReadonlyArray<ResolvedVectorStoreBinding>
  selectionMode?: VectorStoreSelectionMode
  compatPlaceholders?: { qdrant: VectorDriver; chromadb: VectorDriver }
  env?: VectorStoreEnv
  generation?: number
}): VectorStoreResolver {
  const bindingsById = new Map<VectorStoreProviderId, ResolvedVectorStoreBinding>()
  const bindingsByDriverId = new Map<VectorDriverId, ResolvedVectorStoreBinding>()
  bindingsById.set(options.defaultBinding.providerId, options.defaultBinding)
  bindingsByDriverId.set(options.defaultBinding.driverId, options.defaultBinding)
  for (const binding of options.extraBindings ?? []) {
    bindingsById.set(binding.providerId, binding)
    if (!bindingsByDriverId.has(binding.driverId)) {
      bindingsByDriverId.set(binding.driverId, binding)
    }
  }
  const runtime: InitializedRuntime = {
    generation: options.generation ?? 1,
    contextKey: 'static',
    selection: {
      mode: options.selectionMode ?? 'default',
      selector: options.defaultBinding.providerId,
      providerId: options.defaultBinding.providerId,
    },
    defaultBinding: options.defaultBinding,
    bindingsById,
    bindingsByDriverId,
    registrations: [],
  }
  return buildVectorStoreResolverFromRuntime(runtime, {
    compatPlaceholders: options.compatPlaceholders,
    env: options.env,
  })
}

export function createBindingFromCompatDriver(options: {
  driver: VectorDriver
  providerId?: VectorStoreProviderId
  label?: string
  packageName?: string
  qualified?: boolean
  configFields?: ReadonlyArray<VectorStoreConfigFieldDescriptor>
  describeConfigFields?: (env?: VectorStoreEnv) => ReadonlyArray<VectorStoreConfigFieldDescriptor>
}): ResolvedVectorStoreBinding {
  const driverId = options.driver.id
  const providerId: VectorStoreProviderId = options.providerId ?? (
    driverId === 'pgvector'
      ? 'open-mercato/pgvector'
      : driverId === 'qdrant'
        ? 'open-mercato/qdrant'
        : 'open-mercato/chromadb'
  )
  const capabilities = deriveCapabilitiesFromDriver(options.driver)
  return {
    providerId,
    driverId,
    label: options.label ?? defaultLabelForProvider(providerId, driverId),
    packageName: options.packageName ?? `@open-mercato/vector-store-${driverId}`,
    qualified: options.qualified ?? (driverId === 'pgvector'),
    capabilities,
    driver: options.driver,
    getHealth: async () => {
      if (typeof options.driver.getStatus === 'function') {
        try {
          const status = await options.driver.getStatus()
          return status.available
            ? { status: 'ready', reasonCode: null }
            : { status: 'unavailable', reasonCode: sanitizeVectorStoreReasonCode(status.reason) ?? 'store_unreachable' }
        } catch (error) {
          return {
            status: 'unavailable',
            reasonCode: sanitizeVectorStoreReasonCode(error instanceof Error ? error.message : String(error)) ?? 'store_unreachable',
          }
        }
      }
      if (typeof options.driver.isHealthy === 'function') {
        try {
          const healthy = await options.driver.isHealthy()
          return healthy ? { status: 'ready', reasonCode: null } : { status: 'unavailable', reasonCode: 'store_unreachable' }
        } catch {
          return { status: 'unavailable', reasonCode: 'store_unreachable' }
        }
      }
      return { status: 'ready', reasonCode: null }
    },
    describeConfigFields: (env) => options.describeConfigFields?.(env) ?? options.configFields ?? [],
    close: async () => {
      await options.driver.close?.()
    },
  }
}

export async function closeVectorStoreProviders(): Promise<void> {
  const host = getHostState()
  if (host.closing) {
    await host.closing
    return
  }
  host.closing = (async () => {
    if (host.initialization) await Promise.allSettled([host.initialization.promise])
    const runtime = host.resolved
    host.resolved = null
    host.initialization = null
    if (runtime) {
      const bindings = Array.from(runtime.bindingsById.values())
      await Promise.allSettled(bindings.map((binding) => binding.close()))
    }
  })()
  try {
    await host.closing
  } finally {
    host.closing = null
  }
}

export async function resetVectorStoreProvidersForTests(): Promise<void> {
  await closeVectorStoreProviders()
  const host = getHostState()
  host.loadManifest = null
  host.registrationsById.clear()
  host.registrationsByPackage.clear()
  host.registrationsList = []
  host.generation = 0
}
