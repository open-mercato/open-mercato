import { vaultDekCacheExpiresAt, type VaultTenantDek } from '@open-mercato/kms-driver-vault/client'
import { notifyDekInvalidated } from './dekInvalidation'
import type { KmsService, TenantDek } from './kms'
import { TenantDataEncryptionError, TenantDataEncryptionErrorCode } from './aes'
import { isEncryptionDebugEnabled, isTenantDataEncryptionEnabled } from './toggles'
import { parseBooleanToken, parseBooleanWithDefault } from '../boolean'
import { createLogger } from '../logger'

/**
 * Pluggable KMS driver host (spec `.ai/specs/2026-11-25-pluggable-kms-drivers.md`).
 *
 * An app registers npm packages in `src/providers/kms.ts` (`kmsDrivers`) and selects one with
 * `OM_KMS_DRIVER=<id>`. With the selector unset nothing here runs and `createKmsService()` keeps
 * the legacy Vault / derived-key / disabled selection.
 */

export const KMS_DRIVER_CONTRACT_VERSION = 1 as const
export const KMS_DRIVER_ENV = 'OM_KMS_DRIVER'
export const KMS_DRIVER_STARTUP_TIMEOUT_ENV = 'OM_KMS_DRIVER_STARTUP_TIMEOUT_MS'
export const KMS_DRIVER_PROBE_TIMEOUT_ENV = 'OM_KMS_DRIVER_PROBE_TIMEOUT_MS'
export const KMS_DRIVER_PROBE_CACHE_ENV = 'OM_KMS_DRIVER_PROBE_CACHE_MS'

const RESERVED_NAMESPACE = 'open-mercato'
const FIRST_PARTY_PACKAGE_SCOPE = '@open-mercato/'
const DRIVER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000
const DEFAULT_PROBE_TIMEOUT_MS = 2_000
const DEFAULT_PROBE_CACHE_MS = 5_000
const DEK_BYTE_LENGTH = 32

export type KmsDriverEdition = 'oss' | 'enterprise'

export type KmsDriverErrorCode =
  | 'invalid_selection'
  | 'encryption_disabled'
  | 'invalid_registration'
  | 'duplicate_id'
  | 'reserved_id'
  | 'not_registered'
  | 'incompatible_contract'
  | 'edition_unavailable'
  | 'load_failed'
  | 'descriptor_mismatch'
  | 'invalid_settings'
  | 'unavailable'
  | 'not_initialized'
  | 'closed'
  | 'binding_mismatch'
  | 'maintenance_fenced'
  | 'binding_unreadable'

export type KmsDriverSettingsIssue = { path: string; code: string }

/** Host-authored configuration failure. Messages never echo settings values or dependency error bodies. */
export class KmsDriverError extends Error {
  readonly code: KmsDriverErrorCode
  readonly issues: ReadonlyArray<KmsDriverSettingsIssue>

  constructor(
    code: KmsDriverErrorCode,
    message: string,
    options: { cause?: unknown; issues?: ReadonlyArray<KmsDriverSettingsIssue> } = {},
  ) {
    super(message)
    this.name = 'KmsDriverError'
    this.code = code
    this.issues = options.issues ?? []
    if (options.cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false, configurable: true })
    }
  }
}

export function isKmsDriverError(error: unknown): error is KmsDriverError {
  return error instanceof KmsDriverError
    || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'KmsDriverError')
}

type SettingsParseIssue = { path: ReadonlyArray<PropertyKey>; code: string }
type SettingsParseResult<TSettings> =
  | { success: true; data: TSettings }
  | { success: false; error: { issues: ReadonlyArray<SettingsParseIssue> } }

/** Structural settings schema; a Zod schema satisfies it. */
export type KmsDriverSettingsSchema<TSettings> = {
  safeParse(input: unknown): SettingsParseResult<TSettings>
}

export type KmsDriverLogger = {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
}

/** Narrow host services a driver factory receives — never a request container or the raw environment. */
export type KmsDriverHost = {
  signal: AbortSignal
  deadlineMs: number
  logger: KmsDriverLogger
  debug: boolean
}

export type KmsDriverProbeOptions = { signal: AbortSignal; deadlineMs: number }

export type KmsDriverInstance = {
  service: KmsService
  probe(options: KmsDriverProbeOptions): Promise<void>
  close(): Promise<void> | void
}

export type KmsDriverMaintenanceHandleOptions = {
  tenantIds: ReadonlyArray<string>
  host: KmsDriverHost
  env?: KmsDriverEnv
}

export type KmsDriverDefinition<TSettings = unknown> = {
  contractVersion: typeof KMS_DRIVER_CONTRACT_VERSION
  id: string
  edition: KmsDriverEdition
  settingsSchema: KmsDriverSettingsSchema<TSettings>
  create(settings: TSettings, host: KmsDriverHost): Promise<KmsDriverInstance> | KmsDriverInstance
  /**
   * Optional read-only maintenance handle used by protected rotation verification to unwrap
   * pinned envelopes for a specific profile without triggering active serving-binding checks.
   */
  createMaintenanceHandle?(
    settings: TSettings,
    options: KmsDriverMaintenanceHandleOptions,
  ): Promise<KmsDriverInstance> | KmsDriverInstance
}

export type KmsDriverPackageMetadata = {
  name: string
  version?: string
  openMercato?: {
    kmsDriver?: {
      contractVersion?: unknown
      id?: unknown
      edition?: unknown
    }
  }
}

export type KmsDriverRegistrationInput = {
  packageMetadata: unknown
  load: () => Promise<KmsDriverDefinition>
  settings: () => unknown
}

