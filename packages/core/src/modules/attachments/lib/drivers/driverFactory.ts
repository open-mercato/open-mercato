import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import {
  ensureStorageProviderManifestLoaded,
  findCachedStorageProviderRegistration,
  isEnterpriseStorageEnabled,
  isRetiredStorageProviderKeySync,
  registerLegacyStorageDriver,
  registerStorageCredentialEnhancer,
  resolvePreloadedStorageProviderSync,
  resolveStorageProvider,
} from '@open-mercato/shared/lib/storage/storage-host'
import type { StorageDriver } from './types'
import { LocalStorageDriver } from './localDriver'
import { LegacyPublicStorageDriver } from './legacyPublicDriver'
import { canUseAttachmentPartition, resolveAttachmentPartition } from '../partitionScope'
import {
  AttachmentStorageConfigurationError,
  assertAttachmentStoragePartitionExists,
  getAttachmentStoragePolicy,
  validateAttachmentStorageConfiguration,
  type AttachmentStorageScope,
  type AttachmentStorageValidationStage,
} from './storageValidation'

const logger = createLogger('attachments').child({ component: 'storage-driver-factory' })

type DriverScope = AttachmentStorageScope
type CredentialEnhancer = (config: Record<string, unknown>, scope: DriverScope) => Promise<Record<string, unknown>>
type DriverFactory = (config: Record<string, unknown>) => StorageDriver

type ModuleRegistry = {
  drivers: Map<string, DriverFactory>
  enhancers: Map<string, CredentialEnhancer>
  warnedLegacyUnknownKeys: Set<string>
}
const REGISTRY_KEY = Symbol.for('@open-mercato/AttachmentStorageDrivers')

function moduleRegistry(): ModuleRegistry {
  const registry = globalThis as typeof globalThis & { [REGISTRY_KEY]?: ModuleRegistry }
  if (!registry[REGISTRY_KEY]) {
    registry[REGISTRY_KEY] = { drivers: new Map(), enhancers: new Map(), warnedLegacyUnknownKeys: new Set() }
  } else if (!registry[REGISTRY_KEY].warnedLegacyUnknownKeys) {
    registry[REGISTRY_KEY].warnedLegacyUnknownKeys = new Set()
  }
  return registry[REGISTRY_KEY]
}

function warnLegacyUnknownKeyFallback(driverKey: string, caller: string): void {
  const warned = moduleRegistry().warnedLegacyUnknownKeys
  const dedupeKey = `${caller}:${driverKey}`
  if (warned.has(dedupeKey)) return
  if (warned.size < 200) warned.add(dedupeKey)
  logger.warn(
    'Deprecated attachment storage fallback: unresolved storageDriver key fell back to local storage under legacy policy. ' +
      'Switch callers to explicit "local" or register the storage provider in src/providers/storage.ts before 0.13.0.',
    { caller, driverKey: driverKey.slice(0, 64) },
  )
}

function mapStorageDriverError(error: unknown): AttachmentStorageConfigurationError {
  if (error instanceof AttachmentStorageConfigurationError) return error
  if (isStorageDriverError(error)) {
    switch (error.code) {
      case 'edition_unavailable':
        return new AttachmentStorageConfigurationError('edition_unavailable')
      case 'not_registered':
      case 'provider_disabled':
        return new AttachmentStorageConfigurationError('unknown_driver')
      case 'invalid_config':
        return new AttachmentStorageConfigurationError('invalid_config')
      case 'scope_violation':
        return new AttachmentStorageConfigurationError('invalid_scope')
      default:
        return new AttachmentStorageConfigurationError('validator_rejected')
    }
  }
  return new AttachmentStorageConfigurationError('validator_rejected')
}

export function registerExternalStorageDriver(key: string, factory: DriverFactory): void {
  if (isRetiredStorageProviderKeySync(key)) {
    throw new AttachmentStorageConfigurationError('unknown_driver')
  }
  moduleRegistry().drivers.set(key, factory)
  try {
    registerLegacyStorageDriver(key, factory)
  } catch (err) {
    if (isStorageDriverError(err) && err.code === 'incompatible_driver') {
      moduleRegistry().drivers.delete(key)
      throw new AttachmentStorageConfigurationError('unknown_driver')
    }
  }
}

