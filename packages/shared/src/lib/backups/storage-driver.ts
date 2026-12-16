/**
 * Pluggable Backup Storage Driver contract (v1, primitive-only).
 *
 * Spec: `.ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md`
 *
 * Zero imports from `@open-mercato/enterprise` or any private package.
 * Manifest JSON parsing (`readManifest`) stays in the Enterprise host on top of `downloadFile`.
 */

export const BACKUP_STORAGE_DRIVER_CONTRACT_VERSION = 1 as const
export const BACKUP_STORAGE_PROVIDER_ENV = 'OM_BACKUP_STORAGE_PROVIDER' as const

export const BACKUP_STORAGE_RESERVED_NAMESPACE = 'open-mercato' as const
export const BACKUP_STORAGE_FIRST_PARTY_SCOPE = '@open-mercato/' as const
export const BACKUP_STORAGE_DRIVER_ID_PATTERN =
  /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/

/** ADDITIVE-ONLY union; third-party drivers use 'custom' + providerId */
export const BACKUP_STORAGE_KINDS = [
  'directory',
  's3',
  'cloudflare-r2',
  'gcs',
  'azure-blob',
  'ssh',
  'custom',
] as const

export type BackupStorageKind = (typeof BACKUP_STORAGE_KINDS)[number]
export type BackupStorageMode = 'local' | 'remote'
export type BackupStorageEdition = 'oss' | 'enterprise'

/** ADDITIVE-ONLY error code union */
export type BackupStorageDriverErrorCode =
  | 'not_registered'
  | 'incompatible_driver'
  | 'invalid_settings'
  | 'enterprise_required'
  | 'custody_permissions_unsafe'
  | 'unsupported_server_extension'
  | 'host_key_mismatch'
  | 'auth_failed'
  | 'permission_denied'
  | 'artifact_not_found'
  | 'manifest_not_found'
  | 'staging_limit_exceeded'
  | 'upload_failed'
  | 'download_failed'
  | 'delete_failed'
  | 'probe_failed'
  | 'timeout'

export interface BackupStorageEnvHint {
  readonly envVar: string
  readonly hintKey?: string
  readonly defaultHint: string
}

export interface BackupStorageDriverMetadata {
  readonly contractVersion: typeof BACKUP_STORAGE_DRIVER_CONTRACT_VERSION
  readonly id: string
  readonly kind: BackupStorageKind
  readonly mode: BackupStorageMode
  readonly edition: BackupStorageEdition
  readonly requiredEnv?: readonly BackupStorageEnvHint[]
}

export interface BackupStorageDriverPackageMetadata {
  readonly name: string
  readonly version?: string
  readonly openMercato?: {
    readonly backupStorageDriver?: BackupStorageDriverMetadata
  }
}

export interface BackupStorageDriverLogger {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
}

export interface BackupStorageCapabilities {
  readonly multipartUpload: boolean
  readonly chunkVerification: boolean
  readonly orphanedUploadCleanup: boolean
  readonly atomicManifestPublish: boolean
}

export interface BackupStorageDestinationDetails {
  readonly bucket?: string | null
  readonly container?: string | null
  readonly region?: string | null
  readonly prefix?: string | null
  readonly endpointHost?: string | null
  readonly host?: string | null
  readonly directoryName?: string | null
}

export interface BackupStorageTargetDescriptor {
  readonly providerId: string
  readonly kind: BackupStorageKind
  readonly mode: BackupStorageMode
  readonly label: string
  readonly fingerprint: string
  readonly timeoutMs: number
  readonly capabilities: BackupStorageCapabilities
  readonly destination?: BackupStorageDestinationDetails
}

export interface BackupStorageProbeResult {
  readonly ok: boolean
  readonly detail?: string
  readonly code?: BackupStorageDriverErrorCode
}

export interface BackupStorageDriverHost {
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
  readonly logger: BackupStorageDriverLogger
}

export interface BackupStorageDownloadOptions {
  readonly signal?: AbortSignal
  readonly maxDownloadBytes?: bigint
  readonly reserveBytes?: bigint
}