export type KmsDriverRegistration = {
  readonly id: string
  readonly edition: KmsDriverEdition
  readonly contractVersion: typeof KMS_DRIVER_CONTRACT_VERSION
  readonly packageName: string
  readonly load: () => Promise<KmsDriverDefinition>
  readonly settings: () => unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEdition(value: unknown): value is KmsDriverEdition {
  return value === 'oss' || value === 'enterprise'
}

export function isValidKmsDriverId(value: unknown): value is string {
  return typeof value === 'string' && DRIVER_ID_PATTERN.test(value)
}

function driverNamespace(id: string): string {
  return id.slice(0, id.indexOf('/'))
}

function assertDescriptorShape(
  value: { contractVersion?: unknown; id?: unknown; edition?: unknown },
  code: KmsDriverErrorCode,
  subject: string,
): { contractVersion: typeof KMS_DRIVER_CONTRACT_VERSION; id: string; edition: KmsDriverEdition } {
  if (value.contractVersion !== KMS_DRIVER_CONTRACT_VERSION) {
    throw new KmsDriverError('incompatible_contract', `[internal] ${subject} declares an unsupported KMS driver contract version.`)
  }
  if (!isValidKmsDriverId(value.id)) {
    throw new KmsDriverError(code, `[internal] ${subject} declares an invalid KMS driver id.`)
  }
  if (!isEdition(value.edition)) {
    throw new KmsDriverError(code, `[internal] ${subject} declares an invalid KMS driver edition.`)
  }
  return { contractVersion: KMS_DRIVER_CONTRACT_VERSION, id: value.id, edition: value.edition }
}

/** Declare a KMS driver package's descriptor. Pure: validates the static shape only. */
export function defineKmsDriver<TSettings>(definition: KmsDriverDefinition<TSettings>): KmsDriverDefinition<TSettings> {
  assertDescriptorShape(definition, 'invalid_registration', 'The KMS driver descriptor')
  if (!definition.settingsSchema || typeof definition.settingsSchema.safeParse !== 'function') {
    throw new KmsDriverError('invalid_registration', '[internal] The KMS driver descriptor needs a settings schema with safeParse().')
  }
  if (typeof definition.create !== 'function') {
    throw new KmsDriverError('invalid_registration', '[internal] The KMS driver descriptor needs a create() factory.')
  }
  return Object.freeze({ ...definition })
}

/**
 * Declare an app-owned registration. Reads the driver identity from the package's static
 * `package.json` (`openMercato.kmsDriver`) so selection and edition checks run before any driver
 * code is evaluated. Side-effect free: neither `load` nor `settings` is called here.
 */
export function defineKmsDriverRegistration(input: KmsDriverRegistrationInput): KmsDriverRegistration {
  if (!isRecord(input)) {
    throw new KmsDriverError('invalid_registration', '[internal] A KMS driver registration must be an object.')
  }
  const metadata = input.packageMetadata
  if (!isRecord(metadata) || typeof metadata.name !== 'string' || metadata.name.trim().length === 0) {
    throw new KmsDriverError('invalid_registration', '[internal] A KMS driver registration needs the package.json metadata of its package.')
  }
  const packageName = metadata.name
  const openMercato = isRecord(metadata.openMercato) ? metadata.openMercato : null
  const descriptor = openMercato && isRecord(openMercato.kmsDriver) ? openMercato.kmsDriver : null
  if (!descriptor) {
    throw new KmsDriverError('invalid_registration', `[internal] Package ${packageName} does not declare openMercato.kmsDriver metadata.`)
  }
  const identity = assertDescriptorShape(descriptor, 'invalid_registration', `Package ${packageName}`)
  if (driverNamespace(identity.id) === RESERVED_NAMESPACE && !packageName.startsWith(FIRST_PARTY_PACKAGE_SCOPE)) {
    throw new KmsDriverError('reserved_id', `[internal] The ${RESERVED_NAMESPACE}/ KMS driver namespace is reserved for first-party packages.`)
  }
  if (typeof input.load !== 'function') {
    throw new KmsDriverError('invalid_registration', `[internal] The ${identity.id} registration needs a load() function.`)
  }
  if (typeof input.settings !== 'function') {
    throw new KmsDriverError('invalid_registration', `[internal] The ${identity.id} registration needs a settings() function.`)
  }
  return Object.freeze({
    id: identity.id,
    edition: identity.edition,
    contractVersion: identity.contractVersion,
    packageName,
    load: input.load,
    settings: input.settings,
  })
}

function isRegistration(value: unknown): value is KmsDriverRegistration {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.packageName === 'string'
    && typeof value.load === 'function'
    && typeof value.settings === 'function'
}

/**
 * Validate a registration list: every entry must come from `defineKmsDriverRegistration` and ids
 * must be unique. Called only once a driver is selected.
 */
export function validateKmsDriverRegistrations(registrations: ReadonlyArray<unknown>): KmsDriverRegistration[] {
  const seen = new Set<string>()
  const valid: KmsDriverRegistration[] = []
  for (const entry of registrations) {
    if (!isRegistration(entry)) {
      throw new KmsDriverError(
        'invalid_registration',
        '[internal] Every kmsDrivers entry must be created with defineKmsDriverRegistration().',
      )
    }
    const identity = assertDescriptorShape(entry, 'invalid_registration', `The ${String(entry.id)} registration`)
    if (driverNamespace(identity.id) === RESERVED_NAMESPACE && !entry.packageName.startsWith(FIRST_PARTY_PACKAGE_SCOPE)) {
      throw new KmsDriverError('reserved_id', `[internal] The ${RESERVED_NAMESPACE}/ KMS driver namespace is reserved for first-party packages.`)
    }
    if (seen.has(identity.id)) {
      throw new KmsDriverError('duplicate_id', `[internal] The KMS driver id ${identity.id} is registered more than once.`)
    }
    seen.add(identity.id)
    valid.push(entry)
  }
  return valid
}

export type KmsDriverEnv = Record<string, string | undefined>

/**
 * The explicitly selected driver id, or `null` when `OM_KMS_DRIVER` is unset. A set-but-blank or
 * malformed value is a configuration error rather than "unset".
 */
export function readSelectedKmsDriverId(env: KmsDriverEnv = process.env): string | null {
  const raw = env[KMS_DRIVER_ENV]
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new KmsDriverError(
      'invalid_selection',
      `[internal] ${KMS_DRIVER_ENV} is set but empty. Remove it or name a registered driver id such as open-mercato/vault.`,
    )
  }
  if (!isValidKmsDriverId(trimmed)) {
    throw new KmsDriverError(
      'invalid_selection',
      `[internal] ${KMS_DRIVER_ENV} must name a registered driver id such as open-mercato/vault.`,
    )
  }
  return trimmed
}

export type KmsDriverManifest = { kmsDrivers?: unknown; kmsMaintenanceProfiles?: unknown }
type KmsDriverManifestLoader = () => Promise<KmsDriverManifest>

export type KmsMaintenanceProfileInput = {
  driverId: string
  settingsRevision?: string
  settings: () => unknown
}

export type KmsMaintenanceProfile = {
  readonly driverId: string
  readonly settingsRevision: string
  readonly settings: () => unknown
}

const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,127}$/

export function isValidKmsMaintenanceProfileName(value: unknown): value is string {
  return typeof value === 'string' && PROFILE_NAME_PATTERN.test(value)
}

/**
 * Declare an app-owned maintenance profile referencing a registered driver id with its own
 * settings callback (e.g. separate source and target profiles during offline rewrap/rotation).
 * Side-effect free: `settings` is only evaluated when that profile is explicitly selected.
 */
export function defineKmsMaintenanceProfile(input: KmsMaintenanceProfileInput): KmsMaintenanceProfile {
  if (!isRecord(input)) {
    throw new KmsDriverError('invalid_registration', '[internal] A KMS maintenance profile must be an object.')
  }
  if (!isValidKmsDriverId(input.driverId)) {
    throw new KmsDriverError('invalid_registration', '[internal] A KMS maintenance profile requires a valid driverId.')
  }
  if (input.settingsRevision !== undefined && (typeof input.settingsRevision !== 'string' || !input.settingsRevision.trim())) {
    throw new KmsDriverError('invalid_registration', '[internal] A KMS maintenance profile settingsRevision must be a non-empty string.')
  }
  if (typeof input.settings !== 'function') {
    throw new KmsDriverError('invalid_registration', '[internal] A KMS maintenance profile requires a settings() function.')
  }
  return Object.freeze({
    driverId: input.driverId,
    settingsRevision: input.settingsRevision?.trim() || 'v1',
    settings: input.settings,
  })
}