export function registerExternalCredentialEnhancer(key: string, enhancer: CredentialEnhancer): void {
  moduleRegistry().enhancers.set(key, enhancer)
  try {
    registerStorageCredentialEnhancer(key, enhancer)
  } catch {
    // Preserve compatibility for arbitrary test keys that don't match strict driverKey syntax
  }
}

export type AttachmentRecordStorageRef = {
  readonly partitionCode: string
  readonly storageDriver?: string | null
}

export class StorageDriverFactory {
  private readonly cache = new Map<string, StorageDriver>()
  private localDriver?: LocalStorageDriver
  private legacyPublicDriver?: LegacyPublicStorageDriver
  private readonly externalDrivers = new Map<string, DriverFactory>()
  private readonly credentialEnhancers = new Map<string, CredentialEnhancer>()

  constructor(private readonly em: EntityManager) {}

  registerDriver(key: string, factory: DriverFactory): void {
    if (isRetiredStorageProviderKeySync(key)) {
      throw new AttachmentStorageConfigurationError('unknown_driver')
    }
    this.externalDrivers.set(key, factory)
  }

  registerCredentialEnhancer(key: string, enhancer: CredentialEnhancer): void {
    this.credentialEnhancers.set(key, enhancer)
  }

  /**
   * Synchronously resolves a storage driver for an explicit driver key and config.
   *
   * @deprecated Implicit fallback to `local` for unresolved unknown driver keys under
   * `OM_ATTACHMENT_STORAGE_POLICY=legacy` is deprecated (earliest-removal=0.13.0).
   * Pass explicit `'local'` or register the provider in `src/providers/storage.ts`.
   * The `resolveForAttachment(storageDriver, configJson)` method signature itself remains supported.
   */
  resolveForAttachment(storageDriver: string, configJson?: Record<string, unknown> | null): StorageDriver {
    const config = configJson ?? {}
    if (typeof storageDriver === 'string' && isRetiredStorageProviderKeySync(storageDriver)) {
      throw new AttachmentStorageConfigurationError('unknown_driver')
    }

    const registration = typeof storageDriver === 'string' ? findCachedStorageProviderRegistration(storageDriver) : undefined
    if (registration && registration.edition === 'enterprise' && !isEnterpriseStorageEnabled()) {
      throw new AttachmentStorageConfigurationError('edition_unavailable')
    }

    this.validate(storageDriver, config, 'configured')
    this.validate(storageDriver, config, 'resolved')
    return this.resolveValidatedSync(storageDriver, config)
  }

  /**
   * Resolves a storage driver for a configured attachment partition.
   *
   * @deprecated Implicit fallback to `local` for unresolved unknown driver keys under
   * `OM_ATTACHMENT_STORAGE_POLICY=legacy` is deprecated (earliest-removal=0.13.0).
   * The `resolveForPartition(partitionCode, scope)` method signature itself remains supported.
   */
  async resolveForPartition(partitionCode: string, scope?: DriverScope): Promise<StorageDriver> {
    getAttachmentStoragePolicy()
    await ensureStorageProviderManifestLoaded()

    const partition = await resolveAttachmentPartition(this.em, partitionCode, scope)
    if (partition && !canUseAttachmentPartition(partition, scope)) {
      throw new AttachmentStorageConfigurationError('partition_missing')
    }
    assertAttachmentStoragePartitionExists(Boolean(partition))
    if (!partition) return this.localDriver ??= new LocalStorageDriver()

    let config: Record<string, unknown> = partition.configJson ?? {}
    const driverKey = partition.storageDriver ?? 'local'

    // Retired keys fail closed unconditionally before local I/O or legacy factories
    if (isRetiredStorageProviderKeySync(driverKey)) {
      throw new AttachmentStorageConfigurationError('unknown_driver')
    }

    // Check manifest registration and unconditional Enterprise edition gate BEFORE load/settings/create
    const registration = findCachedStorageProviderRegistration(driverKey)
    if (registration && registration.edition === 'enterprise' && !isEnterpriseStorageEnabled()) {
      throw new AttachmentStorageConfigurationError('edition_unavailable')
    }

    // Manifest-registered non-local drivers resolve lazily via storage-host unless overridden per-instance
    const hasExplicitLegacyFactory = this.externalDrivers.has(driverKey)
    if (registration && driverKey !== 'local' && !hasExplicitLegacyFactory) {
      if (scope && (!scope.tenantId || !scope.organizationId)) {
        if (getAttachmentStoragePolicy() === 'strict') {
          throw new AttachmentStorageConfigurationError('invalid_scope')
        }
      }
      const activeEnhancer = this.credentialEnhancers.get(driverKey) ?? moduleRegistry().enhancers.get(driverKey)
      try {
        return await resolveStorageProvider(driverKey, {
          scope: scope ?? undefined,
          config,
          partitionCode,
          namespace: partitionCode,
          trustedPartitionConfig: true,
          ...(activeEnhancer ? { credentialEnhancer: activeEnhancer } : {}),
        })
      } catch (error) {
        throw mapStorageDriverError(error)
      }
    }

    this.validate(partition.storageDriver, config, 'configured', partitionCode, scope)
    const activeEnhancer = this.credentialEnhancers.get(driverKey) ?? moduleRegistry().enhancers.get(driverKey)
    if (scope && activeEnhancer) {
      try {
        config = await activeEnhancer(config, scope)
      } catch (error) {
        if (getAttachmentStoragePolicy() === 'strict') {
          throw new AttachmentStorageConfigurationError('enhancement_failed')
        }
        throw error
      }
      this.validate(driverKey, config, 'resolved', partitionCode, scope)
      const externalFactory = this.externalDrivers.get(driverKey) ?? moduleRegistry().drivers.get(driverKey)
      if (externalFactory) return externalFactory(config)
    } else {
      this.validate(driverKey, config, 'resolved', partitionCode, scope)
    }
    return this.resolveValidatedAsync(driverKey, config, 'resolveForPartition')
  }

