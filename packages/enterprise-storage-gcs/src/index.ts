import { PassThrough, Transform, type Readable, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import {
  STORAGE_DRIVER_CONTRACT_VERSION,
  StorageDriverError,
  defineStorageDriver,
  findForbiddenStorageConfigSecretKeys,
  isStorageDriverError,
  scrubStorageSecrets,
  type StorageCapabilities,
  type StorageConfigFieldDescriptor,
  type StorageDriverDefinition,
  type StorageDriverErrorCode,
  type StorageDriverHost,
  type StorageDriverInstance,
  type StorageDriverLogger,
  type StorageDriverScope,
  type StorageEnvHint,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  assertCredentialsEnvPrefixAllowed,
  assertEnterpriseStorageEnabled,
  assertSafeCustodyFile,
  assertSafeStorageEndpoint,
  assertStaticallySafeStorageEndpoint,
  assertStorageKeyScoped,
  assertStorageListPrefixScoped,
  buildStorageObjectKey,
  filterScopedObjects,
  isAllowInternalStorageEndpointsEnabled,
  normalizeObjectPathPrefix,
  parseAllowedCredentialPrefixes,
  toLocalPathFromStream,
  trimSlashes,
  type HostLookup,
  type StorageObjectScope,
} from '@open-mercato/enterprise-storage-kit'

export const GCS_PACKAGE_NAME = '@open-mercato/enterprise-storage-gcs' as const
export const GCS_PROVIDER_ID = 'open-mercato/gcs' as const
export const GCS_DRIVER_KEY = 'gcs' as const
export const GCS_ALLOWED_CREDENTIAL_PREFIXES_ENV =
  'OM_STORAGE_GCS_ALLOWED_CREDENTIAL_PREFIXES' as const
export const GCS_ALLOWED_BUCKETS_ENV =
  'OM_STORAGE_GCS_ALLOWED_BUCKETS' as const
export const DEFAULT_GCS_TIMEOUT_MS = 30_000
export const DEFAULT_GCS_SIGNED_URL_EXPIRES_SECONDS = 900
export const MAX_GCS_SIGNED_URL_EXPIRES_SECONDS = 7 * 24 * 60 * 60

export type GcsAuthMode = 'key_file' | 'workload_identity'

const BUCKET_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,220}[a-z0-9])?$/
const ENV_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/
const DISALLOWED_CONFIG_KEYS = new Set([
  'endpoint',
  'apiendpoint',
  'publicbaseurl',
  'keyfile',
  'keyfilename',
])

export const GCS_CAPABILITIES: StorageCapabilities = Object.freeze({
  streamingUpload: true,
  streamingDownload: true,
  conditionalCreateOnly: true,
  signedUrls: true,
  listObjects: true,
  pendingUploadCleanup: true,
})

export const GCS_CONFIG_FIELDS: readonly StorageConfigFieldDescriptor[] = Object.freeze([
  Object.freeze({
    key: 'bucket',
    type: 'text',
    superAdminOrAllowlistedOnly: true,
    labelKey: 'attachments.partitions.form.bucketLabel',
    defaultLabel: 'Bucket',
    placeholderKey: 'attachments.partitions.form.bucketPlaceholder',
    defaultPlaceholder: 'Leave empty to use OM_STORAGE_GCS_BUCKET',
  }),
  Object.freeze({
    key: 'pathPrefix',
    type: 'text',
    labelKey: 'attachments.partitions.form.pathPrefixLabel',
    defaultLabel: 'Path prefix',
    placeholderKey: 'attachments.partitions.form.pathPrefixPlaceholder',
    defaultPlaceholder: 'Optional key prefix inside bucket',
  }),
  Object.freeze({
    key: 'credentialsEnvPrefix',
    type: 'text',
    superAdminOrAllowlistedOnly: true,
    labelKey: 'attachments.partitions.form.credentialsEnvPrefixLabel',
    defaultLabel: 'Credentials env prefix',
    helpKey: 'attachments.partitions.form.credentialsEnvPrefixHelp',
    defaultHelp:
      'Reads {PREFIX}_KEY_FILE (0600 non-symlink service-account key file) from environment variables (superadmin or allowlisted prefixes only).',
    credentialModes: Object.freeze(['env'] as const),
  }),
])

export const GCS_REQUIRED_ENV: readonly StorageEnvHint[] = Object.freeze([
  Object.freeze({
    envVar: 'OM_STORAGE_GCS_BUCKET',
    hintKey: 'attachments.storageProviders.gcs.env.bucket',
    defaultHint: 'Default Google Cloud Storage bucket name',
  }),
])

function optionalTrimmedString(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function validateSafePathPrefix(value: string): boolean {
  try {
    normalizeObjectPathPrefix(value)
    return true
  } catch {
    return false
  }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return value.slice(0, end)
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (value.includes('?') || value.includes('#') || parsed.search || parsed.hash) return false
    return true
  } catch {
    return false
  }
}

function assertStaticallySafeGcsEndpoint(
  rawEndpoint: string,
  options: {
    readonly allowInternal?: boolean
    readonly env?: Record<string, string | undefined>
  } = {},
): void {
  const allowInternal =
    options.allowInternal ?? isAllowInternalStorageEndpointsEnabled(options.env)
  let parsed: URL
  try {
    parsed = new URL(rawEndpoint)
  } catch {
    throw new StorageDriverError(
      'unsafe_endpoint',
      'Google Cloud Storage endpoint must be a valid URL.',
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new StorageDriverError(
      'unsafe_endpoint',
      'Google Cloud Storage endpoint must use http: or https: protocol.',
    )
  }
  if (rawEndpoint.includes('?') || rawEndpoint.includes('#') || parsed.search || parsed.hash) {
    throw new StorageDriverError(
      'unsafe_endpoint',
      'Google Cloud Storage endpoint must not contain query string or fragment.',
    )
  }
  if (allowInternal !== true && parsed.protocol !== 'https:') {
    throw new StorageDriverError(
      'unsafe_endpoint',
      'Google Cloud Storage custom endpoint must use https:// unless OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true.',
    )
  }
  assertStaticallySafeStorageEndpoint(rawEndpoint, {
    allowInternal,
    env: options.env,
  })
}

const bucketSchema = z
  .string()
  .trim()
  .min(1, 'Bucket name cannot be empty')
  .max(222, 'Bucket name must be at most 222 characters')
  .regex(
    BUCKET_PATTERN,
    'Bucket name must use lowercase letters, digits, dots, hyphens, or underscores',
  )
  .refine((val) => !val.includes('..'), 'Bucket name cannot contain consecutive dots')

const pathPrefixSchema = z
  .string()
  .trim()
  .max(256, 'pathPrefix must be at most 256 characters')
  .refine(validateSafePathPrefix, 'pathPrefix contains unsafe or traversal path segments')

const credentialsEnvPrefixSchema = z
  .string()
  .trim()
  .regex(
    ENV_PREFIX_PATTERN,
    'credentialsEnvPrefix must start with an uppercase letter and contain only A-Z, 0-9, and _',
  )

function parseAllowedGcsBuckets(raw: string | undefined): string[] {
  const buckets: string[] = []
  const seen = new Set<string>()
  for (const trimmed of parseCommaSeparatedList(raw)) {
    const parsed = bucketSchema.safeParse(trimmed)
    if (!parsed.success) {
      throw new StorageDriverError(
        'invalid_settings',
        `Invalid bucket "${trimmed}" in ${GCS_ALLOWED_BUCKETS_ENV}.`,
      )
    }
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data)
      buckets.push(parsed.data)
    }
  }
  return buckets
}