function isMaintenanceProfile(value: unknown): value is KmsMaintenanceProfile {
  return isRecord(value)
    && isValidKmsDriverId(value.driverId)
    && typeof value.settingsRevision === 'string'
    && value.settingsRevision.trim().length > 0
    && typeof value.settings === 'function'
}

export function validateKmsMaintenanceProfiles(
  profiles: unknown,
): Record<string, KmsMaintenanceProfile> {
  if (profiles === undefined || profiles === null) return {}
  if (!isRecord(profiles)) {
    throw new KmsDriverError(
      'invalid_registration',
      '[internal] kmsMaintenanceProfiles must be a plain record keyed by profile name.',
    )
  }
  const valid: Record<string, KmsMaintenanceProfile> = {}
  for (const [name, entry] of Object.entries(profiles)) {
    if (!isValidKmsMaintenanceProfileName(name)) {
      throw new KmsDriverError(
        'invalid_registration',
        '[internal] A KMS maintenance profile name has an invalid format.',
      )
    }
    if (!isMaintenanceProfile(entry)) {
      throw new KmsDriverError(
        'invalid_registration',
        `[internal] Maintenance profile "${name}" must be created with defineKmsMaintenanceProfile().`,
      )
    }
    valid[name] = entry
  }
  return valid
}

export function readKmsDriverManifest(manifest: KmsDriverManifest): unknown[] {
  if (!isRecord(manifest) || !Array.isArray(manifest.kmsDrivers)) {
    throw new KmsDriverError(
      'invalid_registration',
      '[internal] The KMS driver manifest must export a kmsDrivers array. Run yarn generate and check src/providers/kms.ts.',
    )
  }
  return manifest.kmsDrivers
}

export function readKmsMaintenanceProfiles(manifest: KmsDriverManifest): Record<string, KmsMaintenanceProfile> {
  if (!isRecord(manifest) || manifest.kmsMaintenanceProfiles === undefined) return {}
  return validateKmsMaintenanceProfiles(manifest.kmsMaintenanceProfiles)
}

export type KmsDatabaseBindingState = (
  | { status: 'absent' }
  | { status: 'unadopted' }
  | {
      status: 'fenced'
      reason?: string | null
      checkpointId?: string | null
    }
  | {
      status: 'active'
      driverId: string
      edition?: KmsDriverEdition
      profileId?: string | null
      deploymentNamespace?: string | null
      epoch: number
    }
) & { scopeProvisioningIdentity?: string }

export type KmsDatabaseBindingCheckContext = {
  env: KmsDriverEnv
  selectedDriverId: string | null
  enterpriseEnabled: boolean
  signal: AbortSignal
  deadlineMs: number
}

export type KmsDatabaseBindingChecker = (
  context: KmsDatabaseBindingCheckContext,
) => Promise<KmsDatabaseBindingState>

export type KmsDatabaseBindingQueryRow = {
  status?: unknown
  driver_id?: unknown
  edition?: unknown
  profile_id?: unknown
  deployment_namespace?: unknown
  epoch?: unknown
  maintenance_fence_reason?: unknown
  maintenance_checkpoint_id?: unknown
}

export type KmsDatabaseBindingQueryExecutor = (
  sql: string,
  params?: readonly unknown[],
) => Promise<ReadonlyArray<KmsDatabaseBindingQueryRow>>

export const DEFAULT_KMS_BINDING_TABLE = 'enterprise_kms_bindings'
const SQL_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/

function isPgUndefinedTableError(error: unknown): boolean {
  if (!isRecord(error)) return false
  if (error.code === '42P01') return true
  if (isRecord(error.cause) && error.cause.code === '42P01') return true
  return false
}

/**
 * Provider-neutral probe of the optional deployment binding table.
 * Returns `{ status: 'absent' }` when the table does not exist (PostgreSQL `42P01`),
 * `{ status: 'unadopted' }` when no active/fenced binding exists, and never requires
 * any commercial driver code to detect an opted-in or maintenance-fenced database.
 */
export async function probeOptionalKmsDatabaseBinding(
  query: KmsDatabaseBindingQueryExecutor,
  options: { tableName?: string } = {},
): Promise<KmsDatabaseBindingState> {
  const tableName = options.tableName ?? DEFAULT_KMS_BINDING_TABLE
  if (!SQL_IDENTIFIER_PATTERN.test(tableName)) {
    throw new KmsDriverError('binding_unreadable', '[internal] Invalid KMS binding table identifier.')
  }
  let rows: ReadonlyArray<KmsDatabaseBindingQueryRow>
  try {
    rows = await query(
      `select status, driver_id, edition, profile_id, deployment_namespace, epoch, maintenance_fence_reason, maintenance_checkpoint_id from ${tableName} order by epoch desc limit 2`,
    )
  } catch (error) {
    if (isPgUndefinedTableError(error)) return { status: 'absent' }
    throw new KmsDriverError(
      'binding_unreadable',
      '[internal] The deployment KMS binding table could not be read.',
      { cause: error },
    )
  }
  if (!Array.isArray(rows) || rows.length === 0) return { status: 'unadopted' }
  if (rows.length > 1) {
    throw new KmsDriverError(
      'binding_unreadable',
      '[internal] The deployment KMS binding table contains multiple binding rows.',
    )
  }
  const row = rows[0]
  const rawStatus = typeof row.status === 'string' ? row.status.trim() : ''
  if (rawStatus === 'unadopted') return { status: 'unadopted' }
  if (rawStatus === 'fenced') {
    return {
      status: 'fenced',
      reason: typeof row.maintenance_fence_reason === 'string' ? row.maintenance_fence_reason : null,
      checkpointId: typeof row.maintenance_checkpoint_id === 'string' ? row.maintenance_checkpoint_id : null,
    }
  }
  if (rawStatus === 'active') {
    const driverId = typeof row.driver_id === 'string' ? row.driver_id.trim() : ''
    const epoch = typeof row.epoch === 'number'
      ? row.epoch
      : typeof row.epoch === 'string' && /^\d+$/.test(row.epoch)
        ? Number.parseInt(row.epoch, 10)
        : Number.NaN
    if (!isValidKmsDriverId(driverId) || !Number.isSafeInteger(epoch) || epoch < 1) {
      throw new KmsDriverError(
        'binding_unreadable',
        '[internal] The active deployment KMS binding record is malformed.',
      )
    }
    const edition = isEdition(row.edition) ? row.edition : undefined
    return {
      status: 'active',
      driverId,
      ...(edition ? { edition } : {}),
      profileId: typeof row.profile_id === 'string' ? row.profile_id : null,
      deploymentNamespace: typeof row.deployment_namespace === 'string' ? row.deployment_namespace : null,
      epoch,
    }
  }
  throw new KmsDriverError(
    'binding_unreadable',
    '[internal] The deployment KMS binding record has an unrecognized status.',
  )
}

