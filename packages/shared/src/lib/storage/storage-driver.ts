/**
 * Pluggable Storage Driver contract (v1, primitive-only).
 *
 * Spec: `.ai/specs/2026-12-08-pluggable-storage-providers.md`
 *
 * Zero imports from `@open-mercato/core`, `@open-mercato/enterprise`, or any private package.
 */
import type { Readable } from 'node:stream'

export const STORAGE_DRIVER_CONTRACT_VERSION = 1 as const
export const STORAGE_RESERVED_NAMESPACE = 'open-mercato' as const
export const STORAGE_FIRST_PARTY_SCOPE = '@open-mercato/' as const
export const DEFAULT_STORAGE_PROVIDER_ENV = 'OM_DEFAULT_STORAGE_PROVIDER' as const

export const STORAGE_DRIVER_ID_PATTERN =
  /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/
export const STORAGE_DRIVER_KEY_PATTERN =
  /^[a-z0-9][a-z0-9._:/-]{0,127}$/
export const STORAGE_RESERVED_DRIVER_KEYS = ['legacyPublic', 'public'] as const
export const STORAGE_BUILTIN_DRIVER_KEYS = ['local', 'legacyPublic'] as const

/** Case-insensitive secret-bearing config keys forbidden in unencrypted configJson / caller config. */
export const FORBIDDEN_STORAGE_CONFIG_SECRET_KEYS = [
  'accesskeyid',
  'secretaccesskey',
  'sessiontoken',
  'connectionstring',
  'sastoken',
  'accountkey',
  'privatekey',
  'clientsecret',
  'password',
  'token',
  'apikey',
  'credentialsjson',
] as const

const FORBIDDEN_SECRET_KEY_SET = new Set<string>(FORBIDDEN_STORAGE_CONFIG_SECRET_KEYS)

export type StorageMode = 'local' | 'remote'
export type StorageEdition = 'oss' | 'enterprise'
export type StorageCredentialMode = 'none' | 'env' | 'integration' | 'workload_identity'

/** ADDITIVE-ONLY error code union */
export type StorageDriverErrorCode =
  | 'not_registered'
  | 'incompatible_driver'
  | 'invalid_settings'
  | 'invalid_config'
  | 'edition_unavailable'
  | 'provider_disabled'
  | 'capability_unsupported'
  | 'custody_permissions_unsafe'
  | 'unsafe_endpoint'
  | 'scope_violation'
  | 'path_traversal'
  | 'auth_failed'
  | 'permission_denied'
  | 'object_not_found'
  | 'object_already_exists'
  | 'upload_failed'
  | 'download_failed'
  | 'delete_failed'
  | 'probe_failed'
  | 'timeout'

export interface StorageEnvHint {
  readonly envVar: string
  readonly hintKey?: string
  readonly defaultHint: string
}

export interface StorageConfigFieldOption {
  readonly value: string
  readonly labelKey: string
  readonly defaultLabel: string
}

export interface StorageConfigFieldDescriptor {
  readonly key: string
  readonly type: 'text' | 'url' | 'boolean' | 'select'
  readonly required?: boolean
  readonly superAdminOrAllowlistedOnly?: boolean
  readonly labelKey: string
  readonly defaultLabel: string
  readonly placeholderKey?: string
  readonly defaultPlaceholder?: string
  readonly helpKey?: string
  readonly defaultHelp?: string
  readonly options?: readonly StorageConfigFieldOption[]
  readonly credentialModes?: readonly StorageCredentialMode[]
}

export interface StorageDriverLogger {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
}

export interface StorageDriverScope {
  readonly tenantId: string
  readonly organizationId: string
}

export interface StorageCapabilities {
  readonly streamingUpload: boolean
  readonly streamingDownload: boolean
  readonly conditionalCreateOnly: boolean
  readonly signedUrls: boolean
  readonly listObjects: boolean
  readonly pendingUploadCleanup: boolean
}

export interface StorageDriverHost {
  readonly logger: StorageDriverLogger
  readonly env: Record<string, string | undefined>
  readonly scope?: StorageDriverScope | null
  /** Namespace or Attachment partition code owning the object prefix */
  readonly namespace?: string
  /** Alias preserved for Attachment partition compatibility */
  readonly partitionCode?: string
  /** True when caller is superadmin or resolving an already-validated persisted partition config. */
  readonly isSuperAdmin?: boolean
}