export const gcsSettingsSchema = z.object({
  bucket: z.preprocess(optionalTrimmedString, bucketSchema.optional()),
  projectId: z.preprocess(optionalTrimmedString, z.string().min(1).optional()),
  keyFile: z.preprocess(optionalTrimmedString, z.string().min(1).optional()),
  pathPrefix: z.preprocess(optionalTrimmedString, pathPrefixSchema.optional()),
  endpoint: z.preprocess(
    optionalTrimmedString,
    z
      .string()
      .refine(
        isValidHttpUrl,
        'OM_STORAGE_GCS_ENDPOINT must be a valid HTTP(S) URL without query string or fragment',
      )
      .optional(),
  ),
  allowedBuckets: z
    .union([
      z.array(bucketSchema),
      z.string().transform((raw, ctx) => {
        try {
          return parseAllowedGcsBuckets(raw)
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              error instanceof Error ? error.message : 'Invalid allowedBuckets',
          })
          return z.NEVER
        }
      }),
    ])
    .optional(),
  allowedCredentialPrefixes: z
    .union([
      z.array(credentialsEnvPrefixSchema),
      z.string().transform((raw, ctx) => {
        try {
          return parseAllowedCredentialPrefixes(raw)
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              error instanceof Error ? error.message : 'Invalid allowedCredentialPrefixes',
          })
          return z.NEVER
        }
      }),
    ])
    .optional(),
  timeoutMs: z.preprocess(
    optionalTrimmedString,
    z.coerce.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
  ),
  allowInternalEndpoints: z.boolean().optional(),
})

export type GcsSettings = z.infer<typeof gcsSettingsSchema>

function findDisallowedConfigKeys(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const hits: string[] = []
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined) continue
    const normalized = key.trim().toLowerCase().replace(/[_-]/g, '')
    if (DISALLOWED_CONFIG_KEYS.has(normalized)) {
      hits.push(key)
    }
  }
  return hits
}

const gcsConfigObjectSchema = z
  .object({
    bucket: z.preprocess(optionalTrimmedString, bucketSchema.optional()),
    pathPrefix: z.preprocess(optionalTrimmedString, pathPrefixSchema.optional()),
    credentialsEnvPrefix: z.preprocess(
      optionalTrimmedString,
      credentialsEnvPrefixSchema.optional(),
    ),
  })
  .strict()

export const gcsConfigSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (raw === undefined || raw === null) return
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Google Cloud Storage configuration must be an object.',
      })
      return
    }
    const secretKeys = findForbiddenStorageConfigSecretKeys(raw)
    if (secretKeys.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Secret keys are not allowed in Google Cloud Storage configuration: ${secretKeys.join(', ')}.`,
      })
    }
    const disallowedKeys = findDisallowedConfigKeys(raw)
    for (const key of disallowedKeys) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `Field "${key}" cannot be configured per partition or caller; configure deployment environment variables instead.`,
      })
    }
  })
  .transform((raw) => (raw === undefined || raw === null ? {} : raw))
  .pipe(gcsConfigObjectSchema)

export type GcsConfig = z.infer<typeof gcsConfigSchema>

export function readGcsSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const allowInternal = isAllowInternalStorageEndpointsEnabled(env)
  const rawAllowedPrefixes = env[GCS_ALLOWED_CREDENTIAL_PREFIXES_ENV]?.trim()
  const rawAllowedBuckets = env[GCS_ALLOWED_BUCKETS_ENV]?.trim()
  return {
    bucket: env.OM_STORAGE_GCS_BUCKET?.trim() || undefined,
    projectId: env.OM_STORAGE_GCS_PROJECT_ID?.trim() || undefined,
    keyFile: env.OM_STORAGE_GCS_KEY_FILE?.trim() || undefined,
    pathPrefix: env.OM_STORAGE_GCS_PATH_PREFIX?.trim() || undefined,
    endpoint: env.OM_STORAGE_GCS_ENDPOINT?.trim() || undefined,
    allowedBuckets: rawAllowedBuckets || undefined,
    allowedCredentialPrefixes: rawAllowedPrefixes || undefined,
    timeoutMs: env.OM_STORAGE_GCS_TIMEOUT_MS?.trim() || undefined,
    allowInternalEndpoints: allowInternal,
  }
}

function normalizeEndpointForBinding(endpoint: string | undefined): string {
  const trimmed = endpoint?.trim() ?? ''
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const normalizedPath = trimTrailingSlashes(parsed.pathname)
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normalizedPath}`
  } catch {
    return trimTrailingSlashes(trimmed)
  }
}

export function normalizeGcsBinding(input: {
  readonly settings: GcsSettings
  readonly config: Readonly<Record<string, unknown>>
}): Record<string, unknown> {
  const rawBucket =
    typeof input.config.bucket === 'string' && input.config.bucket.trim()
      ? input.config.bucket.trim()
      : (input.settings.bucket?.trim() ?? '')
  const projectId = input.settings.projectId?.trim() ?? ''
  const rawPathPrefix =
    typeof input.config.pathPrefix === 'string' && input.config.pathPrefix.trim()
      ? input.config.pathPrefix
      : (input.settings.pathPrefix ?? '')
  let normalizedPrefix = ''
  try {
    normalizedPrefix = trimTrailingSlashes(normalizeObjectPathPrefix(rawPathPrefix))
  } catch {
    normalizedPrefix = trimSlashes(rawPathPrefix.trim())
  }
  const credentialsEnvPrefix =
    typeof input.config.credentialsEnvPrefix === 'string'
      ? input.config.credentialsEnvPrefix.trim()
      : ''
  const endpoint = normalizeEndpointForBinding(input.settings.endpoint)

  return {
    bucket: rawBucket,
    projectId,
    endpoint,
    pathPrefix: normalizedPrefix,
    credentialsEnvPrefix,
  }
}