  /**
   * Resolves the storage driver matching a persisted attachment record.
   * Preserves historical `'local'` and `'legacyPublic'` reads/deletes after a partition
   * switches to a cloud provider, enforces retired-key and Enterprise edition gates fail-closed,
   * and rejects historical remote driver mismatches with `driver_mismatch`.
   */
  async resolveForAttachmentRecord(
    record: AttachmentRecordStorageRef,
    scope?: DriverScope,
  ): Promise<StorageDriver> {
    getAttachmentStoragePolicy()
    await ensureStorageProviderManifestLoaded()

    const explicitDriver = typeof record.storageDriver === 'string' && record.storageDriver.trim().length > 0
      ? record.storageDriver.trim()
      : null

    if (explicitDriver === 'legacyPublic') {
      return this.legacyPublicDriver ??= new LegacyPublicStorageDriver()
    }

    // Retired keys fail closed unconditionally before local I/O or metadata removal
    if (explicitDriver && isRetiredStorageProviderKeySync(explicitDriver)) {
      throw new AttachmentStorageConfigurationError('unknown_driver')
    }

    // Check Enterprise edition gate unconditionally for explicit record driver
    if (explicitDriver) {
      const explicitReg = findCachedStorageProviderRegistration(explicitDriver)
      if (explicitReg && explicitReg.edition === 'enterprise' && !isEnterpriseStorageEnabled()) {
        throw new AttachmentStorageConfigurationError('edition_unavailable')
      }
    }

    // Historical local attachments stay readable even after a partition switches to cloud storage
    if (explicitDriver === 'local') {
      return this.resolveLocalDriverAsync()
    }

    const partition = await resolveAttachmentPartition(this.em, record.partitionCode, scope)
    if (partition && !canUseAttachmentPartition(partition, scope)) {
      throw new AttachmentStorageConfigurationError('partition_missing')
    }
    assertAttachmentStoragePartitionExists(Boolean(partition))

    if (!explicitDriver || (partition && (partition.storageDriver ?? 'local') === explicitDriver)) {
      return this.resolveForPartition(record.partitionCode, scope)
    }

    if (partition && getAttachmentStoragePolicy() === 'strict') {
      if (typeof partition.storageDriver !== 'string' || partition.storageDriver.trim().length === 0) {
        throw new AttachmentStorageConfigurationError('driver_missing')
      }
      if (!this.isRegisteredDriverKey(partition.storageDriver)) {
        throw new AttachmentStorageConfigurationError('unknown_driver')
      }
    }

    // Explicit driver differs from partition's current driver (or partition is missing under legacy)
    const isKnownRemote = Boolean(
      findCachedStorageProviderRegistration(explicitDriver) ||
      this.externalDrivers.has(explicitDriver) ||
      moduleRegistry().drivers.has(explicitDriver),
    )

    if (isKnownRemote) {
      throw new AttachmentStorageConfigurationError('driver_mismatch')
    }

    // Unresolved key outside active & retired manifest keys
    if (getAttachmentStoragePolicy() === 'strict') {
      throw new AttachmentStorageConfigurationError('unknown_driver')
    }
    warnLegacyUnknownKeyFallback(explicitDriver, 'resolveForAttachmentRecord')
    return this.localDriver ??= new LocalStorageDriver()
  }