/** Compatible superset of core's existing StorageDriver interface */
export interface StorageDriverInstance {
  readonly key: string
  readonly providerId: string
  readonly capabilities: StorageCapabilities
  prepareStoragePath(payload: {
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
  storeStream?(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
    stream: Readable
    storagePath?: string
    contentType?: string
  }): Promise<{ storagePath: string; driverMeta?: Record<string, unknown> | null }>
  read(partitionCode: string, storagePath: string): Promise<{ buffer: Buffer; contentType?: string }>
  readStream?(partitionCode: string, storagePath: string): Promise<Readable>
  delete(partitionCode: string, storagePath: string): Promise<void>
  deleteStrict(partitionCode: string, storagePath: string): Promise<void>
  deletePendingUpload?(partitionCode: string, storagePath: string): Promise<void>
  toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }>
  getSignedUrl?(input: {
    storagePath: string
    operation: 'upload' | 'download'
    expiresInSeconds?: number
    contentType?: string
    contentLength?: number
    createOnly?: boolean
  }): Promise<string>
  listObjects?(input: {
    prefix: string
    maxKeys?: number
    continuationToken?: string
  }): Promise<{
    files: Array<{ key: string; size: number; lastModified: Date }>
    truncated: boolean
    nextContinuationToken?: string
  }>
  probe?(signal?: AbortSignal): Promise<{ ok: boolean; code?: StorageDriverErrorCode; detail?: string }>
  close?(): Promise<void>
}

export interface StorageSchemaIssue {
  readonly path: readonly PropertyKey[]
  readonly message: string
}

export interface StorageSafeParseSchema<T> {
  safeParse(input: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: readonly StorageSchemaIssue[] } }
}

export interface StorageDriverDefinition<TSettings = unknown, TConfig = Record<string, unknown>> {
  readonly contractVersion: typeof STORAGE_DRIVER_CONTRACT_VERSION
  readonly id: string
  readonly driverKey: string
  readonly mode: StorageMode
  readonly edition: StorageEdition
  readonly capabilities: StorageCapabilities
  readonly configFields?: readonly StorageConfigFieldDescriptor[]
  readonly settingsSchema: StorageSafeParseSchema<TSettings>
  readonly configSchema: StorageSafeParseSchema<TConfig>
  /** Synchronous purity-preserving validator used by strict storage validation */
  validateConfig(context: {
    readonly config: Readonly<Record<string, unknown>>
    readonly settings: TSettings
    readonly namespace?: string
    readonly partitionCode?: string
    readonly scope?: Readonly<StorageDriverScope>
    readonly stage: 'configured' | 'resolved'
    readonly isSuperAdmin?: boolean
    readonly env?: Record<string, string | undefined>
  }): boolean
  /**
   * Optional binding normalizer for atomic remote-binding conflict detection.
   * Returns a stable normalized descriptor of the effective remote target binding.
   */
  normalizeBinding?(input: {
    readonly settings: TSettings
    readonly config: Readonly<Record<string, unknown>>
  }): Record<string, unknown>
  create(
    input: {
      readonly settings: TSettings
      readonly config: TConfig
      readonly rawConfig: Readonly<Record<string, unknown>>
    },
    host: StorageDriverHost,
  ): Promise<StorageDriverInstance> | StorageDriverInstance
}

export interface StorageDriverMetadata {
  readonly contractVersion: typeof STORAGE_DRIVER_CONTRACT_VERSION
  readonly id: string
  readonly driverKey: string
  readonly mode: StorageMode
  readonly edition: StorageEdition
  readonly labelKey?: string
  readonly defaultLabel?: string
  readonly credentialModes?: readonly StorageCredentialMode[]
  readonly capabilities?: Partial<StorageCapabilities>
  readonly configFields?: readonly StorageConfigFieldDescriptor[]
  readonly requiredEnv?: readonly StorageEnvHint[]
}

export interface StorageDriverPackageMetadata {
  readonly name: string
  readonly version?: string
  readonly openMercato?: {
    readonly storageDriver?: StorageDriverMetadata
  }
}

export interface StorageProviderRegistrationInput<TSettings = unknown, TConfig = Record<string, unknown>> {
  readonly packageMetadata: unknown
  readonly load: () => Promise<StorageDriverDefinition<TSettings, TConfig>>
  readonly settings?: (env?: Record<string, string | undefined>) => unknown
  readonly requiredEnv?: readonly StorageEnvHint[]
}