/**
 * Validate a database binding state against the current runtime selection and activation flags.
 * Throws a sanitized `KmsDriverError` if the database is maintenance-fenced or bound to a
 * different driver/edition.
 */
export function assertKmsDatabaseBindingCompatible(
  binding: KmsDatabaseBindingState,
  context: {
    selectedDriverId: string | null
    enterpriseEnabled: boolean
    encryptionEnabled: boolean
  },
): void {
  if (!isRecord(binding) || typeof binding.status !== 'string') {
    throw new KmsDriverError('binding_unreadable', '[internal] The deployment KMS binding check returned an invalid state.')
  }
  if (binding.status === 'absent' || binding.status === 'unadopted') return
  if (binding.status === 'fenced') {
    throw new KmsDriverError(
      'maintenance_fenced',
      '[internal] This deployment database is fenced for KMS maintenance. Complete or recover the active maintenance run before starting serving processes.',
    )
  }
  if (binding.status === 'active') {
    if (!isValidKmsDriverId(binding.driverId)) {
      throw new KmsDriverError('binding_unreadable', '[internal] The deployment KMS binding specifies an invalid driver id.')
    }
    if (!context.encryptionEnabled) {
      throw new KmsDriverError(
        'encryption_disabled',
        `[internal] This deployment database is bound to KMS driver ${binding.driverId}, so TENANT_DATA_ENCRYPTION cannot be disabled.`,
      )
    }
    if (binding.edition === 'enterprise' && !context.enterpriseEnabled) {
      throw new KmsDriverError(
        'edition_unavailable',
        `[internal] This deployment database is bound to Enterprise KMS driver ${binding.driverId} and requires Enterprise activation (OM_ENABLE_ENTERPRISE_MODULES).`,
      )
    }
    if (context.selectedDriverId !== binding.driverId) {
      throw new KmsDriverError(
        'binding_mismatch',
        `[internal] This deployment database is bound to KMS driver ${binding.driverId}, but ${KMS_DRIVER_ENV} is ${context.selectedDriverId ?? 'unset'}.`,
      )
    }
    return
  }
  throw new KmsDriverError('binding_unreadable', '[internal] The deployment KMS binding check returned an unknown status.')
}

class SelectedKmsDriverService implements KmsService {
  private closed = false
  readonly getTenantReadDeks?: KmsService['getTenantReadDeks']
  readonly provisionNewScopeDek?: KmsService['provisionNewScopeDek']
  readonly scopeProvisioningIdentity?: string
  readonly readKeyListingIsComplete = true

  constructor(
    private readonly driverId: string,
    private readonly inner: KmsService,
  ) {
    if (typeof inner.getTenantReadDeks === 'function') {
      const readDeks = inner.getTenantReadDeks.bind(inner)
      this.getTenantReadDeks = async (tenantId) => {
        const deks = await this.call(() => readDeks(tenantId))
        if (!Array.isArray(deks)) throw unavailableError(this.driverId, 'invalid_key')
        return deks.map((dek) => this.validate(dek, tenantId))
      }
    }
    if (typeof inner.provisionNewScopeDek === 'function') {
      this.scopeProvisioningIdentity = inner.scopeProvisioningIdentity
      const provision = inner.provisionNewScopeDek.bind(inner)
      this.provisionNewScopeDek = async (keyId) => {
        const dek = await this.call(() => provision(keyId))
        return this.validate(dek, keyId)
      }
    }
  }

  markClosed(): void {
    this.closed = true
  }

  /**
   * A selected driver must never report itself unhealthy: several legacy guards read
   * `isHealthy() === false` as "encryption paused" and would write plaintext. Dependency failures
   * surface as thrown `KMS_UNAVAILABLE` errors instead, and readiness is reported by
   * `probeKmsDriverReadiness()`.
   */
  isHealthy(): boolean {
    this.ensureOpen()
    return true
  }

  private ensureOpen(): void {
    if (this.closed) throw unavailableError(this.driverId, 'closed')
  }

  private validate(dek: TenantDek, tenantId: string): TenantDek {
    if (!isRecord(dek) || dek.tenantId !== tenantId || !isDekKey(dek.key)) {
      throw unavailableError(this.driverId, 'invalid_key')
    }
    const validated: VaultTenantDek = {
      tenantId,
      key: dek.key,
      fetchedAt: typeof dek.fetchedAt === 'number' ? dek.fetchedAt : Date.now(),
    }
    const expiresAt = (dek as VaultTenantDek)[vaultDekCacheExpiresAt]
    if (this.driverId === 'open-mercato/vault' && expiresAt !== undefined) {
      validated[vaultDekCacheExpiresAt] = expiresAt
    }
    return validated
  }

  private async call<T>(op: () => Promise<T>): Promise<T> {
    this.ensureOpen()
    try {
      return await op()
    } catch (error) {
      if (error instanceof TenantDataEncryptionError) throw error
      throw unavailableError(this.driverId, 'dependency', error)
    }
  }

  async getTenantDek(tenantId: string): Promise<TenantDek | null> {
    const dek = await this.call(() => this.inner.getTenantDek(tenantId))
    return dek === null ? null : this.validate(dek, tenantId)
  }

  async createTenantDek(tenantId: string): Promise<TenantDek | null> {
    const dek = await this.call(() => this.inner.createTenantDek(tenantId))
    if (dek === null) throw unavailableError(this.driverId, 'not_provisioned')
    return this.validate(dek, tenantId)
  }

  getCachedTenantDek(tenantId: string): TenantDek | null {
    if (this.closed || typeof this.inner.getCachedTenantDek !== 'function') return null
    const dek = this.inner.getCachedTenantDek(tenantId)
    return dek === null ? null : this.validate(dek, tenantId)
  }

  invalidateDek(tenantId: string): void {
    this.inner.invalidateDek?.(tenantId)
    notifyDekInvalidated(tenantId)
  }
}

export function isDekKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  const decoded = Buffer.from(value, 'base64')
  return decoded.length === DEK_BYTE_LENGTH && decoded.toString('base64') === value
}

function unavailableError(driverId: string, reason: string, cause?: unknown): TenantDataEncryptionError {
  const error = new TenantDataEncryptionError(
    TenantDataEncryptionErrorCode.KMS_UNAVAILABLE,
    `[internal] The selected KMS driver ${driverId} could not provide the tenant key (${reason}).`,
  )
  if (cause !== undefined) {
    Object.defineProperty(error, 'cause', { value: cause, enumerable: false, configurable: true })
  }
  return error
}

