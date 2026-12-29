/**
 * Platform-wide Storage Provider Host runtime.
 *
 * Coordinates the static app manifest (`src/providers/storage.ts`), fail-closed
 * Enterprise edition gating, retired provider keys, lazy dynamic driver loading,
 * Integration Marketplace credential enhancers, and sanitized provider catalog.
 *
 * Zero imports from `@open-mercato/core`, `@open-mercato/enterprise`, or any private package.
 */
import { parseBooleanWithDefault } from '../boolean'
import { createLogger } from '../logger'
import { parseCommaSeparatedList } from '../string'
import { reportTelemetryError } from '../telemetry/runtime'
import {
  DEFAULT_STORAGE_PROVIDER_ENV,
  STORAGE_DRIVER_CONTRACT_VERSION,
  StorageDriverError,
  findForbiddenStorageConfigSecretKeys,
  isStorageDriverError,
  readCachedStorageProviderManifest,
  readStorageProviderManifest,
  validateStorageDriverKey,
  type StorageCapabilities,
  type StorageConfigFieldDescriptor,
  type StorageCredentialMode,
  type StorageDriverDefinition,
  type StorageDriverHost,
  type StorageDriverInstance,
  type StorageDriverLogger,
  type StorageDriverScope,
  type StorageEdition,
  type StorageEnvHint,
  type StorageMode,
  type StorageProviderRegistration,
} from './storage-driver'

const logger = createLogger('shared').child({ component: 'storage-host' })

export interface StorageProviderCatalogEntry {
  readonly id: string
  readonly driverKey: string
  readonly labelKey: string
  readonly defaultLabel: string
  readonly mode: StorageMode
  readonly edition: StorageEdition
  readonly status: 'ready' | 'enterprise_required' | 'disabled' | 'misconfigured'
  readonly capabilities: StorageCapabilities
  readonly credentialModes: readonly StorageCredentialMode[]
  readonly configFields: readonly StorageConfigFieldDescriptor[]
  readonly missingEnv: readonly StorageEnvHint[]
}

export interface StorageCredentialEnhancerContext {
  readonly isSuperAdmin?: boolean
  readonly env?: Record<string, string | undefined>
  readonly defaultBucket?: string
  readonly allowedBuckets?: readonly string[]
  readonly defaultContainer?: string
  readonly allowedContainers?: readonly string[]
  readonly defaultEndpoint?: string
}

export type StorageCredentialEnhancer = (
  config: Record<string, unknown>,
  scope: StorageDriverScope,
  context?: StorageCredentialEnhancerContext,
) => Promise<Record<string, unknown>>

export type LegacyStorageDriverFactory = (
  config: Record<string, unknown>,
) => StorageDriverInstance | {
  readonly key: string
  prepareStoragePath?(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
  }): string
  store(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
    buffer: Buffer
    storagePath?: string
    contentType?: string
  }): Promise<{ storagePath: string; driverMeta?: Record<string, unknown> | null }>
  storeStream?: StorageDriverInstance['storeStream']
  read(partitionCode: string, storagePath: string): Promise<{ buffer: Buffer; contentType?: string }>
  readStream?: StorageDriverInstance['readStream']
  delete(partitionCode: string, storagePath: string): Promise<void>
  deleteStrict?: StorageDriverInstance['deleteStrict']
  deletePendingUpload?: StorageDriverInstance['deletePendingUpload']
  toLocalPath: StorageDriverInstance['toLocalPath']
  getSignedUrl?: StorageDriverInstance['getSignedUrl']
  listObjects?: StorageDriverInstance['listObjects']
  probe?: StorageDriverInstance['probe']
  close?: StorageDriverInstance['close']
}

export interface StorageProviderStaticDescriptor {
  readonly id: string
  readonly driverKey: string
  readonly labelKey: string
  readonly defaultLabel: string
  readonly mode: StorageMode
  readonly edition: StorageEdition
  readonly capabilities: StorageCapabilities
  readonly credentialModes: readonly StorageCredentialMode[]
  readonly configFields?: readonly StorageConfigFieldDescriptor[]
  readonly requiredEnv?: readonly StorageEnvHint[]
  readonly status?: StorageProviderCatalogEntry['status']
}

export type StorageDefinitionValidatorBridge = (
  driverKey: string,
  validator: (context: {
    readonly driverKey: string
    readonly config: Readonly<Record<string, unknown>>
    readonly partitionCode?: string
    readonly scope?: Readonly<StorageDriverScope>
    readonly stage: 'configured' | 'resolved'
  }) => boolean,
) => void

interface GlobalStorageHostState {
  loadedDefinitions: Map<string, StorageDriverDefinition>
  definitionLoads: Map<string, Promise<StorageDriverDefinition>>
  legacyDrivers: Map<string, LegacyStorageDriverFactory>
  credentialEnhancers: Map<string, StorageCredentialEnhancer>
  staticDescriptors: Map<string, StorageProviderStaticDescriptor>
  validatorBridges: Set<StorageDefinitionValidatorBridge>
}

const HOST_STATE_KEY = Symbol.for('@open-mercato/StorageProviderHost')

function getHostState(): GlobalStorageHostState {
  const globalObj = globalThis as Record<symbol, GlobalStorageHostState | undefined>
  if (!globalObj[HOST_STATE_KEY]) {
    globalObj[HOST_STATE_KEY] = {
      loadedDefinitions: new Map(),
      definitionLoads: new Map(),
      legacyDrivers: new Map(),
      credentialEnhancers: new Map(),
      staticDescriptors: new Map(),
      validatorBridges: new Set(),
    }
  }
  return globalObj[HOST_STATE_KEY]!
}

const DEFAULT_LOCAL_CAPABILITIES: StorageCapabilities = Object.freeze({
  streamingUpload: true,
  streamingDownload: true,
  conditionalCreateOnly: true,
  signedUrls: false,
  listObjects: true,
  pendingUploadCleanup: true,
})

const DEFAULT_S3_CAPABILITIES: StorageCapabilities = Object.freeze({
  streamingUpload: true,
  streamingDownload: true,
  conditionalCreateOnly: true,
  signedUrls: true,
  listObjects: true,
  pendingUploadCleanup: true,
})

const DEFAULT_LOCAL_DESCRIPTOR: StorageProviderStaticDescriptor = Object.freeze({
  id: 'open-mercato/local',
  driverKey: 'local',
  labelKey: 'attachments.storageProviders.local.label',
  defaultLabel: 'Local filesystem',
  mode: 'local',
  edition: 'oss',
  capabilities: DEFAULT_LOCAL_CAPABILITIES,
  credentialModes: Object.freeze(['none'] as const),
  configFields: Object.freeze([]),
  requiredEnv: Object.freeze([]),
})

const DISABLED_S3_DESCRIPTOR: StorageProviderCatalogEntry = Object.freeze({
  id: 'open-mercato/s3',
  driverKey: 's3',
  labelKey: 'attachments.storageProviders.s3.label',
  defaultLabel: 'Amazon S3 / S3-compatible',
  mode: 'remote',
  edition: 'oss',
  status: 'disabled',
  capabilities: DEFAULT_S3_CAPABILITIES,
  credentialModes: Object.freeze(['integration', 'env', 'workload_identity'] as const),
  configFields: Object.freeze([]),
  missingEnv: Object.freeze([
    Object.freeze({
      envVar: 'OM_ENABLE_STORAGE_S3',
      hintKey: 'attachments.partitions.form.storageDriverS3DisabledHelp',
      defaultHint: 'Set OM_ENABLE_STORAGE_S3=true and restart to enable Amazon S3 storage.',
    }),
  ]),
})