export interface StorageProviderRegistration<TSettings = unknown, TConfig = Record<string, unknown>> {
  readonly contractVersion: typeof STORAGE_DRIVER_CONTRACT_VERSION
  readonly id: string
  readonly driverKey: string
  readonly mode: StorageMode
  readonly edition: StorageEdition
  readonly packageName: string
  readonly labelKey: string
  readonly defaultLabel: string
  readonly credentialModes: readonly StorageCredentialMode[]
  readonly capabilities: StorageCapabilities
  readonly configFields: readonly StorageConfigFieldDescriptor[]
  readonly requiredEnv: readonly StorageEnvHint[]
  readonly load: () => Promise<StorageDriverDefinition<TSettings, TConfig>>
  readonly settings: (env?: Record<string, string | undefined>) => unknown
}

export interface StorageProviderManifest {
  readonly storageProviders: readonly StorageProviderRegistration[]
  readonly retiredStorageProviderKeys?: readonly string[]
}

const STORAGE_ERROR_MARKER = Symbol.for('@open-mercato/StorageDriverError')

function isUrlSchemeChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 45 ||
    code === 46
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

const PEM_BEGIN_PREFIX = '-----BEGIN '
const PEM_END_PREFIX = '-----END '
const PEM_PRIVATE_KEY_SUFFIX = 'PRIVATE KEY-----'

function isPemLabelChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 32
  )
}

function matchPemPrivateKeyMarker(input: string, start: number, prefix: string): number {
  let index = start + prefix.length
  while (index < input.length) {
    if (input.startsWith(PEM_PRIVATE_KEY_SUFFIX, index)) {
      return index + PEM_PRIVATE_KEY_SUFFIX.length
    }
    if (!isPemLabelChar(input.charCodeAt(index))) {
      return -1
    }
    index += 1
  }
  return -1
}

function findNextPemPrivateKeyEnd(input: string, fromIndex: number): number {
  let searchFrom = fromIndex
  while (searchFrom < input.length) {
    const endStart = input.indexOf(PEM_END_PREFIX, searchFrom)
    if (endStart < 0) return -1
    const endAfter = matchPemPrivateKeyMarker(input, endStart, PEM_END_PREFIX)
    if (endAfter > 0) return endAfter
    searchFrom = endStart + PEM_END_PREFIX.length
  }
  return -1
}

function redactPemPrivateKeys(input: string): string {
  let result = ''
  let cursor = 0
  let searchFrom = 0
  while (searchFrom < input.length) {
    const beginStart = input.indexOf(PEM_BEGIN_PREFIX, searchFrom)
    if (beginStart < 0) break
    const headerEnd = matchPemPrivateKeyMarker(input, beginStart, PEM_BEGIN_PREFIX)
    if (headerEnd < 0) {
      searchFrom = beginStart + PEM_BEGIN_PREFIX.length
      continue
    }
    const blockEnd = findNextPemPrivateKeyEnd(input, headerEnd)
    if (blockEnd < 0) break
    result += input.slice(cursor, beginStart) + '[redacted-private-key]'
    cursor = blockEnd
    searchFrom = blockEnd
  }
  return cursor === 0 ? input : result + input.slice(cursor)
}

/**
 * Scrubs URL userinfo, SAS/SigV4 query params, Azure semicolon secrets, and PEM private key blocks.
 */