  private isRegisteredDriverKey(driverKey: unknown): boolean {
    if (typeof driverKey !== 'string' || !driverKey.trim()) return false
    if (isRetiredStorageProviderKeySync(driverKey)) return false
    if (driverKey === 'local' || driverKey === 'legacyPublic') return true
    if (this.externalDrivers.has(driverKey) || moduleRegistry().drivers.has(driverKey)) return true
    return Boolean(findCachedStorageProviderRegistration(driverKey))
  }

  private validate(
    driverKey: unknown,
    config: unknown,
    stage: AttachmentStorageValidationStage,
    partitionCode?: string,
    scope?: DriverScope,
  ): void {
    const registered = this.isRegisteredDriverKey(driverKey)
    validateAttachmentStorageConfiguration({ driverKey, config, stage, partitionCode, scope }, registered)
  }

  private async resolveLocalDriverAsync(): Promise<StorageDriver> {
    const localReg = findCachedStorageProviderRegistration('local')
    if (localReg) {
      try {
        return await resolveStorageProvider('local', { skipSecretKeyCheck: true })
      } catch {
        // Fall through to compatibility LocalStorageDriver bridge
      }
    }
    return this.localDriver ??= new LocalStorageDriver()
  }

  private resolveValidatedSync(driverKey: string, config: Record<string, unknown>): StorageDriver {
    if (driverKey === 'legacyPublic') return this.legacyPublicDriver ??= new LegacyPublicStorageDriver()
    if (driverKey === 'local') {
      try {
        const preloaded = resolvePreloadedStorageProviderSync('local', { config, trustedPartitionConfig: true })
        if (preloaded.status === 'resolved') return preloaded.driver
      } catch {
        // Fall through to compatibility LocalStorageDriver bridge
      }
      return this.localDriver ??= new LocalStorageDriver()
    }
    if (isRetiredStorageProviderKeySync(driverKey)) {
      throw new AttachmentStorageConfigurationError('unknown_driver')
    }

    const externalFactory = this.externalDrivers.get(driverKey) ?? moduleRegistry().drivers.get(driverKey)
    if (externalFactory) {
      const cacheKey = `${driverKey}:${JSON.stringify(config)}`
      const cached = this.cache.get(cacheKey)
      if (cached) return cached
      const driver = externalFactory(config)
      this.cache.set(cacheKey, driver)
      return driver
    }

    try {
      const preloaded = resolvePreloadedStorageProviderSync(driverKey, { config, trustedPartitionConfig: true })
      if (preloaded.status === 'resolved') return preloaded.driver
      if (preloaded.status === 'not_loaded') {
        throw new AttachmentStorageConfigurationError('driver_not_loaded')
      }
    } catch (error) {
      throw mapStorageDriverError(error)
    }

    warnLegacyUnknownKeyFallback(driverKey, 'resolveForAttachment')
    return this.localDriver ??= new LocalStorageDriver()
  }

  private async resolveValidatedAsync(
    driverKey: string,
    config: Record<string, unknown>,
    caller: string,
  ): Promise<StorageDriver> {
    if (driverKey === 'legacyPublic') return this.legacyPublicDriver ??= new LegacyPublicStorageDriver()
    if (driverKey === 'local') {
      return this.resolveLocalDriverAsync()
    }
    if (isRetiredStorageProviderKeySync(driverKey)) {
      throw new AttachmentStorageConfigurationError('unknown_driver')
    }
    const externalFactory = this.externalDrivers.get(driverKey) ?? moduleRegistry().drivers.get(driverKey)
    if (externalFactory) {
      const cacheKey = `${driverKey}:${JSON.stringify(config)}`
      const cached = this.cache.get(cacheKey)
      if (cached) return cached
      const driver = externalFactory(config)
      this.cache.set(cacheKey, driver)
      return driver
    }
    warnLegacyUnknownKeyFallback(driverKey, caller)
    return this.localDriver ??= new LocalStorageDriver()
  }
}