const PROVIDER_ENV_TOKEN_ALIASES: Record<string, readonly string[]> = {
  'cloudflare-r2': ['R2', 'CLOUDFLARE_R2'],
  gcs: ['GCS'],
  'azure-blob': ['AZURE', 'AZURE_BLOB'],
  s3: ['S3'],
}

export function isEnterpriseStorageEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false) === true
}

export function getDefaultStorageProviderKey(env: Record<string, string | undefined> = process.env): string {
  const configured = env[DEFAULT_STORAGE_PROVIDER_ENV]?.trim()
  return configured && configured.length > 0 ? configured : 'local'
}

export function readAllowedCredentialPrefixes(
  driverKey: string,
  env: Record<string, string | undefined> = process.env,
): readonly string[] {
  const normalizedToken = driverKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  const tokens = new Set<string>([normalizedToken, ...(PROVIDER_ENV_TOKEN_ALIASES[driverKey] ?? [])])
  const prefixes = new Set<string>()
  for (const token of tokens) {
    const raw = env[`OM_STORAGE_${token}_ALLOWED_CREDENTIAL_PREFIXES`]
    for (const entry of parseCommaSeparatedList(raw)) {
      prefixes.add(entry)
    }
  }
  return Object.freeze([...prefixes])
}

export function readAllowedStorageBuckets(
  driverKey: string,
  env: Record<string, string | undefined> = process.env,
): readonly string[] {
  const normalizedToken = driverKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  const tokens = new Set<string>([normalizedToken, ...(PROVIDER_ENV_TOKEN_ALIASES[driverKey] ?? [])])
  const buckets = new Set<string>()
  for (const token of tokens) {
    const raw = env[`OM_STORAGE_${token}_ALLOWED_BUCKETS`]
    for (const entry of parseCommaSeparatedList(raw)) {
      buckets.add(entry)
    }
  }
  return Object.freeze([...buckets])
}

export function readAllowedStorageContainers(
  driverKey: string,
  env: Record<string, string | undefined> = process.env,
): readonly string[] {
  const normalizedToken = driverKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  const tokens = new Set<string>([...(PROVIDER_ENV_TOKEN_ALIASES[driverKey] ?? []), normalizedToken])
  const containers = new Set<string>()
  for (const token of tokens) {
    const raw = env[`OM_STORAGE_${token}_ALLOWED_CONTAINERS`]
    for (const entry of parseCommaSeparatedList(raw)) {
      containers.add(entry)
    }
  }
  return Object.freeze([...containers])
}

export function readDefaultStorageBucket(
  driverKey: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const normalizedToken = driverKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  const tokens = new Set<string>([...(PROVIDER_ENV_TOKEN_ALIASES[driverKey] ?? []), normalizedToken])
  for (const token of tokens) {
    const raw = env[`OM_STORAGE_${token}_BUCKET`]?.trim()
    if (raw) return raw
  }
  if (driverKey === 's3') {
    const legacyS3Bucket = env.STORAGE_S3_BUCKET?.trim()
    if (legacyS3Bucket) return legacyS3Bucket
  }
  return undefined
}

export function readDefaultStorageContainer(
  driverKey: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const normalizedToken = driverKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  const tokens = new Set<string>([...(PROVIDER_ENV_TOKEN_ALIASES[driverKey] ?? []), normalizedToken])
  for (const token of tokens) {
    const raw = env[`OM_STORAGE_${token}_CONTAINER`]?.trim()
    if (raw) return raw
  }
  return undefined
}

export function readDefaultStorageEndpoint(
  driverKey: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const normalizedToken = driverKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  const tokens = new Set<string>([...(PROVIDER_ENV_TOKEN_ALIASES[driverKey] ?? []), normalizedToken])
  for (const token of tokens) {
    const raw = env[`OM_STORAGE_${token}_ENDPOINT`]?.trim()
    if (raw) return raw
  }
  if (driverKey === 's3') {
    const legacyS3Endpoint = env.STORAGE_S3_ENDPOINT?.trim()
    if (legacyS3Endpoint) return legacyS3Endpoint
  }
  return undefined
}