export function scrubStorageSecrets(message: string): string {
  return redactPemPrivateKeys(redactUrlUserinfo(message))
    .replace(
      /((?:^|[?&\s'"])(?:sig|signature|se|sp|sv|sr|st|token|access_token|X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential)=)[^&\s'"]+/gi,
      '$1[redacted]',
    )
    .replace(
      /((?:AccountKey|SharedAccessSignature|Password|Secret|AccessKey|SecretAccessKey|ClientSecret|PrivateKey)=)[^;\s'"]+/gi,
      '$1[redacted]',
    )
}

function sanitizeErrorCause(cause: unknown): Error {
  if (isStorageDriverError(cause)) return cause
  const rawMessage = cause instanceof Error ? cause.message : String(cause)
  const sanitized = new Error(scrubStorageSecrets(rawMessage))
  sanitized.name = cause instanceof Error ? cause.name : 'Error'
  return sanitized
}

export class StorageDriverError extends Error {
  readonly [STORAGE_ERROR_MARKER] = true
  readonly code: StorageDriverErrorCode
  readonly missing: readonly string[]

  constructor(
    code: StorageDriverErrorCode,
    message: string,
    options: { cause?: unknown; missing?: readonly string[] } = {},
  ) {
    super(scrubStorageSecrets(message))
    this.name = 'StorageDriverError'
    this.code = code
    this.missing = options.missing ? Object.freeze([...options.missing]) : Object.freeze([])
    if (options.cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: sanitizeErrorCause(options.cause),
        enumerable: false,
        configurable: true,
      })
    }
  }
}

export function isStorageDriverError(error: unknown): error is StorageDriverError {
  if (!error || typeof error !== 'object') return false
  if (error instanceof StorageDriverError) return true
  return (
    (error as Record<symbol, unknown>)[STORAGE_ERROR_MARKER] === true &&
    typeof (error as { code?: unknown }).code === 'string'
  )
}

/**
 * Recursively scans a config object and returns any forbidden secret key paths.
 */
export function findForbiddenStorageConfigSecretKeys(
  config: unknown,
  prefix = '',
  seen = new WeakSet<object>(),
): string[] {
  if (!config || typeof config !== 'object') return []
  if (seen.has(config)) return []
  seen.add(config)

  const hits: string[] = []
  if (Array.isArray(config)) {
    for (let i = 0; i < config.length; i += 1) {
      hits.push(...findForbiddenStorageConfigSecretKeys(config[i], `${prefix}[${i}]`, seen))
    }
    return hits
  }

  for (const [key, value] of Object.entries(config as Record<string, unknown>)) {
    const normalized = key.trim().toLowerCase().replace(/[_-]/g, '')
    const path = prefix ? `${prefix}.${key}` : key
    if (FORBIDDEN_SECRET_KEY_SET.has(normalized)) {
      hits.push(path)
      continue
    }
    if (value && typeof value === 'object') {
      hits.push(...findForbiddenStorageConfigSecretKeys(value, path, seen))
    }
  }
  return hits
}

const VALID_CREDENTIAL_MODES = new Set<StorageCredentialMode>(['none', 'env', 'integration', 'workload_identity'])
const VALID_FIELD_TYPES = new Set<StorageConfigFieldDescriptor['type']>(['text', 'url', 'boolean', 'select'])

function normalizeCapabilities(raw: unknown): StorageCapabilities {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return Object.freeze({
    streamingUpload: obj.streamingUpload === true,
    streamingDownload: obj.streamingDownload === true,
    conditionalCreateOnly: obj.conditionalCreateOnly === true,
    signedUrls: obj.signedUrls === true,
    listObjects: obj.listObjects === true,
    pendingUploadCleanup: obj.pendingUploadCleanup === true,
  })
}

function normalizeCredentialModes(raw: unknown): readonly StorageCredentialMode[] {
  if (!Array.isArray(raw) || raw.length === 0) return Object.freeze(['none'])
  const modes: StorageCredentialMode[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string' || !VALID_CREDENTIAL_MODES.has(entry as StorageCredentialMode)) {
      throw new StorageDriverError(
        'incompatible_driver',
        `Unsupported storageDriver credentialMode "${String(entry)}".`,
      )
    }
    if (!modes.includes(entry as StorageCredentialMode)) {
      modes.push(entry as StorageCredentialMode)
    }
  }
  return Object.freeze(modes)
}

function normalizeRequiredEnv(raw: unknown): readonly StorageEnvHint[] {
  if (!Array.isArray(raw)) return Object.freeze([])
  const hints: StorageEnvHint[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      throw new StorageDriverError(
        'incompatible_driver',
        'Invalid requiredEnv entry in storageDriver metadata.',
      )
    }
    const obj = entry as Record<string, unknown>
    if (typeof obj.envVar !== 'string' || obj.envVar.trim().length === 0) {
      throw new StorageDriverError(
        'incompatible_driver',
        'Each requiredEnv entry must declare a non-empty envVar.',
      )
    }
    if (typeof obj.defaultHint !== 'string' || obj.defaultHint.trim().length === 0) {
      throw new StorageDriverError(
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

function normalizeConfigFields(raw: unknown): readonly StorageConfigFieldDescriptor[] {
  if (!Array.isArray(raw)) return Object.freeze([])
  const fields: StorageConfigFieldDescriptor[] = []
  const seenKeys = new Set<string>()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      throw new StorageDriverError(
        'incompatible_driver',
        'Invalid configFields entry in storageDriver metadata.',
      )
    }
    const obj = entry as Record<string, unknown>
    const key = typeof obj.key === 'string' ? obj.key.trim() : ''
    if (!key) {
      throw new StorageDriverError(
        'incompatible_driver',
        'Each configFields entry must declare a non-empty key.',
      )
    }
    const normalizedKey = key.toLowerCase().replace(/[_-]/g, '')
    if (FORBIDDEN_SECRET_KEY_SET.has(normalizedKey)) {
      throw new StorageDriverError(
        'incompatible_driver',
        `Storage driver configFields cannot declare secret-bearing key "${key}".`,
      )
    }
    if (seenKeys.has(key)) {
      throw new StorageDriverError(
        'incompatible_driver',
        `Duplicate storage driver configField key "${key}".`,
      )
    }
    seenKeys.add(key)

    const type = obj.type as StorageConfigFieldDescriptor['type']
    if (!VALID_FIELD_TYPES.has(type)) {
      throw new StorageDriverError(
        'incompatible_driver',
        `Invalid configField type "${String(obj.type)}" for key "${key}".`,
      )
    }
    const labelKey = typeof obj.labelKey === 'string' ? obj.labelKey.trim() : ''
    const defaultLabel = typeof obj.defaultLabel === 'string' ? obj.defaultLabel.trim() : ''
    if (!labelKey || !defaultLabel) {
      throw new StorageDriverError(
        'incompatible_driver',
        `configField "${key}" must declare non-empty labelKey and defaultLabel.`,
      )
    }
    let options: readonly StorageConfigFieldOption[] | undefined
    if (Array.isArray(obj.options)) {
      options = Object.freeze(
        obj.options.map((opt) => {
          if (!opt || typeof opt !== 'object') {
            throw new StorageDriverError('incompatible_driver', `Invalid option in configField "${key}".`)
          }
          const rec = opt as Record<string, unknown>
          if (
            typeof rec.value !== 'string' ||
            typeof rec.labelKey !== 'string' ||
            typeof rec.defaultLabel !== 'string'
          ) {
            throw new StorageDriverError('incompatible_driver', `Invalid option fields in configField "${key}".`)
          }
          return Object.freeze({
            value: rec.value,
            labelKey: rec.labelKey,
            defaultLabel: rec.defaultLabel,
          })
        }),
      )
    }
    let credentialModes: readonly StorageCredentialMode[] | undefined
    if (Array.isArray(obj.credentialModes)) {
      credentialModes = normalizeCredentialModes(obj.credentialModes)
    }
    fields.push(
      Object.freeze({
        key,
        type,
        ...(obj.required === true ? { required: true } : {}),
        ...(obj.superAdminOrAllowlistedOnly === true ? { superAdminOrAllowlistedOnly: true } : {}),
        labelKey,
        defaultLabel,
        ...(typeof obj.placeholderKey === 'string' && obj.placeholderKey.trim()
          ? { placeholderKey: obj.placeholderKey.trim() }
          : {}),
        ...(typeof obj.defaultPlaceholder === 'string' && obj.defaultPlaceholder.trim()
          ? { defaultPlaceholder: obj.defaultPlaceholder.trim() }
          : {}),
        ...(typeof obj.helpKey === 'string' && obj.helpKey.trim() ? { helpKey: obj.helpKey.trim() } : {}),
        ...(typeof obj.defaultHelp === 'string' && obj.defaultHelp.trim()
          ? { defaultHelp: obj.defaultHelp.trim() }
          : {}),
        ...(options ? { options } : {}),
        ...(credentialModes ? { credentialModes } : {}),
      }),
    )
  }
  return Object.freeze(fields)
}

export function validateStorageDriverKey(driverKey: unknown, context = 'storageDriver'): string {
  const key = typeof driverKey === 'string' ? driverKey.trim() : ''
  if (!STORAGE_DRIVER_KEY_PATTERN.test(key)) {
    throw new StorageDriverError(
      'incompatible_driver',
      `${context} declares invalid driverKey "${key}".`,
    )
  }
  if ((STORAGE_RESERVED_DRIVER_KEYS as readonly string[]).includes(key)) {
    throw new StorageDriverError(
      'incompatible_driver',
      `${context} cannot claim reserved driverKey "${key}".`,
    )
  }
  return key
}

export function validateStorageDriverPackageMetadata(raw: unknown): {
  packageName: string
  driver: {
    readonly contractVersion: typeof STORAGE_DRIVER_CONTRACT_VERSION
    readonly id: string
    readonly driverKey: string
    readonly mode: StorageMode
    readonly edition: StorageEdition
    readonly labelKey: string
    readonly defaultLabel: string
    readonly credentialModes: readonly StorageCredentialMode[]
    readonly capabilities: StorageCapabilities
    readonly configFields: readonly StorageConfigFieldDescriptor[]
    readonly requiredEnv: readonly StorageEnvHint[]
  }
} {
  if (!raw || typeof raw !== 'object') {
    throw new StorageDriverError(
      'incompatible_driver',
      'Storage provider packageMetadata must be an object.',
    )
  }
  const pkg = raw as Record<string, unknown>
  const packageName = typeof pkg.name === 'string' ? pkg.name.trim() : ''
  if (!packageName) {
    throw new StorageDriverError(
      'incompatible_driver',
      'Storage provider packageMetadata.name must be a non-empty string.',
    )
  }
  const openMercato =
    pkg.openMercato && typeof pkg.openMercato === 'object'
      ? (pkg.openMercato as Record<string, unknown>)
      : null
  const driverMeta =
    openMercato?.storageDriver && typeof openMercato.storageDriver === 'object'
      ? (openMercato.storageDriver as Record<string, unknown>)
      : null
  if (!driverMeta) {
    throw new StorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" is missing openMercato.storageDriver metadata.`,
    )
  }
  if (driverMeta.contractVersion !== STORAGE_DRIVER_CONTRACT_VERSION) {
    throw new StorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" declares unsupported storageDriver contractVersion.`,
    )
  }
  const id = typeof driverMeta.id === 'string' ? driverMeta.id.trim() : ''
  if (!STORAGE_DRIVER_ID_PATTERN.test(id)) {
    throw new StorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" declares invalid storage driver id "${id}".`,
    )
  }
  if (
    id.startsWith(`${STORAGE_RESERVED_NAMESPACE}/`) &&
    !packageName.startsWith(STORAGE_FIRST_PARTY_SCOPE)
  ) {
    throw new StorageDriverError(
      'incompatible_driver',
      `Reserved driver namespace "${STORAGE_RESERVED_NAMESPACE}/" is restricted to ${STORAGE_FIRST_PARTY_SCOPE}* packages.`,
    )
  }
  const driverKey = validateStorageDriverKey(driverMeta.driverKey, `Package "${packageName}"`)
  if (driverMeta.mode !== 'local' && driverMeta.mode !== 'remote') {
    throw new StorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" declares unsupported storageDriver mode.`,
    )
  }
  if (driverMeta.edition !== 'oss' && driverMeta.edition !== 'enterprise') {
    throw new StorageDriverError(
      'incompatible_driver',
      `Package "${packageName}" declares unsupported storageDriver edition.`,
    )
  }

  const labelKey =
    typeof driverMeta.labelKey === 'string' && driverMeta.labelKey.trim().length > 0
      ? driverMeta.labelKey.trim()
      : `attachments.storageProviders.${driverKey}.label`
  const defaultLabel =
    typeof driverMeta.defaultLabel === 'string' && driverMeta.defaultLabel.trim().length > 0
      ? driverMeta.defaultLabel.trim()
      : driverKey

  return {
    packageName,
    driver: Object.freeze({
      contractVersion: STORAGE_DRIVER_CONTRACT_VERSION,
      id,
      driverKey,
      mode: driverMeta.mode,
      edition: driverMeta.edition,
      labelKey,
      defaultLabel,
      credentialModes: normalizeCredentialModes(driverMeta.credentialModes),
      capabilities: normalizeCapabilities(driverMeta.capabilities),
      configFields: normalizeConfigFields(driverMeta.configFields),
      requiredEnv: normalizeRequiredEnv(driverMeta.requiredEnv),
    }),
  }
}