type ActiveKmsDriver = {
  id: string
  edition: KmsDriverEdition
  instance: KmsDriverInstance
  service: SelectedKmsDriverService
}

type ProbeState = { pending: Promise<void> | null; checkedAt: number; failure: KmsDriverError | null }

type KmsDriverState = {
  registrations: ReadonlyArray<unknown>
  maintenanceProfiles: Record<string, KmsMaintenanceProfile>
  bindingChecker: KmsDatabaseBindingChecker | null
  bindingVerified: { checker: KmsDatabaseBindingChecker; key: string; promise: Promise<string | undefined> } | null
  manifest: { load: KmsDriverManifestLoader; pending?: Promise<void>; loaded?: boolean } | null
  pending: { id: string; promise: Promise<PreparedKmsDriver> } | null
  active: ActiveKmsDriver | null
  probe: ProbeState
  epoch: number
}

const STATE_KEY = Symbol.for('@open-mercato/shared/kms-driver')

type GlobalWithKmsDriverState = typeof globalThis & { [STATE_KEY]?: KmsDriverState }

function createState(): KmsDriverState {
  return {
    registrations: [],
    maintenanceProfiles: {},
    bindingChecker: null,
    bindingVerified: null,
    manifest: null,
    pending: null,
    active: null,
    probe: { pending: null, checkedAt: 0, failure: null },
    epoch: 0,
  }
}

function state(): KmsDriverState {
  const scope = globalThis as GlobalWithKmsDriverState
  scope[STATE_KEY] ??= createState()
  return scope[STATE_KEY]
}

const logger = createLogger('shared').child({ component: 'kms-driver' })

/** Register the app's `kmsDrivers` list (Node bootstrap and tests). Replaces a manifest loader. */
export function setKmsDriverRegistrations(registrations: ReadonlyArray<unknown>): void {
  const current = state()
  current.manifest = null
  current.registrations = [...registrations]
}

/** Register optional app maintenance profiles keyed by exact profile name. */
export function setKmsMaintenanceProfiles(profiles: Record<string, unknown>): void {
  const current = state()
  current.maintenanceProfiles = validateKmsMaintenanceProfiles(profiles)
}

export function getKmsMaintenanceProfiles(): Readonly<Record<string, KmsMaintenanceProfile>> {
  return state().maintenanceProfiles
}

/**
 * Register a provider-neutral optional database binding checker executed during `prepareKmsDriver`
 * before selecting either the legacy path or an explicit npm driver.
 */
export function registerKmsDatabaseBindingChecker(checker: KmsDatabaseBindingChecker | null): void {
  const current = state()
  current.bindingChecker = checker
  current.bindingVerified = null
}

export function getKmsDatabaseBindingChecker(): KmsDatabaseBindingChecker | null {
  return state().bindingChecker
}

/** The web bootstrap supplies a bundler-visible import of the generated manifest without evaluating it. */
export function setKmsDriverManifestLoader(load: KmsDriverManifestLoader): void {
  const current = state()
  if (current.manifest && (current.manifest.load === load || process.env.NODE_ENV === 'production')) return
  current.manifest = { load }
  current.registrations = []
  current.maintenanceProfiles = {}
}

export function getKmsDriverRegistrations(): ReadonlyArray<unknown> {
  return state().registrations
}

export type PreparedKmsDriver =
  | { kind: 'legacy' }
  | { kind: 'driver'; id: string; edition: KmsDriverEdition }

export type PrepareKmsDriverOptions = {
  env?: KmsDriverEnv
  enterpriseEnabled?: boolean
  startupTimeoutMs?: number
  bindingChecker?: KmsDatabaseBindingChecker | null
}

function readPositiveInt(env: KmsDriverEnv, name: string, fallback: number): number {
  const raw = env[name]
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

async function withDeadline<T>(
  deadlineMs: number,
  run: (signal: AbortSignal) => Promise<T>,
  onLateResult?: (value: T) => void,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const operation = Promise.resolve().then(() => run(controller.signal))
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
      reject(new KmsDriverError('unavailable', '[internal] The KMS driver did not answer before its deadline.'))
    }, deadlineMs)
  })
  try {
    return await Promise.race([operation, timeout])
  } finally {
    if (timer) clearTimeout(timer)
    if (timedOut && onLateResult) {
      operation.then(onLateResult, () => undefined)
    }
  }
}

async function closeQuietly(
  driverId: string,
  instance: KmsDriverInstance,
  timeoutMs = readPositiveInt(process.env, KMS_DRIVER_STARTUP_TIMEOUT_ENV, DEFAULT_STARTUP_TIMEOUT_MS),
): Promise<void> {
  try {
    await withDeadline(timeoutMs, () => Promise.resolve(instance.close()))
  } catch {
    logger.warn('KMS driver close failed', { driver: driverId })
  }
}

function isEncryptionEnabledInEnv(env: KmsDriverEnv): boolean {
  if (env === process.env) return isTenantDataEncryptionEnabled()
  const raw = env.TENANT_DATA_ENCRYPTION
  if (raw === undefined) return true
  const trimmed = raw.trim()
  if (!trimmed) return true
  const parsed = parseBooleanToken(trimmed)
  return parsed === null ? true : parsed
}

function isEncryptionDebugEnabledInEnv(env: KmsDriverEnv): boolean {
  if (env === process.env) return isEncryptionDebugEnabled()
  return parseBooleanToken(env.TENANT_DATA_ENCRYPTION_DEBUG ?? '') === true
}

async function loadManifestIfNeeded(current: KmsDriverState, expiresAt: number): Promise<void> {
  while (current.manifest && !current.manifest.loaded) {
    const manifest = current.manifest
    manifest.pending ??= withDeadline(remainingStartupMs(expiresAt), () => manifest.load())
      .then((loaded) => {
        if (current.manifest !== manifest) return
        current.registrations = readKmsDriverManifest(loaded)
        current.maintenanceProfiles = readKmsMaintenanceProfiles(loaded)
        manifest.loaded = true
      })
      .catch((error: unknown) => {
        if (current.manifest === manifest) manifest.pending = undefined
        throw isKmsDriverError(error)
          ? error
          : new KmsDriverError('load_failed', '[internal] The KMS driver manifest could not be loaded. Check src/providers/kms.ts.', { cause: error })
      })
    await manifest.pending
  }
}

function sanitizeIssues(issues: ReadonlyArray<SettingsParseIssue>): KmsDriverSettingsIssue[] {
  return issues.map((issue) => ({
    path: issue.path.map((segment) => (typeof segment === 'symbol' ? '?' : String(segment))).join('.') || '(root)',
    code: String(issue.code),
  }))
}

function remainingStartupMs(expiresAt: number): number {
  const remaining = expiresAt - Date.now()
  if (remaining <= 0) throw new KmsDriverError('unavailable', '[internal] The KMS driver did not answer before its deadline.')
  return remaining
}