export function scrubGcsSecrets(message: string): string {
  return scrubStorageSecrets(message)
    .replace(
      /((?:^|[?&\s'"])(?:X-Goog-Signature|X-Goog-Credential|GoogleAccessId)=)[^&\s'"]+/gi,
      '$1[redacted]',
    )
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
    .replace(
      /("(?:private_key|private_key_id|client_secret|refresh_token)"\s*:\s*")[^"]*(")/gi,
      '$1[redacted]$2',
    )
}

export interface ResolveGcsAuthOptions {
  readonly settings: GcsSettings
  readonly credentialsEnvPrefix?: string
  readonly env?: Record<string, string | undefined>
  readonly isSuperAdmin?: boolean
  readonly allowedCredentialPrefixes?: readonly string[]
}

export interface ResolvedGcsAuth {
  readonly authMode: GcsAuthMode
  readonly keyFilename?: string
}

/**
 * Resolves GCS authentication strictly following the spec precedence:
 * 1. Superadmin / allowlisted `{PREFIX}_KEY_FILE` (`0600` non-symlink custody check)
 * 2. Deployment `OM_STORAGE_GCS_KEY_FILE` (`0600` non-symlink custody check)
 * 3. Native GCP Application Default Credentials / Workload Identity (no key file)
 */
export async function resolveGcsAuth(
  options: ResolveGcsAuthOptions,
): Promise<ResolvedGcsAuth> {
  const env = options.env ?? process.env
  assertEnterpriseStorageEnabled(env, GCS_PACKAGE_NAME)
  const prefix = options.credentialsEnvPrefix?.trim()

  if (prefix) {
    if (!ENV_PREFIX_PATTERN.test(prefix)) {
      throw new StorageDriverError(
        'invalid_config',
        'Invalid credentialsEnvPrefix format. Expected uppercase letters, digits, and underscores.',
      )
    }

    if (options.isSuperAdmin !== true) {
      const mergedAllowlist = [
        ...(options.allowedCredentialPrefixes ?? []),
        ...(options.settings.allowedCredentialPrefixes ?? []),
        ...parseAllowedCredentialPrefixes(env[GCS_ALLOWED_CREDENTIAL_PREFIXES_ENV]),
      ]
      assertCredentialsEnvPrefixAllowed(prefix, {
        allowedPrefixes: mergedAllowlist,
        isSuperAdmin: false,
        providerName: GCS_DRIVER_KEY,
      })
    }

    const keyFileEnv = `${prefix}_KEY_FILE`
    const keyFilePath = env[keyFileEnv]?.trim()
    if (!keyFilePath) {
      throw new StorageDriverError(
        'invalid_config',
        `Google Cloud Storage credentialsEnvPrefix "${prefix}" is missing required environment variable: ${keyFileEnv}.`,
        { missing: [keyFileEnv] },
      )
    }

    const validatedPath = await assertSafeCustodyFile(keyFilePath, keyFileEnv)
    return { authMode: 'key_file', keyFilename: validatedPath }
  }

  const defaultKeyFile = options.settings.keyFile?.trim()
  if (defaultKeyFile) {
    const validatedPath = await assertSafeCustodyFile(defaultKeyFile, 'OM_STORAGE_GCS_KEY_FILE')
    return { authMode: 'key_file', keyFilename: validatedPath }
  }

  const adcEnvPath = env.GOOGLE_APPLICATION_CREDENTIALS?.trim()
  if (adcEnvPath) {
    await assertSafeCustodyFile(adcEnvPath, 'GOOGLE_APPLICATION_CREDENTIALS')
  }
  const processAdcPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim()
  if (processAdcPath && processAdcPath !== adcEnvPath) {
    await assertSafeCustodyFile(processAdcPath, 'GOOGLE_APPLICATION_CREDENTIALS')
  }

  return { authMode: 'workload_identity' }
}

export interface GcsStorageClientConfig {
  readonly projectId?: string
  readonly keyFilename?: string
  readonly apiEndpoint?: string
  readonly timeout?: number
  readonly retryOptions?: { readonly totalTimeout?: number }
}

export interface GcsFileMetadataLike {
  readonly size?: string | number
  readonly contentType?: string
  readonly updated?: string
  readonly timeCreated?: string
  readonly etag?: string
  readonly generation?: string | number
}

export interface GcsFileLike {
  readonly name: string
  readonly metadata?: GcsFileMetadataLike
  save(
    data: Buffer | string,
    options?: {
      resumable?: boolean
      contentType?: string
      preconditionOpts?: { ifGenerationMatch?: number }
      timeout?: number
      validation?: string | boolean
    },
  ): Promise<void>
  createWriteStream(options?: {
    resumable?: boolean
    contentType?: string
    preconditionOpts?: { ifGenerationMatch?: number }
    timeout?: number
    validation?: string | boolean
  }): Writable
  download(options?: Record<string, unknown>): Promise<[Buffer]>
  createReadStream(options?: Record<string, unknown>): Readable
  getMetadata?(options?: Record<string, unknown>): Promise<[GcsFileMetadataLike, ...unknown[]]>
  exists?(options?: Record<string, unknown>): Promise<[boolean]>
  delete(options?: { ignoreNotFound?: boolean }): Promise<unknown>
  getSignedUrl(config: {
    version: 'v4'
    action: 'read' | 'write' | 'delete' | 'resumable'
    expires: number | Date | string
    contentType?: string
    extensionHeaders?: Record<string, string>
  }): Promise<[string]>
}

export interface GcsBucketLike {
  exists(options?: Record<string, unknown>): Promise<[boolean]>
  file(name: string): GcsFileLike
  getFiles(options?: {
    prefix?: string
    maxResults?: number
    pageToken?: string
    autoPaginate?: boolean
  }): Promise<[readonly GcsFileLike[], Record<string, unknown> | null | undefined, ...unknown[]]>
}

export interface GcsStorageLike {
  bucket(name: string): GcsBucketLike
}

export type GcsStorageFactory = (
  config: GcsStorageClientConfig,
) => Promise<GcsStorageLike> | GcsStorageLike

async function defaultGcsStorageFactory(config: GcsStorageClientConfig): Promise<GcsStorageLike> {
  const { Storage } = await import('@google-cloud/storage')
  const client = new Storage({
    ...(config.projectId ? { projectId: config.projectId } : {}),
    ...(config.keyFilename ? { keyFilename: config.keyFilename } : {}),
    ...(config.apiEndpoint ? { apiEndpoint: config.apiEndpoint } : {}),
    ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
    ...(config.retryOptions ? { retryOptions: config.retryOptions } : {}),
  })
  return client as unknown as GcsStorageLike
}

function extractGcsStatusCode(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const errObj = error as {
    code?: number | string
    status?: number | string
    statusCode?: number | string
    response?: { status?: number | string; statusCode?: number | string }
  }
  const candidates = [
    errObj.code,
    errObj.status,
    errObj.statusCode,
    errObj.response?.status,
    errObj.response?.statusCode,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
    if (typeof candidate === 'string' && /^\d{3}$/.test(candidate.trim())) {
      return Number.parseInt(candidate.trim(), 10)
    }
  }
  return null
}

function extractGcsReason(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const errObj = error as {
    errors?: Array<{ reason?: string }>
    reason?: string
  }
  if (typeof errObj.reason === 'string' && errObj.reason) return errObj.reason
  const firstReason = errObj.errors?.[0]?.reason
  return typeof firstReason === 'string' ? firstReason : ''
}

function createScrubbedCause(error: unknown): Error {
  if (isStorageDriverError(error)) return error
  const rawMessage = error instanceof Error ? error.message : String(error)
  const sanitized = new Error(scrubGcsSecrets(rawMessage))
  sanitized.name = error instanceof Error ? error.name : 'Error'
  return sanitized
}

function classifyGcsError(
  error: unknown,
  fallback: StorageDriverErrorCode,
  options: { readonly treat404AsNotFound?: boolean; readonly forSigning?: boolean } = {},
): StorageDriverError {
  if (isStorageDriverError(error)) return error

  const status = extractGcsStatusCode(error)
  const reason = extractGcsReason(error).toLowerCase()
  const errName = error instanceof Error ? error.name : ''
  const rawMessage = error instanceof Error ? error.message : String(error)
  const safeMessage = scrubGcsSecrets(rawMessage)
  const cause = createScrubbedCause(error)
  const rawCode =
    error && typeof error === 'object' ? String((error as { code?: unknown }).code ?? '') : ''

  if (
    status === 408 ||
    status === 504 ||
    rawCode === 'ETIMEDOUT' ||
    rawCode === 'ABORT_ERR' ||
    errName === 'AbortError' ||
    errName === 'TimeoutError' ||
    /timed?\s*out/i.test(rawMessage)
  ) {
    return new StorageDriverError('timeout', `GCS operation timed out: ${safeMessage}`, { cause })
  }

  if (options.forSigning) {
    if (
      errName === 'SigningError' ||
      status === 401 ||
      status === 403 ||
      reason === 'autherror' ||
      reason === 'forbidden' ||
      /signblob|iam\.serviceaccounts\.signblob|cannot sign|client_email|unauthenticated|invalid_grant|permission|forbidden|default credentials/i.test(
        rawMessage,
      )
    ) {
      return new StorageDriverError(
        'auth_failed',
        `GCS V4 signed URL generation failed (verify service account key or IAM iam.serviceAccounts.signBlob permission): ${safeMessage}`,
        { cause },
      )
    }
  }

  if (
    options.treat404AsNotFound !== false &&
    (status === 404 ||
      reason === 'notfound' ||
      /no\s+such\s+object|not\s*found/i.test(rawMessage))
  ) {
    return new StorageDriverError('object_not_found', `GCS object not found: ${safeMessage}`, {
      cause,
    })
  }

  if (
    status === 412 ||
    reason === 'conditionnotmet' ||
    /precondition\s*failed|ifgenerationmatch|condition\s*not\s*met/i.test(rawMessage)
  ) {
    return new StorageDriverError(
      'object_already_exists',
      `GCS object already exists (ifGenerationMatch precondition failed): ${safeMessage}`,
      { cause },
    )
  }

  if (
    status === 401 ||
    reason === 'autherror' ||
    /unauthenticated|invalid_grant|could not load the default credentials|unable to detect a project id/i.test(
      rawMessage,
    )
  ) {
    return new StorageDriverError('auth_failed', `GCS authentication failed: ${safeMessage}`, {
      cause,
    })
  }

  if (
    status === 403 ||
    reason === 'forbidden' ||
    /permission|forbidden|access\s*denied/i.test(rawMessage)
  ) {
    return new StorageDriverError('permission_denied', `GCS permission denied: ${safeMessage}`, {
      cause,
    })
  }

  return new StorageDriverError(fallback, `GCS operation failed: ${safeMessage}`, { cause })
}

async function waitWithSignal<Result>(
  request: () => Promise<Result>,
  signal: AbortSignal,
): Promise<Result> {
  signal.throwIfAborted()
  let onAbort: () => void = () => undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([
      aborted,
      Promise.resolve().then(() => {
        signal.throwIfAborted()
        return request()
      }),
    ])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function parseGcsSize(raw: string | number | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
  if (typeof raw === 'string') {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return 0
}

function parseGcsDate(raw: string | undefined): Date {
  if (!raw) return new Date(0)
  const parsed = new Date(raw)
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed
}

function assertCleanRawConfig(rawConfig: Readonly<Record<string, unknown>> | undefined): void {
  if (!rawConfig) return
  const secretKeys = findForbiddenStorageConfigSecretKeys(rawConfig)
  if (secretKeys.length > 0) {
    throw new StorageDriverError(
      'invalid_config',
      `Secret keys are not allowed in Google Cloud Storage configuration: ${secretKeys.join(', ')}.`,
    )
  }
  const disallowedKeys = findDisallowedConfigKeys(rawConfig)
  if (disallowedKeys.length > 0) {
    throw new StorageDriverError(
      'invalid_config',
      `Fields "${disallowedKeys.join(', ')}" cannot be configured per partition or caller.`,
    )
  }
}

export interface GcsDriverOptions {
  readonly settings: GcsSettings
  readonly config?: Readonly<Record<string, unknown>>
  readonly env?: Record<string, string | undefined>
  readonly scope?: StorageDriverScope | null
  readonly namespace?: string
  readonly logger?: StorageDriverLogger
  readonly isSuperAdmin?: boolean
  readonly lookupHost?: HostLookup
  readonly storageFactory?: GcsStorageFactory
  readonly storageClient?: GcsStorageLike
}

export class GcsStorageDriver implements StorageDriverInstance {
  readonly key = GCS_DRIVER_KEY
  readonly providerId = GCS_PROVIDER_ID
  readonly capabilities: StorageCapabilities = GCS_CAPABILITIES

  private readonly settings: GcsSettings
  private readonly parsedConfig: GcsConfig
  private readonly env: Record<string, string | undefined>
  private readonly bucket: string
  private readonly projectId?: string
  private readonly endpoint?: string
  private readonly allowInternalEndpoints: boolean
  private readonly pathPrefix: string
  private readonly timeoutMs: number
  private readonly scope: StorageDriverScope | null
  private readonly defaultNamespace?: string
  private readonly logger?: StorageDriverLogger
  private readonly isSuperAdmin?: boolean
  private readonly lookupHost?: HostLookup
  private readonly storageFactory: GcsStorageFactory
  private readonly activeUploads = new Map<string, Set<Writable>>()

  private client: GcsStorageLike | null
  private bucketHandle: GcsBucketLike | null = null
  private initPromise: Promise<GcsBucketLike> | null = null
  private resolvedAuthMode: GcsAuthMode = 'workload_identity'
  private resolvedKeyFilename?: string

  constructor(options: GcsDriverOptions) {
    const env = options.env ?? process.env
    assertEnterpriseStorageEnabled(env, GCS_PACKAGE_NAME)

    assertCleanRawConfig(options.config)

    const parsedSettings = gcsSettingsSchema.safeParse(options.settings)
    if (!parsedSettings.success) {
      const detail = parsedSettings.error.issues
        .map((issue) => `${issue.path.map(String).join('.') || 'settings'}: ${issue.message}`)
        .join('; ')
      throw new StorageDriverError(
        'invalid_settings',
        `Invalid Google Cloud Storage settings: ${detail}`,
      )
    }

    const parsedConfig = gcsConfigSchema.safeParse(options.config ?? {})
    if (!parsedConfig.success) {
      const detail = parsedConfig.error.issues
        .map((issue) => `${issue.path.map(String).join('.') || 'config'}: ${issue.message}`)
        .join('; ')
      throw new StorageDriverError(
        'invalid_config',
        `Invalid Google Cloud Storage configuration: ${detail}`,
      )
    }

    const settings = parsedSettings.data
    const config = parsedConfig.data

    const bucket = config.bucket ?? settings.bucket
    if (!bucket) {
      throw new StorageDriverError(
        'invalid_config',
        'Google Cloud Storage requires a bucket in partition/caller config or OM_STORAGE_GCS_BUCKET.',
        { missing: ['OM_STORAGE_GCS_BUCKET'] },
      )
    }

    if (config.bucket && config.bucket !== settings.bucket && options.isSuperAdmin !== true) {
      const envDefaultBucket = env.OM_STORAGE_GCS_BUCKET?.trim()
      const mergedAllowedBuckets = new Set<string>([
        ...(settings.allowedBuckets ?? []),
        ...parseAllowedGcsBuckets(env[GCS_ALLOWED_BUCKETS_ENV]),
        ...(envDefaultBucket ? [envDefaultBucket] : []),
      ])
      if (!mergedAllowedBuckets.has(config.bucket)) {
        throw new StorageDriverError(
          'permission_denied',
          `Google Cloud Storage bucket override "${config.bucket}" requires superadmin privileges or an allowlisted bucket in ${GCS_ALLOWED_BUCKETS_ENV}.`,
        )
      }
    }

    const endpoint = settings.endpoint ? trimTrailingSlashes(settings.endpoint) : undefined
    const allowInternal =
      settings.allowInternalEndpoints ?? isAllowInternalStorageEndpointsEnabled(env)

    if (endpoint) {
      assertStaticallySafeGcsEndpoint(endpoint, { allowInternal, env })
    }

    if (config.credentialsEnvPrefix && options.isSuperAdmin !== true) {
      const mergedAllowlist = [
        ...(settings.allowedCredentialPrefixes ?? []),
        ...parseAllowedCredentialPrefixes(env[GCS_ALLOWED_CREDENTIAL_PREFIXES_ENV]),
      ]
      assertCredentialsEnvPrefixAllowed(config.credentialsEnvPrefix, {
        allowedPrefixes: mergedAllowlist,
        isSuperAdmin: false,
        providerName: GCS_DRIVER_KEY,
      })
    }

    const pathPrefix = normalizeObjectPathPrefix(config.pathPrefix ?? settings.pathPrefix)

    let validatedScope: StorageDriverScope | null = null
    if (options.scope) {
      const orgId = options.scope.organizationId?.trim()
      const tenantId = options.scope.tenantId?.trim()
      if (!orgId || !tenantId) {
        throw new StorageDriverError(
          'scope_violation',
          'Google Cloud Storage driver requires both organizationId and tenantId when scoped.',
        )
      }
      validatedScope = { organizationId: orgId, tenantId }
    }

    this.settings = settings
    this.parsedConfig = config
    this.env = env
    this.bucket = bucket
    this.projectId = settings.projectId
    this.endpoint = endpoint
    this.allowInternalEndpoints = allowInternal
    this.pathPrefix = pathPrefix
    this.timeoutMs = settings.timeoutMs ?? DEFAULT_GCS_TIMEOUT_MS
    this.scope = validatedScope
    this.defaultNamespace = options.namespace?.trim() || undefined
    this.logger = options.logger
    this.isSuperAdmin = options.isSuperAdmin
    this.lookupHost = options.lookupHost
    this.storageFactory = options.storageFactory ?? defaultGcsStorageFactory
    this.client = options.storageClient ?? null
    if (this.client) {
      this.bucketHandle = this.client.bucket(this.bucket)
    }
  }

  /**
   * Async factory that eagerly enforces Enterprise gating, SSRF DNS checks,
   * 0600 non-symlink custody-file validation, and initializes the GCS client.
   */
  static async create(options: GcsDriverOptions): Promise<GcsStorageDriver> {
    const driver = new GcsStorageDriver(options)
    await driver.ensureInitialized()
    return driver
  }

  getBucket(): string {
    return this.bucket
  }

  getProjectId(): string | undefined {
    return this.projectId
  }

  getEndpoint(): string | undefined {
    return this.endpoint
  }

  getAuthMode(): GcsAuthMode {
    return this.resolvedAuthMode
  }

  getKeyFilename(): string | undefined {
    return this.resolvedKeyFilename
  }

  private async verifyEndpointSafe(): Promise<void> {
    if (!this.endpoint) return
    assertStaticallySafeGcsEndpoint(this.endpoint, {
      allowInternal: this.allowInternalEndpoints,
      env: this.env,
    })
    await assertSafeStorageEndpoint(this.endpoint, {
      allowInternal: this.allowInternalEndpoints,
      env: this.env,
      lookupHost: this.lookupHost,
    })
  }

  private async ensureInitialized(): Promise<GcsBucketLike> {
    if (this.bucketHandle) return this.bucketHandle
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.verifyEndpointSafe()
        const auth = await resolveGcsAuth({
          settings: this.settings,
          credentialsEnvPrefix: this.parsedConfig.credentialsEnvPrefix,
          env: this.env,
          isSuperAdmin: this.isSuperAdmin,
        })
        this.resolvedAuthMode = auth.authMode
        this.resolvedKeyFilename = auth.keyFilename

        const clientConfig: GcsStorageClientConfig = {
          timeout: this.timeoutMs,
          retryOptions: { totalTimeout: Math.max(1, Math.ceil(this.timeoutMs / 1000)) },
          ...(this.projectId ? { projectId: this.projectId } : {}),
          ...(auth.keyFilename ? { keyFilename: auth.keyFilename } : {}),
          ...(this.endpoint ? { apiEndpoint: this.endpoint } : {}),
        }
        const storage = await this.storageFactory(clientConfig)
        this.client = storage
        this.bucketHandle = storage.bucket(this.bucket)
        return this.bucketHandle
      })().catch((err) => {
        this.initPromise = null
        throw err
      })
    }
    return this.initPromise
  }

  private async getBucketHandle(): Promise<GcsBucketLike> {
    const handle = await this.ensureInitialized()
    await this.verifyEndpointSafe()
    return handle
  }

  private async withDeadline<Result>(
    signal: AbortSignal | undefined,
    operation: (operationSignal: AbortSignal) => Promise<Result>,
  ): Promise<Result> {
    if (signal?.aborted) {
      if (isStorageDriverError(signal.reason)) throw signal.reason
      throw new StorageDriverError('timeout', 'GCS operation aborted or timed out.', {
        cause: signal.reason !== undefined ? createScrubbedCause(signal.reason) : undefined,
      })
    }
    const deadline = new AbortController()
    const operationSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
    const timer = setTimeout(() => {
      deadline.abort(new StorageDriverError('timeout', 'GCS operation timed out.'))
    }, this.timeoutMs)
    timer.unref()
    try {
      return await operation(operationSignal)
    } catch (error) {
      if (operationSignal.aborted) {
        if (isStorageDriverError(operationSignal.reason)) {
          throw operationSignal.reason
        }
        const rawCause = operationSignal.reason ?? error
        throw new StorageDriverError('timeout', 'GCS operation aborted or timed out.', {
          cause: rawCause !== undefined ? createScrubbedCause(rawCause) : undefined,
        })
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  private resolveEffectiveNamespace(partitionCode?: string): string | undefined {
    const requested = typeof partitionCode === 'string' ? partitionCode.trim() : ''
    if (this.defaultNamespace) {
      if (requested && requested !== this.defaultNamespace) {
        throw new StorageDriverError(
          'scope_violation',
          'Storage partition/namespace does not match active driver namespace.',
        )
      }
      return this.defaultNamespace
    }
    return requested || undefined
  }

  private resolveWriteScope(
    orgId: string | null | undefined,
    tenantId: string | null | undefined,
  ): {
    readonly effectiveScope: StorageObjectScope | null
    readonly effectiveOrgId: string | null | undefined
    readonly effectiveTenantId: string | null | undefined
  } {
    const cleanOrg = typeof orgId === 'string' && orgId.trim() ? orgId.trim() : null
    const cleanTenant = typeof tenantId === 'string' && tenantId.trim() ? tenantId.trim() : null

    if (this.scope) {
      if (cleanOrg && cleanOrg !== this.scope.organizationId) {
        throw new StorageDriverError(
          'scope_violation',
          'Storage write organizationId does not match active driver scope.',
        )
      }
      if (cleanTenant && cleanTenant !== this.scope.tenantId) {
        throw new StorageDriverError(
          'scope_violation',
          'Storage write tenantId does not match active driver scope.',
        )
      }
      return {
        effectiveScope: this.scope,
        effectiveOrgId: this.scope.organizationId,
        effectiveTenantId: this.scope.tenantId,
      }
    }

    if (cleanOrg || cleanTenant) {
      return {
        effectiveScope: { organizationId: cleanOrg, tenantId: cleanTenant },
        effectiveOrgId: cleanOrg,
        effectiveTenantId: cleanTenant,
      }
    }

    return {
      effectiveScope: null,
      effectiveOrgId: null,
      effectiveTenantId: null,
    }
  }

  prepareStoragePath(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
  }): string {
    const effectiveNamespace = this.resolveEffectiveNamespace(payload.partitionCode)
    const { effectiveOrgId, effectiveTenantId } = this.resolveWriteScope(
      payload.orgId,
      payload.tenantId,
    )
    return buildStorageObjectKey({
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
      orgId: effectiveOrgId,
      tenantId: effectiveTenantId,
      fileName: payload.fileName,
    })
  }

  async store(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
    buffer: Buffer
    storagePath?: string
    contentType?: string
  }): Promise<{ storagePath: string; driverMeta?: Record<string, unknown> | null }> {
    const effectiveNamespace = this.resolveEffectiveNamespace(payload.partitionCode)
    const { effectiveScope } = this.resolveWriteScope(payload.orgId, payload.tenantId)
    const key = payload.storagePath
      ? assertStorageKeyScoped(payload.storagePath, effectiveScope, {
          pathPrefix: this.pathPrefix,
          partitionCode: effectiveNamespace,
        })
      : this.prepareStoragePath({
          ...payload,
          partitionCode: effectiveNamespace ?? payload.partitionCode,
        })

    const bucket = await this.getBucketHandle()
    const file = bucket.file(key)
    try {
      await this.withDeadline(undefined, (operationSignal) =>
        waitWithSignal(
          () =>
            file.save(payload.buffer, {
              preconditionOpts: { ifGenerationMatch: 0 },
              resumable: false,
              ...(payload.contentType ? { contentType: payload.contentType } : {}),
            }),
          operationSignal,
        ),
      )
    } catch (error) {
      throw classifyGcsError(error, 'upload_failed', { treat404AsNotFound: false })
    }

    return {
      storagePath: key,
      driverMeta: {
        bucket: this.bucket,
        authMode: this.resolvedAuthMode,
        ...(this.projectId ? { projectId: this.projectId } : {}),
        bytes: payload.buffer.byteLength,
      },
    }
  }

  async storeStream(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
    stream: Readable
    storagePath?: string
    contentType?: string
  }): Promise<{ storagePath: string; driverMeta?: Record<string, unknown> | null }> {
    const effectiveNamespace = this.resolveEffectiveNamespace(payload.partitionCode)
    const { effectiveScope } = this.resolveWriteScope(payload.orgId, payload.tenantId)
    const key = payload.storagePath
      ? assertStorageKeyScoped(payload.storagePath, effectiveScope, {
          pathPrefix: this.pathPrefix,
          partitionCode: effectiveNamespace,
        })
      : this.prepareStoragePath({
          ...payload,
          partitionCode: effectiveNamespace ?? payload.partitionCode,
        })

    const bucket = await this.getBucketHandle()
    const file = bucket.file(key)

    let bytes = 0
    const byteCounter = new Transform({
      transform(chunk, _encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buf.byteLength
        callback(null, buf)
      },
    })

    const writeStream = file.createWriteStream({
      resumable: true,
      preconditionOpts: { ifGenerationMatch: 0 },
      ...(payload.contentType ? { contentType: payload.contentType } : {}),
    })

    let keyUploads = this.activeUploads.get(key)
    if (!keyUploads) {
      keyUploads = new Set()
      this.activeUploads.set(key, keyUploads)
    }
    keyUploads.add(writeStream)

    try {
      await this.withDeadline(undefined, async (operationSignal) => {
        await pipeline(payload.stream, byteCounter, writeStream, { signal: operationSignal })
      })
    } catch (error) {
      // Abort/destroy the resumable upload stream so partial bytes are never finalized
      if (!writeStream.destroyed) {
        writeStream.destroy()
      }
      throw classifyGcsError(error, 'upload_failed', { treat404AsNotFound: false })
    } finally {
      keyUploads.delete(writeStream)
      if (keyUploads.size === 0) {
        this.activeUploads.delete(key)
      }
    }

    return {
      storagePath: key,
      driverMeta: {
        bucket: this.bucket,
        authMode: this.resolvedAuthMode,
        resumable: true,
        bytes,
        ...(this.projectId ? { projectId: this.projectId } : {}),
      },
    }
  }

  async read(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ buffer: Buffer; contentType?: string }> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })

    const bucket = await this.getBucketHandle()
    const file = bucket.file(key)
    try {
      const [rawBuffer] = await this.withDeadline(undefined, (operationSignal) =>
        waitWithSignal(() => file.download(), operationSignal),
      )
      const buffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer)
      const contentType =
        typeof file.metadata?.contentType === 'string' && file.metadata.contentType.length > 0
          ? file.metadata.contentType
          : undefined
      return {
        buffer,
        ...(contentType ? { contentType } : {}),
      }
    } catch (error) {
      throw classifyGcsError(error, 'download_failed', { treat404AsNotFound: true })
    }
  }

  async readStream(partitionCode: string, storagePath: string): Promise<Readable> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })

    const bucket = await this.getBucketHandle()
    const file = bucket.file(key)

    if (typeof file.exists === 'function') {
      let exists: boolean
      try {
        ;[exists] = await this.withDeadline(undefined, (operationSignal) =>
          waitWithSignal(() => file.exists!(), operationSignal),
        )
      } catch (error) {
        throw classifyGcsError(error, 'download_failed', { treat404AsNotFound: true })
      }
      if (!exists) {
        throw new StorageDriverError(
          'object_not_found',
          `GCS object "${key}" does not exist in bucket "${this.bucket}".`,
        )
      }
    }

    let rawStream: Readable
    try {
      rawStream = file.createReadStream()
    } catch (error) {
      throw classifyGcsError(error, 'download_failed', { treat404AsNotFound: true })
    }

    const output = new PassThrough()
    rawStream.on('error', (err) => {
      output.destroy(classifyGcsError(err, 'download_failed', { treat404AsNotFound: true }))
    })
    output.on('close', () => {
      if (!rawStream.destroyed) {
        rawStream.destroy()
      }
    })
    rawStream.pipe(output)
    return output
  }

  async toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    return this.withDeadline(undefined, async (operationSignal) => {
      const stream = await this.readStream(effectiveNamespace ?? '', storagePath)
      const onAbort = () => {
        if (!stream.destroyed) {
          stream.destroy(
            operationSignal.reason instanceof Error
              ? operationSignal.reason
              : new StorageDriverError('timeout', 'GCS operation timed out.'),
          )
        }
      }
      if (operationSignal.aborted) {
        onAbort()
      } else {
        operationSignal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        return await toLocalPathFromStream(stream, storagePath, {
          prefix: 'om-gcs-',
          signal: operationSignal,
        })
      } finally {
        operationSignal.removeEventListener('abort', onAbort)
      }
    })
  }

  async delete(partitionCode: string, storagePath: string): Promise<void> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })
    try {
      await this.deleteStrict(effectiveNamespace ?? '', key)
    } catch (error) {
      if (
        isStorageDriverError(error) &&
        (error.code === 'scope_violation' ||
          error.code === 'path_traversal' ||
          error.code === 'unsafe_endpoint' ||
          error.code === 'edition_unavailable' ||
          error.code === 'custody_permissions_unsafe')
      ) {
        throw error
      }
      this.logger?.warn('Best-effort GCS object delete failed', {
        bucket: this.bucket,
        code: isStorageDriverError(error) ? error.code : 'delete_failed',
      })
    }
  }

  async deleteStrict(partitionCode: string, storagePath: string): Promise<void> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })
    const bucket = await this.getBucketHandle()
    const file = bucket.file(key)
    try {
      await this.withDeadline(undefined, (operationSignal) =>
        waitWithSignal(() => file.delete({ ignoreNotFound: true }), operationSignal),
      )
    } catch (error) {
      if (extractGcsStatusCode(error) === 404 || extractGcsReason(error).toLowerCase() === 'notfound') {
        return
      }
      throw classifyGcsError(error, 'delete_failed', { treat404AsNotFound: false })
    }
  }

  async deletePendingUpload(partitionCode: string, storagePath: string): Promise<void> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })
    const active = this.activeUploads.get(key)
    if (active) {
      for (const stream of active) {
        if (!stream.destroyed) {
          stream.destroy(new StorageDriverError('upload_failed', 'GCS pending upload aborted.'))
        }
      }
      this.activeUploads.delete(key)
    }
    await this.deleteStrict(effectiveNamespace ?? '', key)
  }

  async listObjects(input: {
    prefix: string
    maxKeys?: number
    continuationToken?: string
  }): Promise<{
    files: Array<{ key: string; size: number; lastModified: Date }>
    truncated: boolean
    nextContinuationToken?: string
  }> {
    const effectiveNamespace = this.resolveEffectiveNamespace()
    const scopedPrefix = assertStorageListPrefixScoped(input.prefix, this.scope, {
      pathPrefix: this.pathPrefix,
      namespace: effectiveNamespace,
    })

    const bucket = await this.getBucketHandle()
    try {
      const [rawFiles, nextQuery] = await this.withDeadline(undefined, (operationSignal) =>
        waitWithSignal(
          () =>
            bucket.getFiles({
              ...(scopedPrefix ? { prefix: scopedPrefix } : {}),
              autoPaginate: false,
              ...(input.maxKeys !== undefined ? { maxResults: input.maxKeys } : {}),
              ...(input.continuationToken ? { pageToken: input.continuationToken } : {}),
            }),
          operationSignal,
        ),
      )

      const mapped = rawFiles.map((file) => ({
        key: file.name,
        size: parseGcsSize(file.metadata?.size),
        lastModified: parseGcsDate(file.metadata?.updated ?? file.metadata?.timeCreated),
      }))

      const files = filterScopedObjects(mapped, this.scope, {
        pathPrefix: this.pathPrefix,
        namespace: effectiveNamespace,
      })

      const nextToken =
        nextQuery && typeof nextQuery.pageToken === 'string' && nextQuery.pageToken.length > 0
          ? nextQuery.pageToken
          : undefined

      return {
        files,
        truncated: Boolean(nextToken),
        ...(nextToken ? { nextContinuationToken: nextToken } : {}),
      }
    } catch (error) {
      throw classifyGcsError(error, 'download_failed', { treat404AsNotFound: false })
    }
  }

  async getSignedUrl(input: {
    storagePath: string
    operation: 'upload' | 'download'
    expiresInSeconds?: number
    contentType?: string
    contentLength?: number
    createOnly?: boolean
  }): Promise<string> {
    const effectiveNamespace = this.resolveEffectiveNamespace()
    const key = assertStorageKeyScoped(input.storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      namespace: effectiveNamespace,
    })

    const expiresInSeconds =
      input.expiresInSeconds ?? DEFAULT_GCS_SIGNED_URL_EXPIRES_SECONDS
    if (
      !Number.isFinite(expiresInSeconds) ||
      expiresInSeconds < 1 ||
      expiresInSeconds > MAX_GCS_SIGNED_URL_EXPIRES_SECONDS
    ) {
      throw new StorageDriverError(
        'invalid_config',
        `GCS V4 signed URL expiresInSeconds must be between 1 and ${MAX_GCS_SIGNED_URL_EXPIRES_SECONDS} seconds.`,
      )
    }

    const bucket = await this.getBucketHandle()
    const file = bucket.file(key)
    const action = input.operation === 'upload' ? 'write' : 'read'
    const expires = Date.now() + Math.floor(expiresInSeconds) * 1000
    const extensionHeaders: Record<string, string> | undefined =
      input.operation === 'upload' && input.createOnly === true
        ? { 'x-goog-if-generation-match': '0' }
        : undefined

    try {
      const [signedUrl] = await this.withDeadline(undefined, (operationSignal) =>
        waitWithSignal(
          () =>
            file.getSignedUrl({
              version: 'v4',
              action,
              expires,
              ...(input.operation === 'upload' && input.contentType
                ? { contentType: input.contentType }
                : {}),
              ...(extensionHeaders ? { extensionHeaders } : {}),
            }),
          operationSignal,
        ),
      )
      return signedUrl
    } catch (error) {
      throw classifyGcsError(error, 'auth_failed', {
        treat404AsNotFound: false,
        forSigning: true,
      })
    }
  }

  async probe(
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; code?: StorageDriverErrorCode; detail?: string }> {
    try {
      if (signal?.aborted) {
        if (isStorageDriverError(signal.reason)) throw signal.reason
        throw new StorageDriverError('timeout', 'GCS probe aborted or timed out.', {
          cause: signal.reason !== undefined ? createScrubbedCause(signal.reason) : undefined,
        })
      }
      const bucket = await this.getBucketHandle()
      return await this.withDeadline(signal, async (operationSignal) => {
        const [exists] = await waitWithSignal(() => bucket.exists(), operationSignal)
        if (!exists) {
          return {
            ok: false,
            code: 'probe_failed' as const,
            detail: `GCS bucket "${this.bucket}" does not exist.`,
          }
        }
        await waitWithSignal(
          () =>
            bucket.getFiles({
              ...(this.pathPrefix ? { prefix: this.pathPrefix } : {}),
              maxResults: 1,
              autoPaginate: false,
            }),
          operationSignal,
        )
        return {
          ok: true,
          detail: `GCS bucket "${this.bucket}" is reachable.`,
        }
      })
    } catch (error) {
      const mapped = classifyGcsError(error, 'probe_failed', { treat404AsNotFound: false })
      return {
        ok: false,
        code: mapped.code,
        detail: scrubGcsSecrets(mapped.message),
      }
    }
  }
}