/** Strictly primitive-only runtime interface — manifest parsing stays in the Enterprise host. */
export interface BackupStorageDriverInstance {
  readonly descriptor: BackupStorageTargetDescriptor
  storagePrefixForBackup(engineBackupId: string): string
  probe(operation: 'read' | 'write', signal?: AbortSignal): Promise<BackupStorageProbeResult>
  uploadFile(storagePrefix: string, relativePath: string, localPath: string, signal?: AbortSignal): Promise<void>
  verifyUploadedChunk?(
    storagePrefix: string,
    relativePath: string,
    expected: { sha256: string; cipherBytes: string },
    signal?: AbortSignal,
  ): Promise<boolean>
  listUploadedPaths(storagePrefix: string, signal?: AbortSignal): Promise<Set<string>>
  /** Single-file streaming download (returns null when file does not exist). */
  downloadFile(
    storagePrefix: string,
    relativePath: string,
    destPath: string,
    options?: BackupStorageDownloadOptions,
  ): Promise<{ bytes: bigint } | null>
  /** Full-artifact download into private stagingDir. For mode === 'local', returns live dir in place. */
  downloadArtifact(
    storagePrefix: string,
    stagingDir: string,
    options?: BackupStorageDownloadOptions,
  ): Promise<string>
  deleteArtifact(storagePrefix: string, signal?: AbortSignal): Promise<void>
  cleanupOrphanedUploads?(storagePrefix: string, signal?: AbortSignal): Promise<void>
  close?(): Promise<void>
}

export interface BackupStorageSettingsIssue {
  readonly path: readonly (string | number | symbol)[]
  readonly message: string
}

export interface BackupStorageSettingsSchema<Settings> {
  safeParse(input: unknown):
    | { success: true; data: Settings }
    | { success: false; error: { issues: readonly BackupStorageSettingsIssue[] } }
}

export interface BackupStorageDriverDefinition<Settings = unknown> {
  readonly contractVersion: typeof BACKUP_STORAGE_DRIVER_CONTRACT_VERSION
  readonly id: string
  readonly kind: BackupStorageKind
  readonly mode: BackupStorageMode
  readonly edition: BackupStorageEdition
  readonly settingsSchema: BackupStorageSettingsSchema<Settings>
  /** Resolve the canonical descriptor from parsed settings without I/O, clients, or secret output. */
  resolveStaticDescriptor?(settings: Settings): BackupStorageTargetDescriptor
  create(
    settings: Settings,
    host: BackupStorageDriverHost,
  ): Promise<BackupStorageDriverInstance> | BackupStorageDriverInstance
}

export interface BackupStorageProviderRegistrationInput<Settings = unknown> {
  readonly packageMetadata: unknown
  readonly load: () => Promise<BackupStorageDriverDefinition<Settings>>
  readonly settings: (env?: Record<string, string | undefined>) => unknown
  readonly requiredEnv?: readonly BackupStorageEnvHint[]
}

export interface BackupStorageProviderRegistration<Settings = unknown> {
  readonly contractVersion: typeof BACKUP_STORAGE_DRIVER_CONTRACT_VERSION
  readonly id: string
  readonly kind: BackupStorageKind
  readonly mode: BackupStorageMode
  readonly edition: BackupStorageEdition
  readonly packageName: string
  readonly requiredEnv: readonly BackupStorageEnvHint[]
  readonly load: () => Promise<BackupStorageDriverDefinition<Settings>>
  readonly settings: (env?: Record<string, string | undefined>) => unknown
}

export interface BackupStorageProviderManifest {
  readonly backupStorageProviders: readonly BackupStorageProviderRegistration[]
}

function isUrlSchemeChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 43 || // +
    code === 45 || // -
    code === 46 // .
  )
}

function isAsciiLetter(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90)
}