function assertScopeProvisioningIdentity(expected: string | undefined, actual: string | undefined): void {
  if (expected !== undefined && expected !== actual) {
    throw new KmsDriverError('binding_mismatch', '[internal] The KMS scope provisioning binding does not match the selected configuration.')
  }
}

async function activate(
  id: string,
  options: PrepareKmsDriverOptions,
  env: KmsDriverEnv,
  scopeProvisioningIdentity: string | undefined,
): Promise<PreparedKmsDriver> {
  const current = state()
  const epoch = current.epoch
  const startupMs = options.startupTimeoutMs ?? readPositiveInt(env, KMS_DRIVER_STARTUP_TIMEOUT_ENV, DEFAULT_STARTUP_TIMEOUT_MS)
  const expiresAt = Date.now() + startupMs
  await loadManifestIfNeeded(current, expiresAt)
  const registrations = validateKmsDriverRegistrations(current.registrations)
  const registration = registrations.find((entry) => entry.id === id)
  if (!registration) {
    throw new KmsDriverError(
      'not_registered',
      `[internal] ${KMS_DRIVER_ENV}=${id} is not registered in src/providers/kms.ts. Add its registration and run yarn generate.`,
    )
  }
  const enterpriseEnabled = options.enterpriseEnabled
    ?? parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
  if (registration.edition === 'enterprise' && !enterpriseEnabled) {
    throw new KmsDriverError(
      'edition_unavailable',
      `[internal] The ${id} KMS driver requires Enterprise activation (OM_ENABLE_ENTERPRISE_MODULES).`,
    )
  }

  let definition: KmsDriverDefinition
  try {
    definition = await withDeadline(remainingStartupMs(expiresAt), () => Promise.resolve().then(() => registration.load()))
  } catch (error) {
    throw new KmsDriverError('load_failed', `[internal] The ${id} KMS driver package could not be loaded.`, { cause: error })
  }
  if (!isRecord(definition)) {
    throw new KmsDriverError('descriptor_mismatch', `[internal] The ${id} KMS driver package did not export a driver descriptor.`)
  }
  const loaded = assertDescriptorShape(definition, 'descriptor_mismatch', `The ${id} KMS driver package`)
  if (loaded.id !== registration.id || loaded.edition !== registration.edition) {
    throw new KmsDriverError(
      'descriptor_mismatch',
      `[internal] The ${id} KMS driver package does not match its package.json metadata.`,
    )
  }
  if (!definition.settingsSchema || typeof definition.settingsSchema.safeParse !== 'function' || typeof definition.create !== 'function') {
    throw new KmsDriverError('descriptor_mismatch', `[internal] The ${id} KMS driver descriptor is incomplete.`)
  }

  let rawSettings: unknown
  try {
    rawSettings = registration.settings()
  } catch (error) {
    throw new KmsDriverError('invalid_settings', `[internal] The ${id} KMS driver settings could not be read.`, { cause: error })
  }
  const parsed = definition.settingsSchema.safeParse(rawSettings)
  if (!parsed.success) {
    const issues = sanitizeIssues(parsed.error.issues)
    throw new KmsDriverError(
      'invalid_settings',
      `[internal] The ${id} KMS driver settings are invalid: ${issues.map((issue) => `${issue.path} (${issue.code})`).join(', ')}.`,
      { issues },
    )
  }

  const driverLogger = logger.child({ driver: id })
  let instance: KmsDriverInstance
  try {
    const deadlineMs = remainingStartupMs(expiresAt)
    instance = await withDeadline(
      deadlineMs,
      (signal) => Promise.resolve(definition.create(parsed.data, {
        signal,
        deadlineMs,
        logger: driverLogger,
        debug: isEncryptionDebugEnabledInEnv(env),
      })),
      (late) => { void closeQuietly(id, late) },
    )
  } catch (error) {
    throw new KmsDriverError('unavailable', `[internal] The ${id} KMS driver could not start.`, { cause: error })
  }
  if (!isRecord(instance) || !isRecord(instance.service)
    || typeof instance.service.getTenantDek !== 'function' || typeof instance.service.createTenantDek !== 'function'
    || typeof instance.service.isHealthy !== 'function' || typeof instance.probe !== 'function' || typeof instance.close !== 'function') {
    if (isRecord(instance) && typeof instance.close === 'function') {
      await closeQuietly(id, instance, Math.max(1, expiresAt - Date.now()))
    }
    throw new KmsDriverError('descriptor_mismatch', `[internal] The ${id} KMS driver returned an incomplete instance.`)
  }
  try {
    assertScopeProvisioningIdentity(scopeProvisioningIdentity, instance.service.scopeProvisioningIdentity)
    const deadlineMs = remainingStartupMs(expiresAt)
    await withDeadline(deadlineMs, (signal) => instance.probe({ signal, deadlineMs }))
  } catch (error) {
    await closeQuietly(id, instance, Math.max(1, expiresAt - Date.now()))
    if (isKmsDriverError(error) && error.code === 'binding_mismatch') throw error
    throw new KmsDriverError('unavailable', `[internal] The ${id} KMS driver failed its startup readiness check.`, { cause: error })
  }

  if (state() !== current || current.epoch !== epoch) {
    await closeQuietly(id, instance, Math.max(1, expiresAt - Date.now()))
    throw new KmsDriverError('closed', `[internal] The ${id} KMS driver was closed while it was starting.`)
  }
  const active: ActiveKmsDriver = {
    id,
    edition: registration.edition,
    instance,
    service: new SelectedKmsDriverService(id, instance.service),
  }
  current.active = active
  current.probe = { pending: null, checkedAt: Date.now(), failure: null }
  logger.info('KMS driver selected', { driver: id, edition: registration.edition })
  return { kind: 'driver', id, edition: registration.edition }
}

export type ResolvedKmsMaintenanceProfile = {
  profileName: string
  driverId: string
  edition: KmsDriverEdition
  settingsRevision: string
  definition: KmsDriverDefinition
  settings: unknown
}

/**
 * Resolve a named maintenance profile exported from `src/providers/kms.ts` (`kmsMaintenanceProfiles`),
 * enforcing driver registration, Enterprise edition activation (before evaluating the driver's loader),
 * descriptor reconciliation, and strict settings validation.
 */