export function defineStorageDriver<TSettings = unknown, TConfig = Record<string, unknown>>(
  definition: StorageDriverDefinition<TSettings, TConfig>,
): StorageDriverDefinition<TSettings, TConfig> {
  if (definition.contractVersion !== STORAGE_DRIVER_CONTRACT_VERSION) {
    throw new StorageDriverError(
      'incompatible_driver',
      'Storage driver must declare contractVersion = 1.',
    )
  }
  if (!STORAGE_DRIVER_ID_PATTERN.test(definition.id)) {
    throw new StorageDriverError(
      'incompatible_driver',
      `Invalid storage driver id "${definition.id}".`,
    )
  }
  validateStorageDriverKey(definition.driverKey, `Storage driver "${definition.id}"`)
  if (definition.mode !== 'local' && definition.mode !== 'remote') {
    throw new StorageDriverError(
      'incompatible_driver',
      `Invalid storage driver mode "${String(definition.mode)}".`,
    )
  }
  if (definition.edition !== 'oss' && definition.edition !== 'enterprise') {
    throw new StorageDriverError(
      'incompatible_driver',
      `Invalid storage driver edition "${String(definition.edition)}".`,
    )
  }
  if (
    typeof definition.create !== 'function' ||
    typeof definition.validateConfig !== 'function' ||
    typeof definition.settingsSchema?.safeParse !== 'function' ||
    typeof definition.configSchema?.safeParse !== 'function'
  ) {
    throw new StorageDriverError(
      'incompatible_driver',
      `Storage driver "${definition.id}" must implement create(), validateConfig(), settingsSchema.safeParse(), and configSchema.safeParse().`,
    )
  }
  if (definition.configFields) {
    normalizeConfigFields(definition.configFields)
  }
  return Object.freeze(definition)
}