function redactUrlUserinfo(input: string): string {
  let result = ''
  let cursor = 0
  let searchFrom = 0
  while (searchFrom < input.length) {
    const sepIndex = input.indexOf('://', searchFrom)
    if (sepIndex < 0) break
    let schemeStart = sepIndex
    while (schemeStart > 0 && isUrlSchemeChar(input.charCodeAt(schemeStart - 1))) {
      schemeStart -= 1
    }
    const hasValidScheme = schemeStart < sepIndex && isAsciiLetter(input.charCodeAt(schemeStart))
    const authorityStart = sepIndex + 3
    let authorityEnd = authorityStart
    while (authorityEnd < input.length) {
      const ch = input.charCodeAt(authorityEnd)
      if (ch === 47 || ch === 63 || ch === 35 || ch <= 32 || ch === 34 || ch === 39) break
      authorityEnd += 1
    }
    if (hasValidScheme && authorityEnd > authorityStart) {
      const authority = input.slice(authorityStart, authorityEnd)
      const atOffset = authority.lastIndexOf('@')
      if (atOffset > 0) {
        result += input.slice(cursor, authorityStart) + '[redacted]@' + authority.slice(atOffset + 1)
        cursor = authorityEnd
      }
    }
    searchFrom = authorityEnd
  }
  return cursor === 0 ? input : result + input.slice(cursor)
}

/** Scrubs URL userinfo (including passwords containing @), SAS sig= query/bare params, and Azure semicolon AccountKey/SharedAccessSignature segments. */
export function scrubBackupStorageSecrets(message: string): string {
  return redactUrlUserinfo(message)
    .replace(
      /((?:^|[?&\s'"])(?:sig|signature|se|sp|sv|sr|st|token|access_token|X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential)=)[^&\s'"]+/gi,
      '$1[redacted]',
    )
    .replace(
      /((?:AccountKey|SharedAccessSignature|Password|Secret|AccessKey|SecretAccessKey)=)[^;\s'"]+/gi,
      '$1[redacted]',
    )
}

function sanitizeErrorCause(cause: unknown): Error {
  if (cause instanceof BackupStorageDriverError) return cause
  const rawMessage = cause instanceof Error ? cause.message : String(cause)
  const sanitized = new Error(scrubBackupStorageSecrets(rawMessage))
  sanitized.name = cause instanceof Error ? cause.name : 'Error'
  return sanitized
}

export class BackupStorageDriverError extends Error {
  readonly code: BackupStorageDriverErrorCode
  readonly missing: readonly string[]

  constructor(
    code: BackupStorageDriverErrorCode,
    message: string,
    options: { cause?: unknown; missing?: readonly string[] } = {},
  ) {
    super(scrubBackupStorageSecrets(message))
    this.name = 'BackupStorageDriverError'
    this.code = code
    this.missing = options.missing ? [...options.missing] : []
    if (options.cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: sanitizeErrorCause(options.cause),
        enumerable: false,
        configurable: true,
      })
    }
  }
}

export function isBackupStorageDriverError(error: unknown): error is BackupStorageDriverError {
  return (
    error instanceof BackupStorageDriverError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name === 'BackupStorageDriverError' &&
      typeof (error as { code?: unknown }).code === 'string')
  )
}

export function isBackupStorageKind(value: unknown): value is BackupStorageKind {
  return typeof value === 'string' && (BACKUP_STORAGE_KINDS as readonly string[]).includes(value)
}

function normalizeRequiredEnv(raw: unknown): readonly BackupStorageEnvHint[] {
  if (!Array.isArray(raw)) return []
  const hints: BackupStorageEnvHint[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      throw new BackupStorageDriverError(
        'incompatible_driver',
        'Invalid requiredEnv entry in backupStorageDriver metadata.',
      )
    }
    const obj = entry as Record<string, unknown>
    if (typeof obj.envVar !== 'string' || obj.envVar.trim().length === 0) {
      throw new BackupStorageDriverError(
        'incompatible_driver',
        'Each requiredEnv entry must declare a non-empty envVar.',
      )
    }
    if (typeof obj.defaultHint !== 'string' || obj.defaultHint.trim().length === 0) {
      throw new BackupStorageDriverError(
        'incompatible_driver',
        `requiredEnv entry "${obj.envVar}" must declare a non-empty defaultHint.`,
      )
    }
    hints.push(
      Object.freeze({
        envVar: obj.envVar.trim(),
        ...(typeof obj.hintKey === 'string' && obj.hintKey.trim().length > 0
          ? { hintKey: obj.hintKey.trim() }
          : {}),
        defaultHint: obj.defaultHint.trim(),
      }),
    )
  }
  return Object.freeze(hints)
}