function normalizeEndpointForComparison(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('?') || trimmed.includes('#')) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
    let path = parsed.pathname
    while (path.length > 0 && path.charCodeAt(path.length - 1) === 47) path = path.slice(0, -1)
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${path}`
  } catch {
    return null
  }
}

export function isEndpointAllowedForOperatorCredentials(
  driverKey: string,
  endpoint: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
  options: { readonly defaultEndpoint?: string | null } = {},
): boolean {
  const trimmed = typeof endpoint === 'string' ? endpoint.trim() : ''
  if (!trimmed) return true
  const normalizedCandidate = normalizeEndpointForComparison(trimmed)
  if (!normalizedCandidate) return false
  const configuredDefault = options.defaultEndpoint?.trim()
  if (configuredDefault) {
    const normalizedDefault = normalizeEndpointForComparison(configuredDefault)
    if (normalizedDefault && normalizedDefault === normalizedCandidate) {
      return true
    }
  }
  const envDefault = readDefaultStorageEndpoint(driverKey, env)
  if (envDefault) {
    const normalizedEnvDefault = normalizeEndpointForComparison(envDefault)
    if (normalizedEnvDefault && normalizedEnvDefault === normalizedCandidate) {
      return true
    }
  }
  return false
}

export function isAmbientAuthAllowed(
  driverKey: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const normalizedToken = driverKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  const tokens = new Set<string>([normalizedToken, ...(PROVIDER_ENV_TOKEN_ALIASES[driverKey] ?? [])])
  for (const token of tokens) {
    if (parseBooleanWithDefault(env[`OM_STORAGE_${token}_ALLOW_AMBIENT_AUTH`], false) === true) {
      return true
    }
  }
  return false
}

export function isBucketAllowedForOperatorCredentials(
  driverKey: string,
  bucket: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
  options: {
    readonly defaultBucket?: string | null
    readonly allowedBuckets?: readonly string[]
  } = {},
): boolean {
  const trimmed = typeof bucket === 'string' ? bucket.trim() : ''
  if (!trimmed) return true
  const configuredDefault = options.defaultBucket?.trim()
  if (configuredDefault && configuredDefault === trimmed) return true
  const envDefault = readDefaultStorageBucket(driverKey, env)
  if (envDefault && envDefault === trimmed) return true
  if (options.allowedBuckets?.some((entry) => entry.trim() === trimmed)) return true
  return readAllowedStorageBuckets(driverKey, env).includes(trimmed)
}

export function isContainerAllowedForOperatorCredentials(
  driverKey: string,
  container: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
  options: {
    readonly defaultContainer?: string | null
    readonly allowedContainers?: readonly string[]
  } = {},
): boolean {
  const trimmed = typeof container === 'string' ? container.trim() : ''
  if (!trimmed) return true
  const configuredDefault = options.defaultContainer?.trim()
  if (configuredDefault && configuredDefault === trimmed) return true
  const envDefault = readDefaultStorageContainer(driverKey, env)
  if (envDefault && envDefault === trimmed) return true
  if (options.allowedContainers?.some((entry) => entry.trim() === trimmed)) return true
  return readAllowedStorageContainers(driverKey, env).includes(trimmed)
}

export function registerStorageValidatorBridge(bridge: StorageDefinitionValidatorBridge): () => void {
  const state = getHostState()
  state.validatorBridges.add(bridge)
  return () => {
    state.validatorBridges.delete(bridge)
  }
}

export function registerStorageCredentialEnhancer(
  driverKey: string,
  enhancer: StorageCredentialEnhancer,
): () => void {
  const key = validateStorageDriverKey(driverKey, 'registerStorageCredentialEnhancer')
  const state = getHostState()
  state.credentialEnhancers.set(key, enhancer)
  return () => {
    if (state.credentialEnhancers.get(key) === enhancer) {
      state.credentialEnhancers.delete(key)
    }
  }
}

export function getStorageCredentialEnhancer(driverKey: string): StorageCredentialEnhancer | undefined {
  return getHostState().credentialEnhancers.get(driverKey)
}

export function registerStorageProviderMetadata(
  driverKey: string,
  descriptor: StorageProviderStaticDescriptor,
): () => void {
  const key = validateStorageDriverKey(driverKey, 'registerStorageProviderMetadata')
  const state = getHostState()
  state.staticDescriptors.set(key, descriptor)
  return () => {
    if (state.staticDescriptors.get(key) === descriptor) {
      state.staticDescriptors.delete(key)
    }
  }
}

export function isRetiredStorageProviderKeySync(keyOrId: string): boolean {
  const trimmed = keyOrId.trim()
  if (!trimmed) return false
  const manifest = readCachedStorageProviderManifest()
  return manifest.retiredStorageProviderKeys.includes(trimmed)
}

export async function isRetiredStorageProviderKey(keyOrId: string): Promise<boolean> {
  const trimmed = keyOrId.trim()
  if (!trimmed) return false
  const manifest = await readStorageProviderManifest()
  return manifest.retiredStorageProviderKeys.includes(trimmed)
}

export function registerLegacyStorageDriver(
  driverKey: string,
  factory: LegacyStorageDriverFactory,
): () => void {
  const key = validateStorageDriverKey(driverKey, 'registerLegacyStorageDriver')
  if (isRetiredStorageProviderKeySync(key)) {
    throw new StorageDriverError(
      'incompatible_driver',
      `Storage driver key "${key}" is retired in the application manifest and cannot be registered.`,
    )
  }
  const state = getHostState()
  state.legacyDrivers.set(key, factory)
  return () => {
    if (state.legacyDrivers.get(key) === factory) {
      state.legacyDrivers.delete(key)
    }
  }
}

export function getLegacyStorageDriverFactory(driverKey: string): LegacyStorageDriverFactory | undefined {
  if (isRetiredStorageProviderKeySync(driverKey)) return undefined
  return getHostState().legacyDrivers.get(driverKey)
}

export async function ensureStorageProviderManifestLoaded(): Promise<{
  readonly storageProviders: readonly StorageProviderRegistration[]
  readonly retiredStorageProviderKeys: readonly string[]
}> {
  return readStorageProviderManifest()
}

function findRegistration(
  registrations: readonly StorageProviderRegistration[],
  providerKeyOrId: string,
): StorageProviderRegistration | undefined {
  const trimmed = providerKeyOrId.trim()
  return registrations.find((reg) => reg.driverKey === trimmed || reg.id === trimmed)
}

export function findCachedStorageProviderRegistration(
  providerKeyOrId: string,
): StorageProviderRegistration | undefined {
  const manifest = readCachedStorageProviderManifest()
  return findRegistration(manifest.storageProviders, providerKeyOrId)
}

function createDriverLogger(driverKey: string): StorageDriverLogger {
  const child = logger.child({ storageProvider: driverKey })
  return {
    debug: (message, details) => child.debug(message, details),
    info: (message, details) => child.info(message, details),
    warn: (message, details) => child.warn(message, details),
    error: (message, details) => child.error(message, details),
  }
}

function assertEditionAllowed(
  registration: Pick<StorageProviderRegistration, 'id' | 'driverKey' | 'edition'>,
  env: Record<string, string | undefined>,
): void {
  if (registration.edition === 'enterprise' && !isEnterpriseStorageEnabled(env)) {
    throw new StorageDriverError(
      'edition_unavailable',
      `Storage provider "${registration.id}" requires OM_ENABLE_ENTERPRISE_MODULES=true.`,
      { missing: ['OM_ENABLE_ENTERPRISE_MODULES'] },
    )
  }
}

function notifyValidatorBridges(
  registration: StorageProviderRegistration,
  definition: StorageDriverDefinition,
  env: Record<string, string | undefined>,
): void {
  const state = getHostState()
  if (state.validatorBridges.size === 0) return
  const validator = (context: {
    readonly driverKey: string
    readonly config: Readonly<Record<string, unknown>>
    readonly partitionCode?: string
    readonly scope?: Readonly<StorageDriverScope>
    readonly stage: 'configured' | 'resolved'
  }): boolean => {
    try {
      if (registration.edition === 'enterprise' && !isEnterpriseStorageEnabled(env)) {
        return false
      }
      const rawSettings = registration.settings(env)
      const parsedSettings = definition.settingsSchema.safeParse(rawSettings)
      if (!parsedSettings.success) return false
      return definition.validateConfig({
        config: context.config,
        settings: parsedSettings.data,
        namespace: context.partitionCode,
        partitionCode: context.partitionCode,
        scope: context.scope,
        stage: context.stage,
      })
    } catch {
      return false
    }
  }
  for (const bridge of state.validatorBridges) {
    bridge(registration.driverKey, validator)
  }
}

async function loadRegistrationDefinition(
  registration: StorageProviderRegistration,
  env: Record<string, string | undefined>,
): Promise<StorageDriverDefinition> {
  assertEditionAllowed(registration, env)

  const state = getHostState()
  const cached = state.loadedDefinitions.get(registration.driverKey)
  if (cached) return cached

  let pending = state.definitionLoads.get(registration.driverKey)
  if (!pending) {
    pending = (async () => {
      const def = await registration.load()
      if (!def || typeof def !== 'object' || def.contractVersion !== STORAGE_DRIVER_CONTRACT_VERSION) {
        throw new StorageDriverError(
          'incompatible_driver',
          `Storage provider "${registration.id}" did not export a valid contractVersion=1 StorageDriverDefinition.`,
        )
      }
      if (def.id !== registration.id || def.driverKey !== registration.driverKey) {
        throw new StorageDriverError(
          'incompatible_driver',
          `Storage provider "${registration.id}" metadata mismatch (got id="${def.id}", driverKey="${def.driverKey}").`,
        )
      }
      if (def.edition !== registration.edition) {
        throw new StorageDriverError(
          'incompatible_driver',
          `Storage provider "${registration.id}" edition mismatch between package.json and driver definition.`,
        )
      }
      state.loadedDefinitions.set(registration.driverKey, def)
      notifyValidatorBridges(registration, def, env)
      return def
    })()
    state.definitionLoads.set(registration.driverKey, pending)
  }

  try {
    return await pending
  } catch (error) {
    state.definitionLoads.delete(registration.driverKey)
    throw error
  }
}

export async function preloadActiveStorageDrivers(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const manifest = await readStorageProviderManifest()
  const enterpriseEnabled = isEnterpriseStorageEnabled(env)
  for (const registration of manifest.storageProviders) {
    if (registration.edition === 'enterprise' && !enterpriseEnabled) continue
    try {
      await loadRegistrationDefinition(registration, env)
    } catch (error) {
      logger.warn('Failed to preload storage provider definition', {
        providerId: registration.id,
        driverKey: registration.driverKey,
        err: isStorageDriverError(error) ? error.message : String(error),
      })
    }
  }
}

function evaluateCatalogStatus(
  entry: {
    readonly driverKey: string
    readonly edition: StorageEdition
    readonly credentialModes: readonly StorageCredentialMode[]
    readonly requiredEnv: readonly StorageEnvHint[]
    readonly configFields: readonly StorageConfigFieldDescriptor[]
    readonly explicitStatus?: StorageProviderCatalogEntry['status']
  },
  env: Record<string, string | undefined>,
): {
  status: StorageProviderCatalogEntry['status']
  missingEnv: readonly StorageEnvHint[]
  configFields: readonly StorageConfigFieldDescriptor[]
} {
  const enterpriseEnabled = isEnterpriseStorageEnabled(env)
  const unsetEnv = entry.requiredEnv.filter((hint) => !env[hint.envVar]?.trim())

  if (entry.edition === 'enterprise' && !enterpriseEnabled) {
    return {
      status: 'enterprise_required',
      missingEnv: Object.freeze([
        Object.freeze({
          envVar: 'OM_ENABLE_ENTERPRISE_MODULES',
          hintKey: 'attachments.partitions.form.enterpriseRequiredNotice',
          defaultHint: 'Enable OM_ENABLE_ENTERPRISE_MODULES=true to use Enterprise storage providers.',
        }),
        ...unsetEnv,
      ]),
      configFields: Object.freeze([]),
    }
  }

  if (entry.explicitStatus === 'disabled') {
    return {
      status: 'disabled',
      missingEnv: Object.freeze(unsetEnv),
      configFields: Object.freeze([]),
    }
  }

  const requiresAllEnv =
    unsetEnv.length > 0 &&
    !entry.credentialModes.includes('integration') &&
    !entry.credentialModes.includes('workload_identity') &&
    !entry.credentialModes.includes('none')

  const status: StorageProviderCatalogEntry['status'] =
    entry.explicitStatus ?? (requiresAllEnv ? 'misconfigured' : 'ready')

  return {
    status,
    missingEnv: Object.freeze(unsetEnv),
    configFields: Object.freeze([...entry.configFields]),
  }
}

/**
 * Returns the sanitized, JSON-serializable catalog of storage providers.
 * Contains zero secret values and never calls `registration.load()` or `registration.settings()`.
 */
export function getStorageProviderCatalog(
  env: Record<string, string | undefined> = process.env,
): StorageProviderCatalogEntry[] {
  const manifest = readCachedStorageProviderManifest()
  const state = getHostState()
  const byDriverKey = new Map<string, StorageProviderCatalogEntry>()

  // 1. App manifest registrations (highest precedence)
  for (const reg of manifest.storageProviders) {
    const evaluated = evaluateCatalogStatus(
      {
        driverKey: reg.driverKey,
        edition: reg.edition,
        credentialModes: reg.credentialModes,
        requiredEnv: reg.requiredEnv,
        configFields: reg.configFields,
      },
      env,
    )
    byDriverKey.set(reg.driverKey, Object.freeze({
      id: reg.id,
      driverKey: reg.driverKey,
      labelKey: reg.labelKey,
      defaultLabel: reg.defaultLabel,
      mode: reg.mode,
      edition: reg.edition,
      status: evaluated.status,
      capabilities: reg.capabilities,
      credentialModes: reg.credentialModes,
      configFields: evaluated.configFields,
      missingEnv: evaluated.missingEnv,
    }))
  }

  // 2. Runtime-registered static descriptors (e.g. @open-mercato/storage-s3)
  for (const [driverKey, desc] of state.staticDescriptors.entries()) {
    if (byDriverKey.has(driverKey)) continue
    if (manifest.retiredStorageProviderKeys.includes(driverKey)) continue
    const evaluated = evaluateCatalogStatus(
      {
        driverKey: desc.driverKey,
        edition: desc.edition,
        credentialModes: desc.credentialModes,
        requiredEnv: desc.requiredEnv ?? [],
        configFields: desc.configFields ?? [],
        explicitStatus: desc.status,
      },
      env,
    )
    byDriverKey.set(driverKey, Object.freeze({
      id: desc.id,
      driverKey: desc.driverKey,
      labelKey: desc.labelKey,
      defaultLabel: desc.defaultLabel,
      mode: desc.mode,
      edition: desc.edition,
      status: evaluated.status,
      capabilities: desc.capabilities,
      credentialModes: desc.credentialModes,
      configFields: evaluated.configFields,
      missingEnv: evaluated.missingEnv,
    }))
  }

  // 3. Fallback default local entry when no manifest has been loaded yet (unbootstrapped test/older app)
  if (manifest.storageProviders.length === 0 && !byDriverKey.has('local')) {
    byDriverKey.set('local', Object.freeze({
      ...DEFAULT_LOCAL_DESCRIPTOR,
      status: 'ready' as const,
      configFields: Object.freeze([]),
      missingEnv: Object.freeze([]),
    }))
  }

  // 4. Static disabled S3 projection when OM_ENABLE_STORAGE_S3 is off and S3 is not registered/retired
  const s3Enabled = parseBooleanWithDefault(env.OM_ENABLE_STORAGE_S3, false)
  if (
    !byDriverKey.has('s3') &&
    !manifest.retiredStorageProviderKeys.includes('s3') &&
    !manifest.retiredStorageProviderKeys.includes('open-mercato/s3')
  ) {
    if (!s3Enabled) {
      byDriverKey.set('s3', DISABLED_S3_DESCRIPTOR)
    } else if (state.legacyDrivers.has('s3')) {
      byDriverKey.set('s3', Object.freeze({
        ...DISABLED_S3_DESCRIPTOR,
        status: 'ready' as const,
        missingEnv: Object.freeze([]),
      }))
    }
  }

  return [...byDriverKey.values()]
}

export async function getStorageProviderCatalogAsync(
  env: Record<string, string | undefined> = process.env,
): Promise<StorageProviderCatalogEntry[]> {
  await readStorageProviderManifest()
  return getStorageProviderCatalog(env)
}

export function getStorageProviderCatalogEntry(
  providerKeyOrId: string,
  env: Record<string, string | undefined> = process.env,
): StorageProviderCatalogEntry | null {
  const trimmed = providerKeyOrId.trim()
  if (!trimmed) return null
  const catalog = getStorageProviderCatalog(env)
  return catalog.find((entry) => entry.driverKey === trimmed || entry.id === trimmed) ?? null
}

function wrapLegacyDriverInstance(
  driverKey: string,
  instance: ReturnType<LegacyStorageDriverFactory>,
): StorageDriverInstance {
  const capabilities: StorageCapabilities =
    'capabilities' in instance && instance.capabilities
      ? instance.capabilities
      : {
          streamingUpload: typeof instance.storeStream === 'function',
          streamingDownload: typeof instance.readStream === 'function',
          conditionalCreateOnly: true,
          signedUrls: typeof instance.getSignedUrl === 'function',
          listObjects: typeof instance.listObjects === 'function',
          pendingUploadCleanup: typeof instance.deletePendingUpload === 'function',
        }

  const providerId =
    'providerId' in instance && typeof instance.providerId === 'string'
      ? instance.providerId
      : `open-mercato/${driverKey}`

  return {
    key: instance.key,
    providerId,
    capabilities,
    prepareStoragePath: (payload) => {
      if (typeof instance.prepareStoragePath === 'function') {
        return instance.prepareStoragePath(payload)
      }
      const org = payload.orgId ? `org_${payload.orgId}` : 'org_shared'
      const tenant = payload.tenantId ? `tenant_${payload.tenantId}` : 'tenant_shared'
      const safe = (payload.fileName || 'file').replace(/[^a-zA-Z0-9._-]/g, '_')
      return `${org}/${tenant}/${Date.now()}_${safe}`
    },
    store: (payload) => instance.store(payload),
    ...(typeof instance.storeStream === 'function' ? { storeStream: (payload) => instance.storeStream!(payload) } : {}),
    read: (partitionCode, storagePath) => instance.read(partitionCode, storagePath),
    ...(typeof instance.readStream === 'function' ? { readStream: (pc, sp) => instance.readStream!(pc, sp) } : {}),
    delete: (partitionCode, storagePath) => instance.delete(partitionCode, storagePath),
    deleteStrict: (partitionCode, storagePath) =>
      typeof instance.deleteStrict === 'function'
        ? instance.deleteStrict(partitionCode, storagePath)
        : instance.delete(partitionCode, storagePath),
    ...(typeof instance.deletePendingUpload === 'function'
      ? { deletePendingUpload: (pc, sp) => instance.deletePendingUpload!(pc, sp) }
      : {}),
    toLocalPath: (partitionCode, storagePath) => instance.toLocalPath(partitionCode, storagePath),
    ...(typeof instance.getSignedUrl === 'function' ? { getSignedUrl: (input) => instance.getSignedUrl!(input) } : {}),
    ...(typeof instance.listObjects === 'function' ? { listObjects: (input) => instance.listObjects!(input) } : {}),
    ...(typeof instance.probe === 'function' ? { probe: (signal) => instance.probe!(signal) } : {}),
    ...(typeof instance.close === 'function' ? { close: () => instance.close!() } : {}),
  }
}

export interface ResolveStorageProviderOptions {
  readonly scope?: StorageDriverScope | null
  readonly config?: Readonly<Record<string, unknown>>
  readonly namespace?: string
  readonly partitionCode?: string
  readonly isSuperAdmin?: boolean
  /**
   * @deprecated earliest-removal=0.13.0 Persisted partition configs no longer bypass runtime
   * security policies or elevate `host.isSuperAdmin`; restricted fields are re-checked against
   * operator allowlists at build time.
   */
  readonly trustedPartitionConfig?: boolean
  readonly env?: Record<string, string | undefined>
  /** Internal flag for already-enhanced configs passed from StorageDriverFactory */
  readonly skipSecretKeyCheck?: boolean
  /** Override credential enhancer lookup (e.g. instance-level enhancers on StorageDriverFactory) */
  readonly credentialEnhancer?: StorageCredentialEnhancer
}

function isNonEmptyConfigValue(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  return true
}

const RESERVED_INTERNAL_STORAGE_CONFIG_KEYS = new Set([
  'credentialsource',
  'env',
  'operatordefaultbucket',
  'operatordefaultcontainer',
  'operatordefaultendpoint',
  'allowedbuckets',
  'allowedcontainers',
  'proto',
  'constructor',
  'prototype',
])

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function normalizeReservedConfigKey(key: string): string {
  return key.trim().toLowerCase().replace(/[_-]/g, '')
}

function findReservedInternalConfigKey(
  config: Readonly<Record<string, unknown>>,
  allowTenantIntegrationSource = false,
): string | null {
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) continue
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
      return key
    }
    const normalized = normalizeReservedConfigKey(key)
    if (!RESERVED_INTERNAL_STORAGE_CONFIG_KEYS.has(normalized)) continue
    if (
      allowTenantIntegrationSource &&
      normalized === 'credentialsource' &&
      key === 'credentialSource' &&
      value === 'tenant_integration'
    ) {
      continue
    }
    return key
  }
  return null
}

function stripReservedInternalConfigFields(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue
    const normalized = normalizeReservedConfigKey(key)
    if (RESERVED_INTERNAL_STORAGE_CONFIG_KEYS.has(normalized)) {
      if (key === 'credentialSource' && value === 'tenant_integration') {
        Object.defineProperty(cleaned, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      continue
    }
    Object.defineProperty(cleaned, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return cleaned
}

function extractSettingsOperatorPolicy(rawSettings: unknown): {
  readonly defaultBucket?: string
  readonly allowedBuckets?: readonly string[]
  readonly defaultContainer?: string
  readonly allowedContainers?: readonly string[]
  readonly defaultEndpoint?: string
} {
  if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) return {}
  const record = rawSettings as Record<string, unknown>
  const defaultBucket =
    typeof record.bucket === 'string' && record.bucket.trim().length > 0
      ? record.bucket.trim()
      : undefined
  const defaultContainer =
    typeof record.container === 'string' && record.container.trim().length > 0
      ? record.container.trim()
      : undefined
  const defaultEndpoint =
    typeof record.endpoint === 'string' && record.endpoint.trim().length > 0
      ? record.endpoint.trim()
      : undefined
  let allowedBuckets: string[] | undefined
  if (Array.isArray(record.allowedBuckets)) {
    allowedBuckets = record.allowedBuckets
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
  } else if (typeof record.allowedBuckets === 'string' && record.allowedBuckets.trim().length > 0) {
    allowedBuckets = parseCommaSeparatedList(record.allowedBuckets)
  }
  let allowedContainers: string[] | undefined
  if (Array.isArray(record.allowedContainers)) {
    allowedContainers = record.allowedContainers
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
  } else if (typeof record.allowedContainers === 'string' && record.allowedContainers.trim().length > 0) {
    allowedContainers = parseCommaSeparatedList(record.allowedContainers)
  }
  return {
    ...(defaultBucket ? { defaultBucket } : {}),
    ...(allowedBuckets && allowedBuckets.length > 0 ? { allowedBuckets } : {}),
    ...(defaultContainer ? { defaultContainer } : {}),
    ...(allowedContainers && allowedContainers.length > 0 ? { allowedContainers } : {}),
    ...(defaultEndpoint ? { defaultEndpoint } : {}),
  }
}

function findRestrictedConfigViolation(
  provider: Pick<StorageProviderRegistration, 'driverKey' | 'edition' | 'configFields'>,
  config: Readonly<Record<string, unknown>>,
  options: {
    readonly isSuperAdmin?: boolean
    readonly skipSecretKeyCheck?: boolean
    readonly defaultBucket?: string
    readonly allowedBuckets?: readonly string[]
    readonly defaultContainer?: string
    readonly allowedContainers?: readonly string[]
    readonly defaultEndpoint?: string
  },
  env: Record<string, string | undefined>,
): { readonly fieldKey: string; readonly message: string } | null {
  const reservedKey = findReservedInternalConfigKey(config, options.skipSecretKeyCheck === true)
  if (reservedKey) {
    return {
      fieldKey: reservedKey,
      message: `Field "${reservedKey}" is reserved for internal runtime policy and cannot be supplied in configuration.`,
    }
  }

  const restrictedKeys = new Set<string>(
    provider.configFields.filter((f) => f.superAdminOrAllowlistedOnly === true).map((f) => f.key),
  )
  restrictedKeys.add('credentialsEnvPrefix')
  restrictedKeys.add('authMode')

  const authModeRaw = typeof config.authMode === 'string' ? config.authMode.trim() : ''
  const requestsS3OperatorCredentials =
    provider.driverKey === 's3' &&
    (isNonEmptyConfigValue(config.credentialsEnvPrefix) || authModeRaw === 'ambient')

  if (
    provider.driverKey === 'gcs' ||
    provider.driverKey === 'cloudflare-r2' ||
    requestsS3OperatorCredentials
  ) {
    restrictedKeys.add('bucket')
  }

  if (provider.driverKey === 'azure-blob') {
    restrictedKeys.add('container')
  }

  if (requestsS3OperatorCredentials) {
    restrictedKeys.add('endpoint')
  }

  for (const fieldKey of restrictedKeys) {
    const rawVal = config[fieldKey]
    if (!isNonEmptyConfigValue(rawVal)) continue
    if (options.isSuperAdmin === true) continue

    if (fieldKey === 'credentialsEnvPrefix' && typeof rawVal === 'string') {
      const allowed = readAllowedCredentialPrefixes(provider.driverKey, env)
      if (allowed.includes(rawVal.trim())) continue
    }

    if (fieldKey === 'authMode' && typeof rawVal === 'string') {
      if (rawVal.trim() === 'ambient' && isAmbientAuthAllowed(provider.driverKey, env)) {
        continue
      }
    }

    if (fieldKey === 'bucket' && typeof rawVal === 'string') {
      if (
        isBucketAllowedForOperatorCredentials(provider.driverKey, rawVal, env, {
          defaultBucket: options.defaultBucket,
          allowedBuckets: options.allowedBuckets,
        })
      ) {
        continue
      }
    }

    if (fieldKey === 'container' && typeof rawVal === 'string') {
      if (
        isContainerAllowedForOperatorCredentials(provider.driverKey, rawVal, env, {
          defaultContainer: options.defaultContainer,
          allowedContainers: options.allowedContainers,
        })
      ) {
        continue
      }
    }

    if (fieldKey === 'endpoint' && typeof rawVal === 'string') {
      if (
        isEndpointAllowedForOperatorCredentials(provider.driverKey, rawVal, env, {
          defaultEndpoint: options.defaultEndpoint,
        })
      ) {
        continue
      }
    }

    return {
      fieldKey,
      message: `Field "${fieldKey}" on storage provider "${provider.driverKey}" requires superadmin privileges or an operator-declared allowlist.`,
    }
  }

  return null
}

function assertConfigSecurityPolicies(
  registration: Pick<StorageProviderRegistration, 'driverKey' | 'edition' | 'configFields'>,
  config: Readonly<Record<string, unknown>>,
  options: ResolveStorageProviderOptions,
  env: Record<string, string | undefined>,
  operatorPolicy: {
    readonly defaultBucket?: string
    readonly allowedBuckets?: readonly string[]
    readonly defaultContainer?: string
    readonly allowedContainers?: readonly string[]
    readonly defaultEndpoint?: string
  } = {},
): void {
  if (!options.skipSecretKeyCheck) {
    const secretKeys = findForbiddenStorageConfigSecretKeys(config)
    if (secretKeys.length > 0) {
      throw new StorageDriverError(
        'invalid_config',
        `Storage configuration for "${registration.driverKey}" contains forbidden secret keys: ${secretKeys.join(', ')}.`,
      )
    }
  }

  const violation = findRestrictedConfigViolation(
    registration,
    config,
    {
      isSuperAdmin: options.isSuperAdmin === true,
      skipSecretKeyCheck: options.skipSecretKeyCheck,
      defaultBucket: operatorPolicy.defaultBucket,
      allowedBuckets: operatorPolicy.allowedBuckets,
      defaultContainer: operatorPolicy.defaultContainer,
      allowedContainers: operatorPolicy.allowedContainers,
      defaultEndpoint: operatorPolicy.defaultEndpoint,
    },
    env,
  )
  if (violation) {
    throw new StorageDriverError('permission_denied', violation.message)
  }
}

function prepareLegacyDriverConfig(
  config: Readonly<Record<string, unknown>>,
  options: ResolveStorageProviderOptions,
  stripReserved = true,
): Record<string, unknown> {
  const prepared: Record<string, unknown> = stripReserved
    ? stripReservedInternalConfigFields(config)
    : { ...config }
  if (options.scope) {
    const existingTenantId = typeof prepared.tenantId === 'string' ? prepared.tenantId.trim() : undefined
    const existingOrgId = typeof prepared.organizationId === 'string' ? prepared.organizationId.trim() : undefined
    if (
      (existingTenantId && existingTenantId !== options.scope.tenantId) ||
      (existingOrgId && existingOrgId !== options.scope.organizationId)
    ) {
      throw new StorageDriverError(
        'scope_violation',
        'Storage configuration scope does not match the active tenant or organization scope.',
      )
    }
    prepared.tenantId = options.scope.tenantId
    prepared.organizationId = options.scope.organizationId
  }
  if (options.env !== undefined) {
    prepared.env = options.env
  }
  if (options.isSuperAdmin === true && prepared.credentialSource !== 'tenant_integration') {
    prepared.credentialSource = 'operator'
  }
  return prepared
}

/**
 * Resolves a StorageDriverInstance asynchronously by driverKey or canonical id.
 * Enforces retired keys, fail-closed Enterprise gating, secret-key rejection,
 * credential enhancement, and driver schema validation.
 * Never falls back to `local`.
 */
export async function resolveStorageProvider(
  providerKeyOrId: string,
  options: ResolveStorageProviderOptions = {},
): Promise<StorageDriverInstance> {
  const env = options.env ?? process.env
  const trimmed = providerKeyOrId.trim()
  if (!trimmed) {
    throw new StorageDriverError('not_registered', 'Storage provider key is required.')
  }

  const manifest = await readStorageProviderManifest()
  if (manifest.retiredStorageProviderKeys.includes(trimmed)) {
    throw new StorageDriverError(
      'not_registered',
      `Storage provider "${trimmed}" has been retired from this deployment.`,
    )
  }

  const rawInputConfig: Record<string, unknown> = options.config ? { ...options.config } : {}
  const registration = findRegistration(manifest.storageProviders, trimmed)

  if (registration) {
    if (
      manifest.retiredStorageProviderKeys.includes(registration.driverKey) ||
      manifest.retiredStorageProviderKeys.includes(registration.id)
    ) {
      throw new StorageDriverError(
        'not_registered',
        `Storage provider "${registration.id}" has been retired from this deployment.`,
      )
    }

    // Edition gate BEFORE load(), settings(), or create()
    assertEditionAllowed(registration, env)
    const rawSettings = registration.settings(env)
    const settingsOperatorPolicy = extractSettingsOperatorPolicy(rawSettings)
    assertConfigSecurityPolicies(registration, rawInputConfig, options, env, settingsOperatorPolicy)
    const sanitizedInputConfig = stripReservedInternalConfigFields(rawInputConfig)

    const definition = await loadRegistrationDefinition(registration, env)
    const parsedSettings = definition.settingsSchema.safeParse(rawSettings)
    if (!parsedSettings.success) {
      const detail = parsedSettings.error.issues
        .map((issue) => `${issue.path.map(String).join('.') || 'settings'}: ${issue.message}`)
        .join('; ')
      throw new StorageDriverError(
        'invalid_settings',
        `Invalid settings for storage provider "${registration.id}": ${detail}`,
      )
    }

    const configuredAccepted = definition.validateConfig({
      config: sanitizedInputConfig,
      settings: parsedSettings.data,
      namespace: options.namespace ?? options.partitionCode,
      partitionCode: options.partitionCode ?? options.namespace,
      scope: options.scope ?? undefined,
      stage: 'configured',
      isSuperAdmin: options.isSuperAdmin === true,
      env,
    })
    if (!configuredAccepted) {
      throw new StorageDriverError(
        'invalid_config',
        `Storage provider "${registration.id}" rejected configured options.`,
      )
    }

    let enhancedConfig: Record<string, unknown> = { ...sanitizedInputConfig }
    const enhancer = options.credentialEnhancer ?? getHostState().credentialEnhancers.get(registration.driverKey)
    if (options.scope && enhancer) {
      enhancedConfig = await enhancer(enhancedConfig, options.scope, {
        isSuperAdmin: options.isSuperAdmin === true,
        env,
        defaultBucket: settingsOperatorPolicy.defaultBucket,
        allowedBuckets: settingsOperatorPolicy.allowedBuckets,
        defaultContainer: settingsOperatorPolicy.defaultContainer,
        allowedContainers: settingsOperatorPolicy.allowedContainers,
        defaultEndpoint: settingsOperatorPolicy.defaultEndpoint,
      })
    }

    const resolvedAccepted = definition.validateConfig({
      config: enhancedConfig,
      settings: parsedSettings.data,
      namespace: options.namespace ?? options.partitionCode,
      partitionCode: options.partitionCode ?? options.namespace,
      scope: options.scope ?? undefined,
      stage: 'resolved',
      isSuperAdmin: options.isSuperAdmin === true,
      env,
    })
    if (!resolvedAccepted) {
      throw new StorageDriverError(
        'invalid_config',
        `Storage provider "${registration.id}" rejected resolved options.`,
      )
    }

    const parsedConfig = definition.configSchema.safeParse(enhancedConfig)
    if (!parsedConfig.success) {
      const detail = parsedConfig.error.issues
        .map((issue) => `${issue.path.map(String).join('.') || 'config'}: ${issue.message}`)
        .join('; ')
      throw new StorageDriverError(
        'invalid_config',
        `Invalid configuration for storage provider "${registration.id}": ${detail}`,
      )
    }

    const host: StorageDriverHost = {
      logger: createDriverLogger(registration.driverKey),
      env,
      scope: options.scope ?? null,
      namespace: options.namespace ?? options.partitionCode,
      partitionCode: options.partitionCode ?? options.namespace,
      isSuperAdmin: options.isSuperAdmin === true,
    }

    return await definition.create(
      {
        settings: parsedSettings.data,
        config: parsedConfig.data,
        rawConfig: enhancedConfig,
      },
      host,
    )
  }

  // Fallback to runtime-registered legacy drivers (e.g., @open-mercato/storage-s3 via OM_ENABLE_STORAGE_S3=true)
  const state = getHostState()
  const canonicalKey = trimmed === 'open-mercato/s3' ? 's3' : trimmed
  if (manifest.retiredStorageProviderKeys.includes(canonicalKey)) {
    throw new StorageDriverError(
      'not_registered',
      `Storage provider "${canonicalKey}" has been retired from this deployment.`,
    )
  }

  const legacyFactory = state.legacyDrivers.get(canonicalKey)
  if (legacyFactory) {
    const staticDesc = state.staticDescriptors.get(canonicalKey)
    assertConfigSecurityPolicies(
      {
        driverKey: canonicalKey,
        edition: staticDesc?.edition ?? 'oss',
        configFields: staticDesc?.configFields ?? [],
      },
      rawInputConfig,
      options,
      env,
    )
    let enhancedConfig = stripReservedInternalConfigFields(rawInputConfig)
    const enhancer = options.credentialEnhancer ?? state.credentialEnhancers.get(canonicalKey)
    const ranEnhancer = Boolean(options.scope && enhancer)
    if (options.scope && enhancer) {
      enhancedConfig = await enhancer(enhancedConfig, options.scope, {
        isSuperAdmin: options.isSuperAdmin === true,
        env,
      })
    }
    const legacyConfig = prepareLegacyDriverConfig(enhancedConfig, options, !ranEnhancer)
    return wrapLegacyDriverInstance(canonicalKey, legacyFactory(legacyConfig))
  }

  throw new StorageDriverError(
    'not_registered',
    `Storage provider "${trimmed}" is not registered.`,
  )
}

/**
 * Synchronous lookup for preloaded manifest definitions or legacy factories.
 * Used by StorageDriverFactory.resolveForAttachment().
 */
export function resolvePreloadedStorageProviderSync(
  providerKeyOrId: string,
  options: ResolveStorageProviderOptions = {},
):
  | { readonly status: 'resolved'; readonly driver: StorageDriverInstance }
  | { readonly status: 'not_loaded'; readonly registration: StorageProviderRegistration }
  | { readonly status: 'not_found' } {
  const env = options.env ?? process.env
  const trimmed = providerKeyOrId.trim()
  const manifest = readCachedStorageProviderManifest()

  if (manifest.retiredStorageProviderKeys.includes(trimmed)) {
    throw new StorageDriverError(
      'not_registered',
      `Storage provider "${trimmed}" has been retired from this deployment.`,
    )
  }

  const registration = findRegistration(manifest.storageProviders, trimmed)
  if (registration) {
    assertEditionAllowed(registration, env)
    const rawConfig = options.config ? { ...options.config } : {}
    const rawSettings = registration.settings(env)
    const settingsOperatorPolicy = extractSettingsOperatorPolicy(rawSettings)
    assertConfigSecurityPolicies(registration, rawConfig, options, env, settingsOperatorPolicy)
    const sanitizedConfig = stripReservedInternalConfigFields(rawConfig)
    const state = getHostState()
    const definition = state.loadedDefinitions.get(registration.driverKey)
    if (!definition) {
      return { status: 'not_loaded', registration }
    }
    const parsedSettings = definition.settingsSchema.safeParse(rawSettings)
    if (!parsedSettings.success) {
      throw new StorageDriverError('invalid_settings', `Invalid settings for storage provider "${registration.id}".`)
    }
    const parsedConfig = definition.configSchema.safeParse(sanitizedConfig)
    if (!parsedConfig.success) {
      throw new StorageDriverError('invalid_config', `Invalid config for storage provider "${registration.id}".`)
    }
    const created = definition.create(
      {
        settings: parsedSettings.data,
        config: parsedConfig.data,
        rawConfig: sanitizedConfig,
      },
      {
        logger: createDriverLogger(registration.driverKey),
        env,
        scope: options.scope ?? null,
        namespace: options.namespace ?? options.partitionCode,
        partitionCode: options.partitionCode ?? options.namespace,
        isSuperAdmin: options.isSuperAdmin === true,
      },
    )
    if (created && typeof (created as Promise<StorageDriverInstance>).then === 'function') {
      void Promise.resolve(created).catch(() => undefined)
      return { status: 'not_loaded', registration }
    }
    return { status: 'resolved', driver: created as StorageDriverInstance }
  }

  const canonicalKey = trimmed === 'open-mercato/s3' ? 's3' : trimmed
  const state = getHostState()
  const legacyFactory = state.legacyDrivers.get(canonicalKey)
  if (legacyFactory) {
    const rawConfig = options.config ? { ...options.config } : {}
    const staticDesc = state.staticDescriptors.get(canonicalKey)
    assertConfigSecurityPolicies(
      {
        driverKey: canonicalKey,
        edition: staticDesc?.edition ?? 'oss',
        configFields: staticDesc?.configFields ?? [],
      },
      rawConfig,
      options,
      env,
    )
    const legacyConfig = prepareLegacyDriverConfig(rawConfig, options)
    return {
      status: 'resolved',
      driver: wrapLegacyDriverInstance(canonicalKey, legacyFactory(legacyConfig)),
    }
  }

  return { status: 'not_found' }
}

/**
 * Helper used by partition APIs to normalize a provider binding for atomic remote-binding conflict detection.
 */
export async function normalizeStorageProviderBinding(
  providerKeyOrId: string,
  config: Readonly<Record<string, unknown>> | null | undefined,
  env: Record<string, string | undefined> = process.env,
): Promise<Record<string, unknown>> {
  const trimmed = providerKeyOrId.trim()
  const manifest = await readStorageProviderManifest()
  const registration = findRegistration(manifest.storageProviders, trimmed)
  const canonicalKey = registration?.driverKey ?? trimmed
  const rawConfig: Record<string, unknown> = config && typeof config === 'object' ? { ...config } : {}

  if (registration && !(registration.edition === 'enterprise' && !isEnterpriseStorageEnabled(env))) {
    try {
      const def = await loadRegistrationDefinition(registration, env)
      if (typeof def.normalizeBinding === 'function') {
        const parsedSettings = def.settingsSchema.safeParse(registration.settings(env))
        if (parsedSettings.success) {
          return {
            driverKey: canonicalKey,
            ...def.normalizeBinding({ settings: parsedSettings.data, config: rawConfig }),
          }
        }
      }
    } catch {
      // Fall back to canonical config comparison below
    }
  }

  // Canonical deterministic normalization of binding-relevant keys
  const normalized: Record<string, unknown> = { driverKey: canonicalKey }
  for (const key of Object.keys(rawConfig).sort((a, b) => a.localeCompare(b))) {
    const val = rawConfig[key]
    if (val === undefined || val === null || val === '') continue
    normalized[key] = typeof val === 'string' ? val.trim() : val
  }
  return normalized
}

export async function validatePartitionProviderConfig(
  providerKeyOrId: string,
  config: Readonly<Record<string, unknown>> | null | undefined,
  options: {
    readonly isSuperAdmin?: boolean
    readonly env?: Record<string, string | undefined>
  } = {},
): Promise<{
  readonly ok: boolean
  readonly canonicalDriverKey?: string
  readonly status?: number
  readonly code?: string
  readonly fieldErrors?: Record<string, string>
  readonly error?: string
}> {
  const env = options.env ?? process.env
  const trimmed = providerKeyOrId.trim()
  if (!trimmed || trimmed === 'legacyPublic') {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_STORAGE_DRIVER',
      error: 'Unsupported storage driver.',
      fieldErrors: { storageDriver: 'Unsupported storage driver.' },
    }
  }

  const manifest = await readStorageProviderManifest()
  if (manifest.retiredStorageProviderKeys.includes(trimmed)) {
    return {
      ok: false,
      status: 400,
      code: 'PROVIDER_RETIRED',
      error: 'Storage provider has been retired.',
      fieldErrors: { storageDriver: 'Storage provider has been retired.' },
    }
  }

  const catalog = getStorageProviderCatalog(env)
  const entry = catalog.find((item) => item.driverKey === trimmed || item.id === trimmed)
  if (!entry) {
    return {
      ok: false,
      status: 400,
      code: 'PROVIDER_UNAVAILABLE',
      error: `Storage provider "${trimmed}" is not registered.`,
      fieldErrors: { storageDriver: `Storage provider "${trimmed}" is not registered.` },
    }
  }

  if (entry.status === 'enterprise_required') {
    return {
      ok: false,
      status: 403,
      code: 'EDITION_UNAVAILABLE',
      error: `Storage provider "${entry.defaultLabel}" requires Enterprise modules (OM_ENABLE_ENTERPRISE_MODULES=true).`,
      fieldErrors: {
        storageDriver: `Storage provider "${entry.defaultLabel}" requires Enterprise modules (OM_ENABLE_ENTERPRISE_MODULES=true).`,
      },
    }
  }

  if (entry.status === 'disabled') {
    return {
      ok: false,
      status: 400,
      code: 'PROVIDER_DISABLED',
      error: `Storage provider "${entry.defaultLabel}" is disabled.`,
      fieldErrors: { storageDriver: `Storage provider "${entry.defaultLabel}" is disabled.` },
    }
  }

  const rawConfig: Record<string, unknown> = config && typeof config === 'object' ? { ...config } : {}
  const secretKeys = findForbiddenStorageConfigSecretKeys(rawConfig)
  if (secretKeys.length > 0) {
    return {
      ok: false,
      status: 400,
      code: 'SECRET_FIELD_FORBIDDEN',
      error: `Secret keys are not allowed in partition configuration: ${secretKeys.join(', ')}.`,
      fieldErrors: {
        configJson: `Secret keys are not allowed in partition configuration: ${secretKeys.join(', ')}.`,
      },
    }
  }

  const registration = findRegistration(manifest.storageProviders, entry.driverKey)
  let settingsOperatorPolicy: ReturnType<typeof extractSettingsOperatorPolicy> = {}
  if (registration && !(registration.edition === 'enterprise' && !isEnterpriseStorageEnabled(env))) {
    try {
      settingsOperatorPolicy = extractSettingsOperatorPolicy(registration.settings(env))
    } catch (err) {
      reportTelemetryError(err, {
        module: 'storage',
        code: 'storage.provider_settings_invalid',
        attributes: { driverKey: registration.driverKey },
      })
      const message = isStorageDriverError(err) ? err.message : 'Invalid storage provider configuration.'
      return {
        ok: false,
        status: 400,
        code: 'INVALID_PROVIDER_CONFIG',
        error: message,
        fieldErrors: { configJson: message },
      }
    }
  }

  const restrictedViolation = findRestrictedConfigViolation(
    entry,
    rawConfig,
    {
      isSuperAdmin: options.isSuperAdmin === true,
      defaultBucket: settingsOperatorPolicy.defaultBucket,
      allowedBuckets: settingsOperatorPolicy.allowedBuckets,
      defaultContainer: settingsOperatorPolicy.defaultContainer,
      allowedContainers: settingsOperatorPolicy.allowedContainers,
      defaultEndpoint: settingsOperatorPolicy.defaultEndpoint,
    },
    env,
  )
  if (restrictedViolation) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN_CONFIG_FIELD',
      error: restrictedViolation.message,
      fieldErrors: {
        [`configJson.${restrictedViolation.fieldKey}`]: restrictedViolation.message,
      },
    }
  }

  // Validate against manifest driver's configSchema when present
  if (registration) {
    try {
      const def = await loadRegistrationDefinition(registration, env)
      const parsed = def.configSchema.safeParse(rawConfig)
      if (!parsed.success) {
        const fieldErrors: Record<string, string> = {}
        for (const issue of parsed.error.issues) {
          const suffix = issue.path.map(String).join('.')
          const key = suffix ? `configJson.${suffix}` : 'configJson'
          if (!fieldErrors[key]) fieldErrors[key] = issue.message
        }
        return {
          ok: false,
          status: 400,
          code: 'INVALID_PROVIDER_CONFIG',
          error: 'Invalid storage provider configuration.',
          fieldErrors,
        }
      }
    } catch (err) {
      if (isStorageDriverError(err) && err.code === 'edition_unavailable') {
        return {
          ok: false,
          status: 403,
          code: 'EDITION_UNAVAILABLE',
          error: err.message,
          fieldErrors: { storageDriver: err.message },
        }
      }
      return {
        ok: false,
        status: 400,
        code: 'INVALID_PROVIDER_CONFIG',
        error: isStorageDriverError(err) ? err.message : 'Invalid storage provider configuration.',
        fieldErrors: { configJson: isStorageDriverError(err) ? err.message : 'Invalid storage provider configuration.' },
      }
    }
  }

  return { ok: true, canonicalDriverKey: entry.driverKey }
}

export function resetStorageHostForTests(): void {
  const state = getHostState()
  state.loadedDefinitions.clear()
  state.definitionLoads.clear()
  state.legacyDrivers.clear()
  state.credentialEnhancers.clear()
  state.staticDescriptors.clear()
  state.validatorBridges.clear()
}