export function defineStorageProviderRegistration<TSettings = unknown, TConfig = Record<string, unknown>>(
  input: StorageProviderRegistrationInput<TSettings, TConfig>,
): StorageProviderRegistration<TSettings, TConfig> {
  if (typeof input.load !== 'function') {
    throw new StorageDriverError(
      'incompatible_driver',
      'Storage provider registration requires a load() function.',
    )
  }
  const settingsFn = input.settings ?? (() => ({}))
  if (typeof settingsFn !== 'function') {
    throw new StorageDriverError(
      'incompatible_driver',
      'Storage provider registration settings must be a function when provided.',
    )
  }
  const { packageName, driver } = validateStorageDriverPackageMetadata(input.packageMetadata)
  const requiredEnv = input.requiredEnv
    ? normalizeRequiredEnv(input.requiredEnv)
    : driver.requiredEnv

  return Object.freeze({
    contractVersion: STORAGE_DRIVER_CONTRACT_VERSION,
    id: driver.id,
    driverKey: driver.driverKey,
    mode: driver.mode,
    edition: driver.edition,
    packageName,
    labelKey: driver.labelKey,
    defaultLabel: driver.defaultLabel,
    credentialModes: driver.credentialModes,
    capabilities: driver.capabilities,
    configFields: driver.configFields,
    requiredEnv,
    load: input.load,
    settings: settingsFn,
  })
}