export function validateBackupStorageDriverPackageMetadata(raw: unknown): {
  packageName: string
  driver: BackupStorageDriverMetadata & { readonly requiredEnv: readonly BackupStorageEnvHint[] }
} {
  if (!raw || typeof raw !== 'object') {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      'Backup storage provider packageMetadata must be an object.',
    )
  }
  const pkg = raw as Record<string, unknown>
  const packageName = typeof pkg.name === 'string' ? pkg.name.trim() : ''
  if (!packageName) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      'Backup storage provider packageMetadata.name must be a non-empty string.',
    )
  }
  const openMercato =
    pkg.openMercato && typeof pkg.openMercato === 'object'
      ? (pkg.openMercato as Record<string, unknown>)
      : null
  const driverMeta =
    openMercato?.backupStorageDriver && typeof openMercato.backupStorageDriver === 'object'
      ? (openMercato.backupStorageDriver as Record<string, unknown>)
      : null
  if (!driverMeta) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" is missing openMercato.backupStorageDriver metadata.`,
    )
  }
  if (driverMeta.contractVersion !== BACKUP_STORAGE_DRIVER_CONTRACT_VERSION) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" declares unsupported backupStorageDriver contractVersion.`,
    )
  }
  const id = typeof driverMeta.id === 'string' ? driverMeta.id.trim() : ''
  if (!BACKUP_STORAGE_DRIVER_ID_PATTERN.test(id)) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" declares invalid backup storage driver id "${id}".`,
    )
  }
  if (
    id.startsWith(`${BACKUP_STORAGE_RESERVED_NAMESPACE}/`) &&
    !packageName.startsWith(BACKUP_STORAGE_FIRST_PARTY_SCOPE)
  ) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Reserved driver namespace "${BACKUP_STORAGE_RESERVED_NAMESPACE}/" is restricted to ${BACKUP_STORAGE_FIRST_PARTY_SCOPE}* packages.`,
    )
  }
  if (!isBackupStorageKind(driverMeta.kind)) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" declares unsupported backupStorageDriver kind.`,
    )
  }
  if (driverMeta.mode !== 'local' && driverMeta.mode !== 'remote') {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" declares unsupported backupStorageDriver mode.`,
    )
  }
  if (driverMeta.edition !== 'oss' && driverMeta.edition !== 'enterprise') {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" declares unsupported backupStorageDriver edition.`,
    )
  }

  return {
    packageName,
    driver: Object.freeze({
      contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
      id,
      kind: driverMeta.kind,
      mode: driverMeta.mode,
      edition: driverMeta.edition,
      requiredEnv: normalizeRequiredEnv(driverMeta.requiredEnv),
    }),
  }
}