export async function resolveKmsMaintenanceProfile(
  profileName: string,
  options: PrepareKmsDriverOptions = {},
): Promise<ResolvedKmsMaintenanceProfile> {
  const env = options.env ?? process.env
  const trimmed = profileName.trim()
  if (!isValidKmsMaintenanceProfileName(trimmed)) {
    throw new KmsDriverError('invalid_selection', '[internal] The requested KMS maintenance profile name is invalid.')
  }
  const current = state()
  const startupMs = options.startupTimeoutMs ?? readPositiveInt(env, KMS_DRIVER_STARTUP_TIMEOUT_ENV, DEFAULT_STARTUP_TIMEOUT_MS)
  const expiresAt = Date.now() + startupMs
  await loadManifestIfNeeded(current, expiresAt)
  const profile = current.maintenanceProfiles[trimmed]
  if (!profile) {
    throw new KmsDriverError(
      'not_registered',
      `[internal] KMS maintenance profile "${trimmed}" is not registered in src/providers/kms.ts.`,
    )
  }
  const registrations = validateKmsDriverRegistrations(current.registrations)
  const registration = registrations.find((entry) => entry.id === profile.driverId)
  if (!registration) {
    throw new KmsDriverError(
      'not_registered',
      `[internal] Maintenance profile "${trimmed}" references unregistered KMS driver ${profile.driverId}.`,
    )
  }
  const enterpriseEnabled = options.enterpriseEnabled
    ?? parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
  if (registration.edition === 'enterprise' && !enterpriseEnabled) {
    throw new KmsDriverError(
      'edition_unavailable',
      `[internal] Maintenance profile "${trimmed}" uses Enterprise KMS driver ${profile.driverId} and requires Enterprise activation (OM_ENABLE_ENTERPRISE_MODULES).`,
    )
  }

  let definition: KmsDriverDefinition
  try {
    definition = await withDeadline(remainingStartupMs(expiresAt), () => Promise.resolve().then(() => registration.load()))
  } catch (error) {
    throw new KmsDriverError('load_failed', `[internal] The ${profile.driverId} KMS driver package could not be loaded.`, { cause: error })
  }
  if (!isRecord(definition)) {
    throw new KmsDriverError('descriptor_mismatch', `[internal] The ${profile.driverId} KMS driver package did not export a driver descriptor.`)
  }
  const loaded = assertDescriptorShape(definition, 'descriptor_mismatch', `The ${profile.driverId} KMS driver package`)
  if (loaded.id !== registration.id || loaded.edition !== registration.edition) {
    throw new KmsDriverError(
      'descriptor_mismatch',
      `[internal] The ${profile.driverId} KMS driver package does not match its package.json metadata.`,
    )
  }
  if (!definition.settingsSchema || typeof definition.settingsSchema.safeParse !== 'function' || typeof definition.create !== 'function') {
    throw new KmsDriverError('descriptor_mismatch', `[internal] The ${profile.driverId} KMS driver descriptor is incomplete.`)
  }

  let rawSettings: unknown
  try {
    rawSettings = profile.settings()
  } catch (error) {
    throw new KmsDriverError('invalid_settings', `[internal] Settings for KMS maintenance profile "${trimmed}" could not be read.`, { cause: error })
  }
  const parsed = definition.settingsSchema.safeParse(rawSettings)
  if (!parsed.success) {
    const issues = sanitizeIssues(parsed.error.issues)
    throw new KmsDriverError(
      'invalid_settings',
      `[internal] Settings for KMS maintenance profile "${trimmed}" are invalid: ${issues.map((issue) => `${issue.path} (${issue.code})`).join(', ')}.`,
      { issues },
    )
  }

  return {
    profileName: trimmed,
    driverId: registration.id,
    edition: registration.edition,
    settingsRevision: profile.settingsRevision,
    definition,
    settings: parsed.data,
  }
}

async function runDatabaseBindingCheck(
  selectedDriverId: string | null,
  options: PrepareKmsDriverOptions,
  env: KmsDriverEnv,
): Promise<string | undefined> {
  const checker = options.bindingChecker !== undefined ? options.bindingChecker : state().bindingChecker
  if (!checker) return
  const enterpriseEnabled = options.enterpriseEnabled
    ?? parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
  const encryptionEnabled = isEncryptionEnabledInEnv(env)
  const current = state()
  const key = JSON.stringify([selectedDriverId, enterpriseEnabled, encryptionEnabled])
  const verified = current.bindingVerified
  if (verified && verified.checker === checker && verified.key === key) return verified.promise
  const deadlineMs = options.startupTimeoutMs ?? readPositiveInt(env, KMS_DRIVER_STARTUP_TIMEOUT_ENV, DEFAULT_STARTUP_TIMEOUT_MS)
  const promise = (async () => {
    let binding: KmsDatabaseBindingState
    try {
      binding = await withDeadline(deadlineMs, (signal) =>
        checker({ env, selectedDriverId, enterpriseEnabled, signal, deadlineMs }),
      )
    } catch (error) {
      if (isKmsDriverError(error)) throw error
      throw new KmsDriverError(
        'binding_unreadable',
        '[internal] The deployment KMS binding check failed before startup.',
        { cause: error },
      )
    }
    assertKmsDatabaseBindingCompatible(binding, {
      selectedDriverId,
      enterpriseEnabled,
      encryptionEnabled,
    })
    return binding.scopeProvisioningIdentity
  })()
  const entry = { checker, key, promise }
  current.bindingVerified = entry
  try {
    return await promise
  } catch (error) {
    if (current.bindingVerified === entry) current.bindingVerified = null
    throw error
  }
}

/**
 * Resolve, validate, start and probe the explicitly selected KMS driver once per process.
 * Returns `{ kind: 'legacy' }` when `OM_KMS_DRIVER` is unset. Every process that consumes tenant
 * keys (web, workers, scheduler, setup, key-consuming CLI, preflight) awaits this before building
 * services; a failure keeps protected work out of service.
 */
export async function prepareKmsDriver(options: PrepareKmsDriverOptions = {}): Promise<PreparedKmsDriver> {
  const env = options.env ?? process.env
  const id = readSelectedKmsDriverId(env)
  const scopeProvisioningIdentity = await runDatabaseBindingCheck(id, options, env)
  if (!id) {
    assertScopeProvisioningIdentity(scopeProvisioningIdentity, undefined)
    return { kind: 'legacy' }
  }
  if (!isEncryptionEnabledInEnv(env)) {
    throw new KmsDriverError(
      'encryption_disabled',
      `[internal] ${KMS_DRIVER_ENV} is set while TENANT_DATA_ENCRYPTION is disabled. Remove the selector or enable encryption.`,
    )
  }
  const current = state()
  if (current.active) {
    if (current.active.id === id) {
      assertScopeProvisioningIdentity(scopeProvisioningIdentity, current.active.service.scopeProvisioningIdentity)
      return { kind: 'driver', id, edition: current.active.edition }
    }
    throw new KmsDriverError(
      'invalid_selection',
      `[internal] ${KMS_DRIVER_ENV} changed after the KMS driver started. Restart the process to switch drivers.`,
    )
  }
  if (current.pending) {
    if (current.pending.id === id) {
      const prepared = await current.pending.promise
      assertScopeProvisioningIdentity(scopeProvisioningIdentity, state().active?.service.scopeProvisioningIdentity)
      return prepared
    }
    throw new KmsDriverError(
      'invalid_selection',
      `[internal] ${KMS_DRIVER_ENV} changed while the KMS driver was starting. Restart the process to switch drivers.`,
    )
  }
  const pending = { id, promise: activate(id, options, env, scopeProvisioningIdentity) }
  current.pending = pending
  pending.promise.then(
    () => { if (current.pending === pending) current.pending = null },
    () => { if (current.pending === pending) current.pending = null },
  )
  return pending.promise
}