export interface CreateGcsStorageDriverDefinitionOptions {
  readonly storageFactory?: GcsStorageFactory
  readonly lookupHost?: HostLookup
}

export function createGcsStorageDriverDefinition(
  overrides: CreateGcsStorageDriverDefinitionOptions = {},
): StorageDriverDefinition<GcsSettings, GcsConfig> {
  return defineStorageDriver<GcsSettings, GcsConfig>({
    contractVersion: STORAGE_DRIVER_CONTRACT_VERSION,
    id: GCS_PROVIDER_ID,
    driverKey: GCS_DRIVER_KEY,
    mode: 'remote',
    edition: 'enterprise',
    capabilities: GCS_CAPABILITIES,
    configFields: GCS_CONFIG_FIELDS,
    settingsSchema: gcsSettingsSchema,
    configSchema: gcsConfigSchema,
    validateConfig(context) {
      if (findForbiddenStorageConfigSecretKeys(context.config).length > 0) return false
      if (findDisallowedConfigKeys(context.config).length > 0) return false

      const parsedConfig = gcsConfigSchema.safeParse(context.config)
      if (!parsedConfig.success) return false

      const config = parsedConfig.data

      if (context.settings.endpoint) {
        // Propagate StorageDriverError('unsafe_endpoint') directly so resolveStorageProvider
        // surfaces `unsafe_endpoint` while sync validator bridges catch it as `false`.
        assertStaticallySafeGcsEndpoint(context.settings.endpoint, {
          allowInternal: context.settings.allowInternalEndpoints === true,
        })
      }

      if (context.stage === 'resolved') {
        const effectiveBucket = config.bucket ?? context.settings.bucket
        if (!effectiveBucket) return false
      }

      return true
    },
    normalizeBinding(input) {
      return normalizeGcsBinding(input)
    },
    async create({ settings, rawConfig }, host: StorageDriverHost): Promise<StorageDriverInstance> {
      assertEnterpriseStorageEnabled(host.env, GCS_PACKAGE_NAME)
      return GcsStorageDriver.create({
        settings,
        config: rawConfig,
        env: host.env,
        scope: host.scope ?? null,
        namespace: host.namespace ?? host.partitionCode,
        logger: host.logger,
        isSuperAdmin: host.isSuperAdmin === true,
        storageFactory: overrides.storageFactory,
        lookupHost: overrides.lookupHost,
      })
    },
  })
}

export const gcsStorageDriver: StorageDriverDefinition<GcsSettings, GcsConfig> =
  createGcsStorageDriverDefinition()

export default gcsStorageDriver