export function defineBackupStorageDriver<Settings>(
  definition: BackupStorageDriverDefinition<Settings>,
): BackupStorageDriverDefinition<Settings> {
  if (definition.contractVersion !== BACKUP_STORAGE_DRIVER_CONTRACT_VERSION) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      'Backup storage driver must declare contractVersion = 1.',
    )
  }
  if (!BACKUP_STORAGE_DRIVER_ID_PATTERN.test(definition.id)) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Invalid backup storage driver id "${definition.id}".`,
    )
  }
  if (!isBackupStorageKind(definition.kind)) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Invalid backup storage driver kind "${String(definition.kind)}".`,
    )
  }
  if (definition.mode !== 'local' && definition.mode !== 'remote') {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Invalid backup storage driver mode "${String(definition.mode)}".`,
    )
  }
  if (definition.edition !== 'oss' && definition.edition !== 'enterprise') {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Invalid backup storage driver edition "${String(definition.edition)}".`,
    )
  }
  if (typeof definition.create !== 'function' || typeof definition.settingsSchema?.safeParse !== 'function') {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Backup storage driver "${definition.id}" must implement create() and settingsSchema.safeParse().`,
    )
  }
  return Object.freeze(definition)
}

export function defineBackupStorageProviderRegistration<Settings = unknown>(
  input: BackupStorageProviderRegistrationInput<Settings>,
): BackupStorageProviderRegistration<Settings> {
  if (typeof input.load !== 'function' || typeof input.settings !== 'function') {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      'Backup storage provider registration requires load() and settings() functions.',
    )
  }
  const { packageName, driver } = validateBackupStorageDriverPackageMetadata(input.packageMetadata)
  const requiredEnv = input.requiredEnv
    ? normalizeRequiredEnv(input.requiredEnv)
    : driver.requiredEnv
  return Object.freeze({
    contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
    id: driver.id,
    kind: driver.kind,
    mode: driver.mode,
    edition: driver.edition,
    packageName,
    requiredEnv,
    load: input.load,
    settings: input.settings,
  })
}

export function validateBackupStorageProviderRegistrations(
  registrations: readonly BackupStorageProviderRegistration[],
): readonly BackupStorageProviderRegistration[] {
  const seen = new Set<string>()
  for (const reg of registrations) {
    if (
      !reg ||
      typeof reg !== 'object' ||
      reg.contractVersion !== BACKUP_STORAGE_DRIVER_CONTRACT_VERSION ||
      typeof reg.id !== 'string' ||
      !BACKUP_STORAGE_DRIVER_ID_PATTERN.test(reg.id) ||
      !isBackupStorageKind(reg.kind) ||
      (reg.mode !== 'local' && reg.mode !== 'remote') ||
      (reg.edition !== 'oss' && reg.edition !== 'enterprise') ||
      typeof reg.packageName !== 'string' ||
      reg.packageName.trim().length === 0 ||
      typeof reg.load !== 'function' ||
      typeof reg.settings !== 'function'
    ) {
      throw new BackupStorageDriverError(
        'incompatible_driver',
        'Invalid backup storage provider registration entry.',
      )
    }
    if (seen.has(reg.id)) {
      throw new BackupStorageDriverError(
        'incompatible_driver',
        `Duplicate backup storage provider registration id "${reg.id}".`,
      )
    }
    if (
      reg.id.startsWith(`${BACKUP_STORAGE_RESERVED_NAMESPACE}/`) &&
      !reg.packageName.startsWith(BACKUP_STORAGE_FIRST_PARTY_SCOPE)
    ) {
      throw new BackupStorageDriverError(
        'incompatible_driver',
        `Reserved driver namespace "${BACKUP_STORAGE_RESERVED_NAMESPACE}/" is restricted to ${BACKUP_STORAGE_FIRST_PARTY_SCOPE}* packages.`,
      )
    }
    seen.add(reg.id)
  }
  return registrations
}

type ManifestLoader = () => Promise<BackupStorageProviderManifest>

interface GlobalBackupStorageManifestState {
  loader: ManifestLoader | null
  cached: readonly BackupStorageProviderRegistration[] | null
}

const MANIFEST_STATE_KEY = Symbol.for('@open-mercato/shared/backup-storage-provider-manifest')

function getManifestState(): GlobalBackupStorageManifestState {
  const globalObj = globalThis as Record<symbol, GlobalBackupStorageManifestState | undefined>
  if (!globalObj[MANIFEST_STATE_KEY]) {
    globalObj[MANIFEST_STATE_KEY] = { loader: null, cached: null }
  }
  return globalObj[MANIFEST_STATE_KEY]!
}

export function setBackupStorageProviderManifestLoader(loader: ManifestLoader | null): void {
  const state = getManifestState()
  state.loader = loader
  state.cached = null
}

export function registerBackupStorageProviderManifest(
  registrations: readonly BackupStorageProviderRegistration[],
): void {
  const state = getManifestState()
  state.cached = validateBackupStorageProviderRegistrations(registrations)
}

export async function readBackupStorageProviderManifest(): Promise<readonly BackupStorageProviderRegistration[]> {
  const state = getManifestState()
  if (state.cached !== null) {
    return state.cached
  }
  if (!state.loader) {
    return []
  }
  const loaded = await state.loader()
  const list = Array.isArray(loaded?.backupStorageProviders) ? loaded.backupStorageProviders : []
  state.cached = validateBackupStorageProviderRegistrations(list)
  return state.cached
}

export function resetBackupStorageProviderManifestForTests(): void {
  const state = getManifestState()
  state.loader = null
  state.cached = null
}