/**
 * The initialized explicit driver's service, `null` for the legacy selection. An explicit selector
 * that was never initialized in this process is a configuration error, never a silent fallback.
 */
export function getSelectedKmsDriverService(env: KmsDriverEnv = process.env): KmsService | null {
  const id = readSelectedKmsDriverId(env)
  if (!id) return null
  const active = state().active
  if (active && active.id === id) return active.service
  throw new KmsDriverError(
    'not_initialized',
    `[internal] ${KMS_DRIVER_ENV}=${id} is set but the KMS driver was not initialized in this process. Run the provider bootstrap before using encryption.`,
  )
}

export type KmsDriverSelection = { kind: 'legacy' } | { kind: 'driver'; id: string; initialized: boolean }

export function describeKmsDriverSelection(env: KmsDriverEnv = process.env): KmsDriverSelection {
  const id = readSelectedKmsDriverId(env)
  if (!id) return { kind: 'legacy' }
  const active = state().active
  return { kind: 'driver', id, initialized: Boolean(active && active.id === id) }
}

/**
 * Bounded, single-flight readiness probe of the selected driver for `/api/healthz`. Results are
 * reused for `OM_KMS_DRIVER_PROBE_CACHE_MS` so health traffic does not amplify an outage. Resolves
 * immediately for the legacy selection.
 */
export async function probeKmsDriverReadiness(options: { env?: KmsDriverEnv; timeoutMs?: number } = {}): Promise<void> {
  const env = options.env ?? process.env
  const selection = describeKmsDriverSelection(env)
  if (selection.kind === 'legacy') return
  const current = state()
  const active = current.active
  if (!active || !selection.initialized) {
    throw new KmsDriverError('not_initialized', '[internal] The selected KMS driver is not initialized.')
  }
  const probeState = current.probe
  const cacheMs = readPositiveInt(env, KMS_DRIVER_PROBE_CACHE_ENV, DEFAULT_PROBE_CACHE_MS)
  if (!probeState.pending && Date.now() - probeState.checkedAt < cacheMs) {
    if (probeState.failure) throw probeState.failure
    return
  }
  const timeoutMs = options.timeoutMs ?? readPositiveInt(env, KMS_DRIVER_PROBE_TIMEOUT_ENV, DEFAULT_PROBE_TIMEOUT_MS)
  probeState.pending ??= withDeadline(timeoutMs, (signal) => active.instance.probe({ signal, deadlineMs: timeoutMs }))
    .then(
      () => {
        probeState.failure = null
      },
      (error: unknown) => {
        probeState.failure = new KmsDriverError('unavailable', `[internal] The ${active.id} KMS driver is not ready.`, { cause: error })
      },
    )
    .finally(() => {
      probeState.checkedAt = Date.now()
      probeState.pending = null
    })
  await probeState.pending
  if (probeState.failure) throw probeState.failure
}

/** Idempotently close the selected driver (process shutdown, failed bootstrap). */
export async function closeKmsDriver(): Promise<void> {
  const current = state()
  current.epoch += 1
  current.pending = null
  current.bindingVerified = null
  const active = current.active
  if (!active) return
  current.active = null
  current.probe = { pending: null, checkedAt: 0, failure: null }
  active.service.markClosed()
  await closeQuietly(active.id, active.instance)
}

/**
 * Resolve and validate settings for a registered KMS driver using its app manifest registration
 * (`src/providers/kms.ts`) and `settingsSchema.safeParse(...)`, without activating or probing the
 * driver.
 */
export async function resolveKmsDriverSettings<TSettings = unknown>(
  driverId: string,
  options: { env?: KmsDriverEnv; startupTimeoutMs?: number } = {},
): Promise<TSettings> {
  const env = options.env ?? process.env
  const current = state()
  const startupMs = options.startupTimeoutMs ?? readPositiveInt(env, KMS_DRIVER_STARTUP_TIMEOUT_ENV, DEFAULT_STARTUP_TIMEOUT_MS)
  const expiresAt = Date.now() + startupMs
  await loadManifestIfNeeded(current, expiresAt)
  const registrations = validateKmsDriverRegistrations(current.registrations)
  const registration = registrations.find((entry) => entry.id === driverId)
  if (!registration) {
    throw new KmsDriverError(
      'not_registered',
      `[internal] KMS driver ${driverId} is not registered in src/providers/kms.ts. Add its registration and run yarn generate.`,
    )
  }
  let definition: KmsDriverDefinition
  try {
    definition = await withDeadline(remainingStartupMs(expiresAt), () => Promise.resolve().then(() => registration.load()))
  } catch (error) {
    throw new KmsDriverError('load_failed', `[internal] The ${driverId} KMS driver package could not be loaded.`, { cause: error })
  }
  if (!isRecord(definition)) {
    throw new KmsDriverError('descriptor_mismatch', `[internal] The ${driverId} KMS driver package did not export a driver descriptor.`)
  }
  const loaded = assertDescriptorShape(definition, 'descriptor_mismatch', `The ${driverId} KMS driver package`)
  if (loaded.id !== registration.id || loaded.edition !== registration.edition) {
    throw new KmsDriverError(
      'descriptor_mismatch',
      `[internal] The ${driverId} KMS driver package does not match its package.json metadata.`,
    )
  }
  if (!definition.settingsSchema || typeof definition.settingsSchema.safeParse !== 'function') {
    throw new KmsDriverError('descriptor_mismatch', `[internal] The ${driverId} KMS driver descriptor is incomplete.`)
  }
  let rawSettings: unknown
  try {
    rawSettings = registration.settings()
  } catch (error) {
    throw new KmsDriverError('invalid_settings', `[internal] The ${driverId} KMS driver settings could not be read.`, { cause: error })
  }
  const parsed = definition.settingsSchema.safeParse(rawSettings)
  if (!parsed.success) {
    const issues = sanitizeIssues(parsed.error.issues)
    throw new KmsDriverError(
      'invalid_settings',
      `[internal] The ${driverId} KMS driver settings are invalid: ${issues.map((issue) => `${issue.path} (${issue.code})`).join(', ')}.`,
      { issues },
    )
  }
  return parsed.data as TSettings
}

/** @internal Test helper: drop registrations, the manifest loader and any active driver. */
export async function resetKmsDriverStateForTests(): Promise<void> {
  await closeKmsDriver()
  const scope = globalThis as GlobalWithKmsDriverState
  scope[STATE_KEY] = createState()
}