export function validateRetiredStorageProviderKeys(
  retiredKeys: readonly string[] | undefined,
  activeRegistrations: readonly StorageProviderRegistration[] = [],
): readonly string[] {
  if (!retiredKeys || retiredKeys.length === 0) return Object.freeze([])
  const activeSet = new Set<string>()
  for (const reg of activeRegistrations) {
    activeSet.add(reg.driverKey)
    activeSet.add(reg.id)
  }
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const rawKey of retiredKeys) {
    const key = typeof rawKey === 'string' ? rawKey.trim() : ''
    if (!key || !STORAGE_DRIVER_KEY_PATTERN.test(key)) {
      throw new StorageDriverError(
        'incompatible_driver',
        `Invalid retiredStorageProviderKeys entry "${String(rawKey)}".`,
      )
    }
    if ((STORAGE_BUILTIN_DRIVER_KEYS as readonly string[]).includes(key)) {
      throw new StorageDriverError(
        'incompatible_driver',
        `Built-in storage driver key "${key}" cannot appear in retiredStorageProviderKeys.`,
      )
    }
    if (activeSet.has(key)) {
      throw new StorageDriverError(
        'incompatible_driver',
        `Retired storage provider key "${key}" collides with an active storageProviders registration.`,
      )
    }
    if (!seen.has(key)) {
      seen.add(key)
      normalized.push(key)
    }
  }
  return Object.freeze(normalized)
}

export function validateStorageProviderRegistrations(
  registrations: readonly StorageProviderRegistration[],
  retiredKeys?: readonly string[],
): {
  readonly storageProviders: readonly StorageProviderRegistration[]
  readonly retiredStorageProviderKeys: readonly string[]
} {
  const seenIds = new Set<string>()
  const seenKeys = new Set<string>()
  for (const reg of registrations) {
    if (
      !reg ||
      typeof reg !== 'object' ||
      reg.contractVersion !== STORAGE_DRIVER_CONTRACT_VERSION ||
      typeof reg.id !== 'string' ||
      !STORAGE_DRIVER_ID_PATTERN.test(reg.id) ||
      typeof reg.driverKey !== 'string' ||
      !STORAGE_DRIVER_KEY_PATTERN.test(reg.driverKey) ||
      (STORAGE_RESERVED_DRIVER_KEYS as readonly string[]).includes(reg.driverKey) ||
      (reg.mode !== 'local' && reg.mode !== 'remote') ||
      (reg.edition !== 'oss' && reg.edition !== 'enterprise') ||
      typeof reg.packageName !== 'string' ||
      reg.packageName.trim().length === 0 ||
      typeof reg.load !== 'function' ||
      typeof reg.settings !== 'function'
    ) {
      throw new StorageDriverError(
        'incompatible_driver',
        'Invalid storage provider registration entry.',
      )
    }
    if (
      reg.id.startsWith(`${STORAGE_RESERVED_NAMESPACE}/`) &&
      !reg.packageName.startsWith(STORAGE_FIRST_PARTY_SCOPE)
    ) {
      throw new StorageDriverError(
        'incompatible_driver',
        `Reserved driver namespace "${STORAGE_RESERVED_NAMESPACE}/" is restricted to ${STORAGE_FIRST_PARTY_SCOPE}* packages.`,
      )
    }
    if (seenIds.has(reg.id)) {
      throw new StorageDriverError(
        'incompatible_driver',
        `Duplicate storage provider registration id "${reg.id}".`,
      )
    }
    if (seenKeys.has(reg.driverKey)) {
      throw new StorageDriverError(
        'incompatible_driver',
        `Duplicate storage provider registration driverKey "${reg.driverKey}".`,
      )
    }
    seenIds.add(reg.id)
    seenKeys.add(reg.driverKey)
  }

  const validatedRetired = validateRetiredStorageProviderKeys(retiredKeys, registrations)
  return Object.freeze({
    storageProviders: Object.freeze([...registrations]),
    retiredStorageProviderKeys: validatedRetired,
  })
}

type StorageManifestLoader = () => Promise<StorageProviderManifest>

interface GlobalStorageManifestState {
  loader: StorageManifestLoader | null
  cached: {
    readonly storageProviders: readonly StorageProviderRegistration[]
    readonly retiredStorageProviderKeys: readonly string[]
  } | null
}

const MANIFEST_STATE_KEY = Symbol.for('@open-mercato/shared/storage-provider-manifest')

function getManifestState(): GlobalStorageManifestState {
  const globalObj = globalThis as Record<symbol, GlobalStorageManifestState | undefined>
  if (!globalObj[MANIFEST_STATE_KEY]) {
    globalObj[MANIFEST_STATE_KEY] = { loader: null, cached: null }
  }
  return globalObj[MANIFEST_STATE_KEY]!
}

export function setStorageProviderManifestLoader(loader: StorageManifestLoader | null): void {
  const state = getManifestState()
  state.loader = loader
  state.cached = null
}

export function registerStorageProviderManifest(
  registrations: readonly StorageProviderRegistration[],
  retiredKeys: readonly string[] = [],
): void {
  const state = getManifestState()
  state.cached = validateStorageProviderRegistrations(registrations, retiredKeys)
}

export function readCachedStorageProviderManifest(): {
  readonly storageProviders: readonly StorageProviderRegistration[]
  readonly retiredStorageProviderKeys: readonly string[]
} {
  const state = getManifestState()
  return (
    state.cached ??
    Object.freeze({
      storageProviders: Object.freeze([]),
      retiredStorageProviderKeys: Object.freeze([]),
    })
  )
}

export async function readStorageProviderManifest(): Promise<{
  readonly storageProviders: readonly StorageProviderRegistration[]
  readonly retiredStorageProviderKeys: readonly string[]
}> {
  const state = getManifestState()
  if (state.cached !== null) {
    return state.cached
  }
  if (!state.loader) {
    return Object.freeze({
      storageProviders: Object.freeze([]),
      retiredStorageProviderKeys: Object.freeze([]),
    })
  }
  const loaded = await state.loader()
  const list = Array.isArray(loaded?.storageProviders) ? loaded.storageProviders : []
  const retired = Array.isArray(loaded?.retiredStorageProviderKeys) ? loaded.retiredStorageProviderKeys : []
  state.cached = validateStorageProviderRegistrations(list, retired)
  return state.cached
}

export function resetStorageProviderManifestForTests(): void {
  const state = getManifestState()
  state.loader = null
  state.cached = null
}
