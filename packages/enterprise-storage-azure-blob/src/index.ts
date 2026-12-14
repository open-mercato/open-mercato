import { Readable } from 'node:stream'
import { z } from 'zod'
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
  type HostLookup,
  type StorageObjectScope,
} from '@open-mercato/enterprise-storage-kit'

export const AZURE_BLOB_PACKAGE_NAME = '@open-mercato/enterprise-storage-azure-blob' as const
export const AZURE_BLOB_PROVIDER_ID = 'open-mercato/azure-blob' as const
export const AZURE_BLOB_DRIVER_KEY = 'azure-blob' as const
export const AZURE_BLOB_AUTH_MODES = [
  'managed_identity',
  'connection_string',
  'sas',
  'account_key',
] as const
export const AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV =
  'OM_STORAGE_AZURE_ALLOWED_CREDENTIAL_PREFIXES' as const

export const DEFAULT_AZURE_UPLOAD_BUFFER_SIZE_BYTES = 8 * 1024 * 1024 // 8 MiB
export const DEFAULT_AZURE_UPLOAD_MAX_CONCURRENCY = 4
export const DEFAULT_AZURE_TIMEOUT_MS = 30_000
export const DEFAULT_AZURE_SIGNED_URL_EXPIRES_SECONDS = 900
export const MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS = 7 * 24 * 60 * 60 // 7 days (Azure User Delegation SAS limit)

export type AzureBlobAuthMode = (typeof AZURE_BLOB_AUTH_MODES)[number]

const CONTAINER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/
const ACCOUNT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]{1,62}$/
const ENV_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/
const DISALLOWED_CONFIG_ENDPOINT_KEYS = new Set(['endpoint', 'publicbaseurl'])
const DEFAULT_AZURE_BLOB_HOST_SUFFIX = '.blob.core.windows.net'

export const AZURE_BLOB_CAPABILITIES: StorageCapabilities = Object.freeze({
  streamingUpload: true,
  streamingDownload: true,
  conditionalCreateOnly: true,
  signedUrls: true,
  listObjects: true,
  pendingUploadCleanup: true,
})

export const AZURE_BLOB_CONFIG_FIELDS: readonly StorageConfigFieldDescriptor[] = Object.freeze([
  Object.freeze({
    key: 'container',
    type: 'text',
    labelKey: 'attachments.partitions.form.containerLabel',
    defaultLabel: 'Container',
    placeholderKey: 'attachments.partitions.form.containerPlaceholder',
    defaultPlaceholder: 'Leave empty to use OM_STORAGE_AZURE_CONTAINER',
  }),
  Object.freeze({
    key: 'pathPrefix',
    type: 'text',
    labelKey: 'attachments.partitions.form.pathPrefixLabel',
    defaultLabel: 'Path prefix',
    placeholderKey: 'attachments.partitions.form.pathPrefixPlaceholder',
    defaultPlaceholder: 'Optional key prefix inside container',
  }),
  Object.freeze({
    key: 'credentialsEnvPrefix',
    type: 'text',
    superAdminOrAllowlistedOnly: true,
    labelKey: 'attachments.partitions.form.credentialsEnvPrefixLabel',
    defaultLabel: 'Credentials env prefix',
    helpKey: 'attachments.partitions.form.credentialsEnvPrefixHelp',
    defaultHelp:
      'Reads {PREFIX}_CONNECTION_STRING, {PREFIX}_ACCOUNT_NAME, {PREFIX}_ACCOUNT_KEY, or {PREFIX}_SAS_TOKEN from environment variables (superadmin or allowlisted prefixes only).',
    credentialModes: Object.freeze(['env'] as const),
  }),
])

export const AZURE_BLOB_REQUIRED_ENV: readonly StorageEnvHint[] = Object.freeze([
  Object.freeze({
    envVar: 'OM_STORAGE_AZURE_CONTAINER',
    hintKey: 'attachments.storageProviders.azureBlob.env.container',
    defaultHint: 'Default Azure Blob Storage container name',
  }),
])

function optionalTrimmedString(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function optionalLowercaseString(value: unknown): unknown {
  const normalized = optionalTrimmedString(value)
  return typeof normalized === 'string' ? normalized.toLowerCase() : normalized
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
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function normalizeEndpointUrl(endpoint: string): string {
  const trimmed = endpoint.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const normalizedPath = trimTrailingSlashes(parsed.pathname)
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normalizedPath}`
  } catch {
    return trimTrailingSlashes(trimmed)
  }
}

function encodeBlobPath(blobName: string): string {
  return blobName
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function stripUrlQueryAndHash(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString()
  } catch {
    const qIdx = rawUrl.indexOf('?')
    return qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
  }
}

function extractAccountNameFromEndpoint(endpoint: string): string | undefined {
  try {
    const parsed = new URL(endpoint)
    const host = parsed.hostname.toLowerCase()
    const blobMarker = '.blob.'
    const idx = host.indexOf(blobMarker)
    if (idx > 0) {
      return host.slice(0, idx)
    }
    const pathSegments = parsed.pathname.split('/').filter(Boolean)
    if (pathSegments.length > 0 && ACCOUNT_NAME_PATTERN.test(pathSegments[0])) {
      return pathSegments[0].toLowerCase()
    }
    return undefined
  } catch {
    return undefined
  }
}

function isStandardAzureBlobEndpoint(endpoint: string, accountName?: string): boolean {
  try {
    const parsed = new URL(endpoint)
    if (parsed.protocol !== 'https:') return false
    const cleanPath = trimTrailingSlashes(parsed.pathname)
    if (cleanPath.length > 0) return false
    const host = parsed.hostname.toLowerCase()
    if (accountName) {
      return host === `${accountName.toLowerCase()}${DEFAULT_AZURE_BLOB_HOST_SUFFIX}`
    }
    return host.endsWith(DEFAULT_AZURE_BLOB_HOST_SUFFIX)
  } catch {
    return false
  }
}

export interface ParsedAzureConnectionStringIdentity {
  readonly accountName: string | null
  readonly blobEndpoint: string | null
}

interface ParsedAzureConnectionStringInternal extends ParsedAzureConnectionStringIdentity {
  readonly accountKey: string | null
  readonly sasToken: string | null
}

function parseAzureConnectionStringInternal(
  connectionString: string,
): ParsedAzureConnectionStringInternal {
  const trimmed = connectionString.trim()
  if (/^UseDevelopmentStorage=true(?:;|$)/i.test(trimmed)) {
    return {
      accountName: 'devstoreaccount1',
      blobEndpoint: 'http://127.0.0.1:10000/devstoreaccount1',
      accountKey: null,
      sasToken: null,
    }
  }

  const fields = new Map<string, string>()
  for (const segment of trimmed.split(';')) {
    const field = segment.trim()
    const separator = field.indexOf('=')
    if (separator <= 0) continue
    const name = field.slice(0, separator).trim()
    const lowerName = name.toLowerCase()
    if (!fields.has(lowerName)) {
      fields.set(lowerName, field.slice(separator + 1).trim())
    }
  }

  const accountName = fields.get('accountname') || null
  const accountKey = fields.get('accountkey') || null
  const sasToken = fields.get('sharedaccesssignature') || null
  const explicitEndpoint = fields.get('blobendpoint')
  if (explicitEndpoint) {
    const blobEndpoint = explicitEndpoint.endsWith('/')
      ? explicitEndpoint.slice(0, -1)
      : explicitEndpoint
    return { accountName, blobEndpoint, accountKey, sasToken }
  }

  const protocol = fields.get('defaultendpointsprotocol') || 'https'
  const suffix = fields.get('endpointsuffix') || 'core.windows.net'
  const blobEndpoint =
    accountName && protocol && suffix
      ? `${protocol}://${accountName.toLowerCase()}.blob.${suffix}`
      : null
  return { accountName, blobEndpoint, accountKey, sasToken }
}

/**
 * Extracts only non-secret identity fields (`accountName`, `blobEndpoint`) from
 * an Azure Storage connection string.
 */
export function parseAzureConnectionStringIdentity(
  connectionString: string,
): ParsedAzureConnectionStringIdentity {
  const parsed = parseAzureConnectionStringInternal(connectionString)
  return {
    accountName: parsed.accountName,
    blobEndpoint: parsed.blobEndpoint,
  }
}

const containerSchema = z
  .string()
  .trim()
  .min(3, 'Container name must be between 3 and 63 characters')
  .max(63, 'Container name must be between 3 and 63 characters')
  .regex(
    CONTAINER_PATTERN,
    'Container name must use lowercase letters, digits, or single hyphens',
  )
  .refine((val) => !val.includes('--'), 'Container name cannot contain consecutive hyphens')

const accountNameSchema = z
  .string()
  .trim()
  .regex(
    ACCOUNT_NAME_PATTERN,
    'OM_STORAGE_AZURE_ACCOUNT_NAME must contain only alphanumeric characters or hyphens',
  )

const authModeSchema = z.enum(AZURE_BLOB_AUTH_MODES)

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

interface AuthValidationInput {
  readonly authMode?: AzureBlobAuthMode
  readonly accountName?: string
  readonly accountKey?: string
  readonly sasToken?: string
  readonly connectionString?: string
  readonly endpoint?: string
}

interface AuthValidationIssue {
  readonly path: string
  readonly message: string
  readonly missing?: readonly string[]
}

function validateAuthCombination(
  input: AuthValidationInput,
  envVarPrefix: string,
  requireIdentity: boolean,
): AuthValidationIssue[] {
  const issues: AuthValidationIssue[] = []
  const hasConn = Boolean(input.connectionString)
  const hasSas = Boolean(input.sasToken)
  const hasKey = Boolean(input.accountKey)
  const hasAccountOrEndpoint = Boolean(input.accountName || input.endpoint)

  const envName = (suffix: string) => `${envVarPrefix}_${suffix}`

  if (input.authMode) {
    switch (input.authMode) {
      case 'connection_string': {
        if (hasSas || hasKey) {
          issues.push({
            path: 'authMode',
            message: `Conflicting credentials for authMode "connection_string": omit ${envName('SAS_TOKEN')} and ${envName('ACCOUNT_KEY')}.`,
          })
        }
        if (!hasConn) {
          issues.push({
            path: 'connectionString',
            message: `${envName('CONNECTION_STRING')} is required when authMode is "connection_string".`,
            missing: [envName('CONNECTION_STRING')],
          })
        } else {
          const parsed = parseAzureConnectionStringInternal(input.connectionString!)
          if (!parsed.blobEndpoint || !isValidHttpUrl(parsed.blobEndpoint)) {
            issues.push({
              path: 'connectionString',
              message: `${envName('CONNECTION_STRING')} must specify a valid Azure Blob endpoint.`,
            })
          }
        }
        break
      }
      case 'sas': {
        if (hasConn || hasKey) {
          issues.push({
            path: 'authMode',
            message: `Conflicting credentials for authMode "sas": omit ${envName('CONNECTION_STRING')} and ${envName('ACCOUNT_KEY')}.`,
          })
        }
        if (!hasSas) {
          issues.push({
            path: 'sasToken',
            message: `${envName('SAS_TOKEN')} is required when authMode is "sas".`,
            missing: [envName('SAS_TOKEN')],
          })
        }
        if (!hasAccountOrEndpoint) {
          issues.push({
            path: 'accountName',
            message: `${envName('ACCOUNT_NAME')} or OM_STORAGE_AZURE_ENDPOINT is required when authMode is "sas".`,
            missing: [envName('ACCOUNT_NAME')],
          })
        }
        break
      }
      case 'account_key': {
        if (hasConn || hasSas) {
          issues.push({
            path: 'authMode',
            message: `Conflicting credentials for authMode "account_key": omit ${envName('CONNECTION_STRING')} and ${envName('SAS_TOKEN')}.`,
          })
        }
        if (!hasKey) {
          issues.push({
            path: 'accountKey',
            message: `${envName('ACCOUNT_KEY')} is required when authMode is "account_key".`,
            missing: [envName('ACCOUNT_KEY')],
          })
        }
        if (!input.accountName) {
          issues.push({
            path: 'accountName',
            message: `${envName('ACCOUNT_NAME')} is required when authMode is "account_key".`,
            missing: [envName('ACCOUNT_NAME')],
          })
        }
        break
      }
      case 'managed_identity': {
        if (hasConn || hasSas || hasKey) {
          issues.push({
            path: 'authMode',
            message: `Conflicting credentials for authMode "managed_identity": omit ${envName('CONNECTION_STRING')}, ${envName('SAS_TOKEN')}, and ${envName('ACCOUNT_KEY')}.`,
          })
        }
        if (!hasAccountOrEndpoint) {
          issues.push({
            path: 'accountName',
            message: `${envName('ACCOUNT_NAME')} or OM_STORAGE_AZURE_ENDPOINT is required when authMode is "managed_identity".`,
            missing: [envName('ACCOUNT_NAME')],
          })
        }
        break
      }
    }
    return issues
  }

  // authMode omitted: enforce mutual exclusion among connectionString, sasToken, accountKey
  const configuredSecrets = [
    hasConn ? envName('CONNECTION_STRING') : null,
    hasSas ? envName('SAS_TOKEN') : null,
    hasKey ? envName('ACCOUNT_KEY') : null,
  ].filter((item): item is string => item !== null)

  if (configuredSecrets.length > 1) {
    issues.push({
      path: 'authMode',
      message: `Azure Blob credentials are mutually exclusive (${configuredSecrets.join(', ')}); provide only one credential type.`,
    })
    return issues
  }

  if (hasConn) {
    const parsed = parseAzureConnectionStringInternal(input.connectionString!)
    if (!parsed.blobEndpoint || !isValidHttpUrl(parsed.blobEndpoint)) {
      issues.push({
        path: 'connectionString',
        message: `${envName('CONNECTION_STRING')} must specify a valid Azure Blob endpoint.`,
      })
    }
    return issues
  }

  if (hasSas) {
    if (!hasAccountOrEndpoint) {
      issues.push({
        path: 'accountName',
        message: `${envName('ACCOUNT_NAME')} or OM_STORAGE_AZURE_ENDPOINT is required when ${envName('SAS_TOKEN')} is set.`,
        missing: [envName('ACCOUNT_NAME')],
      })
    }
    return issues
  }

  if (hasKey) {
    if (!input.accountName) {
      issues.push({
        path: 'accountName',
        message: `${envName('ACCOUNT_NAME')} is required when ${envName('ACCOUNT_KEY')} is set.`,
        missing: [envName('ACCOUNT_NAME')],
      })
    }
    return issues
  }

  if (requireIdentity && !hasAccountOrEndpoint) {
    issues.push({
      path: 'accountName',
      message: `Azure Blob requires ${envName('ACCOUNT_NAME')}, ${envName('CONNECTION_STRING')}, or OM_STORAGE_AZURE_ENDPOINT.`,
      missing: [envName('ACCOUNT_NAME')],
    })
  }

  return issues
}

export const azureBlobSettingsSchema = z
  .object({
    container: z.preprocess(optionalTrimmedString, containerSchema.optional()),
    authMode: z.preprocess(optionalLowercaseString, authModeSchema.optional()),
    accountName: z.preprocess(optionalTrimmedString, accountNameSchema.optional()),
    accountKey: z.preprocess(optionalTrimmedString, z.string().min(1).optional()),
    sasToken: z.preprocess(optionalTrimmedString, z.string().min(1).optional()),
    connectionString: z.preprocess(optionalTrimmedString, z.string().min(1).optional()),
    endpoint: z.preprocess(
      optionalTrimmedString,
      z
        .string()
        .refine(isValidHttpUrl, 'OM_STORAGE_AZURE_ENDPOINT must be a valid HTTP(S) URL')
        .optional(),
    ),
    pathPrefix: z.preprocess(optionalTrimmedString, pathPrefixSchema.optional()),
    allowedCredentialPrefixes: z
      .union([
        z.array(credentialsEnvPrefixSchema),
        z.string().transform((raw, ctx) => {
          try {
            return parseAllowedCredentialPrefixes(raw)
          } catch (error) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: error instanceof Error ? error.message : 'Invalid allowedCredentialPrefixes',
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
    uploadBufferSizeBytes: z.preprocess(
      optionalTrimmedString,
      z.coerce.number().int().positive().optional(),
    ),
    uploadMaxConcurrency: z.preprocess(
      optionalTrimmedString,
      z.coerce.number().int().positive().max(64).optional(),
    ),
    allowInternalEndpoints: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    const issues = validateAuthCombination(data, 'OM_STORAGE_AZURE', false)
    for (const issue of issues) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [issue.path],
        message: issue.message,
      })
    }
  })

export type AzureBlobSettings = z.infer<typeof azureBlobSettingsSchema>

function findDisallowedConfigEndpointKeys(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const hits: string[] = []
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined) continue
    const normalized = key.trim().toLowerCase().replace(/[_-]/g, '')
    if (DISALLOWED_CONFIG_ENDPOINT_KEYS.has(normalized)) {
      hits.push(key)
    }
  }
  return hits
}

const azureBlobConfigObjectSchema = z
  .object({
    container: z.preprocess(optionalTrimmedString, containerSchema.optional()),
    pathPrefix: z.preprocess(optionalTrimmedString, pathPrefixSchema.optional()),
    credentialsEnvPrefix: z.preprocess(optionalTrimmedString, credentialsEnvPrefixSchema.optional()),
  })
  .strict()

export const azureBlobConfigSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (raw === undefined || raw === null) return
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Azure Blob configuration must be an object.',
      })
      return
    }
    const secretKeys = findForbiddenStorageConfigSecretKeys(raw)
    if (secretKeys.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Secret keys are not allowed in Azure Blob configuration: ${secretKeys.join(', ')}.`,
      })
    }
    const disallowedEndpointKeys = findDisallowedConfigEndpointKeys(raw)
    for (const key of disallowedEndpointKeys) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `Field "${key}" cannot be configured per partition or caller; configure deployment environment variables instead.`,
      })
    }
  })
  .transform((raw) => (raw === undefined || raw === null ? {} : raw))
  .pipe(azureBlobConfigObjectSchema)

export type AzureBlobConfig = z.infer<typeof azureBlobConfigSchema>

export function readAzureBlobSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const allowInternal = isAllowInternalStorageEndpointsEnabled(env)
  const rawAllowedPrefixes = env[AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV]?.trim()
  return {
    container: env.OM_STORAGE_AZURE_CONTAINER?.trim() || undefined,
    authMode: env.OM_STORAGE_AZURE_AUTH_MODE?.trim().toLowerCase() || undefined,
    accountName: env.OM_STORAGE_AZURE_ACCOUNT_NAME?.trim() || undefined,
    accountKey: env.OM_STORAGE_AZURE_ACCOUNT_KEY?.trim() || undefined,
    sasToken: env.OM_STORAGE_AZURE_SAS_TOKEN?.trim() || undefined,
    connectionString: env.OM_STORAGE_AZURE_CONNECTION_STRING?.trim() || undefined,
    endpoint: env.OM_STORAGE_AZURE_ENDPOINT?.trim() || undefined,
    pathPrefix: env.OM_STORAGE_AZURE_PATH_PREFIX?.trim() || undefined,
    allowedCredentialPrefixes: rawAllowedPrefixes || undefined,
    timeoutMs: env.OM_STORAGE_AZURE_TIMEOUT_MS?.trim() || undefined,
    allowInternalEndpoints: allowInternal,
  }
}

export interface ResolvedAzureBlobAuth {
  readonly mode: AzureBlobAuthMode
  readonly endpoint: string
  readonly accountName?: string
  readonly connectionString?: string
  readonly accountKey?: string
  readonly sasToken?: string
}

export interface ResolveAzureBlobAuthOptions {
  readonly settings: AzureBlobSettings
  readonly credentialsEnvPrefix?: string
  readonly env?: Record<string, string | undefined>
  readonly isSuperAdmin?: boolean
  readonly allowedCredentialPrefixes?: readonly string[]
}

function resolveAuthFromInput(
  input: AuthValidationInput,
  envVarPrefix: string,
  errorCode: 'invalid_settings' | 'invalid_config',
): ResolvedAzureBlobAuth {
  const issues = validateAuthCombination(input, envVarPrefix, true)
  if (issues.length > 0) {
    const missing = issues.flatMap((i) => i.missing ?? [])
    throw new StorageDriverError(
      errorCode,
      `Invalid Azure Blob authentication configuration: ${issues.map((i) => i.message).join('; ')}`,
      missing.length > 0 ? { missing } : {},
    )
  }

  let mode: AzureBlobAuthMode
  if (input.authMode) {
    mode = input.authMode
  } else if (input.connectionString) {
    mode = 'connection_string'
  } else if (input.sasToken) {
    mode = 'sas'
  } else if (input.accountKey) {
    mode = 'account_key'
  } else {
    mode = 'managed_identity'
  }

  if (mode === 'connection_string') {
    const parsed = parseAzureConnectionStringInternal(input.connectionString!)
    const endpoint = parsed.blobEndpoint
    if (!endpoint || !isValidHttpUrl(endpoint)) {
      throw new StorageDriverError(
        errorCode,
        'Azure Blob connection string must specify a valid BlobEndpoint or AccountName.',
      )
    }
    return {
      mode,
      endpoint: trimTrailingSlashes(endpoint),
      accountName: parsed.accountName?.toLowerCase() || extractAccountNameFromEndpoint(endpoint),
      connectionString: input.connectionString!,
      ...(parsed.accountKey ? { accountKey: parsed.accountKey } : {}),
      ...(parsed.sasToken ? { sasToken: parsed.sasToken } : {}),
    }
  }

  const normalizedAccountName = input.accountName?.trim().toLowerCase() || undefined
  const endpoint = input.endpoint?.trim()
    ? trimTrailingSlashes(input.endpoint.trim())
    : `https://${normalizedAccountName!}${DEFAULT_AZURE_BLOB_HOST_SUFFIX}`

  return {
    mode,
    endpoint,
    accountName: normalizedAccountName ?? extractAccountNameFromEndpoint(endpoint),
    ...(mode === 'account_key' ? { accountKey: input.accountKey! } : {}),
    ...(mode === 'sas' ? { sasToken: input.sasToken! } : {}),
  }
}

export function resolveAzureBlobAuth(
  options: ResolveAzureBlobAuthOptions,
): ResolvedAzureBlobAuth {
  const env = options.env ?? process.env
  const prefix = options.credentialsEnvPrefix?.trim()

  if (prefix) {
    if (!ENV_PREFIX_PATTERN.test(prefix)) {
      throw new StorageDriverError(
        'invalid_config',
        'Invalid credentialsEnvPrefix format. Expected uppercase letters, digits, and underscores.',
      )
    }

    if (options.isSuperAdmin === false) {
      const mergedAllowlist = [
        ...(options.allowedCredentialPrefixes ?? []),
        ...(options.settings.allowedCredentialPrefixes ?? []),
        ...parseAllowedCredentialPrefixes(env[AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV]),
      ]
      assertCredentialsEnvPrefixAllowed(prefix, {
        allowedPrefixes: mergedAllowlist,
        isSuperAdmin: false,
        providerName: AZURE_BLOB_DRIVER_KEY,
      })
    }

    const rawAuthMode = env[`${prefix}_AUTH_MODE`]?.trim().toLowerCase() || undefined
    let parsedAuthMode: AzureBlobAuthMode | undefined
    if (rawAuthMode) {
      const checked = authModeSchema.safeParse(rawAuthMode)
      if (!checked.success) {
        throw new StorageDriverError(
          'invalid_config',
          `Invalid ${prefix}_AUTH_MODE "${rawAuthMode}". Expected one of: ${AZURE_BLOB_AUTH_MODES.join(', ')}.`,
        )
      }
      parsedAuthMode = checked.data
    }

    const prefixedConnectionString = env[`${prefix}_CONNECTION_STRING`]?.trim() || undefined
    const prefixedAccountName = env[`${prefix}_ACCOUNT_NAME`]?.trim() || undefined
    const prefixedAccountKey = env[`${prefix}_ACCOUNT_KEY`]?.trim() || undefined
    const prefixedSasToken = env[`${prefix}_SAS_TOKEN`]?.trim() || undefined

    const hasAnyPrefixedValue = Boolean(
      parsedAuthMode ||
        prefixedConnectionString ||
        prefixedAccountName ||
        prefixedAccountKey ||
        prefixedSasToken,
    )
    if (!hasAnyPrefixedValue) {
      throw new StorageDriverError(
        'invalid_config',
        `Azure Blob credentialsEnvPrefix "${prefix}" is missing required environment variables (${prefix}_CONNECTION_STRING or ${prefix}_ACCOUNT_NAME).`,
        { missing: [`${prefix}_CONNECTION_STRING`, `${prefix}_ACCOUNT_NAME`] },
      )
    }

    if (prefixedAccountName && !ACCOUNT_NAME_PATTERN.test(prefixedAccountName)) {
      throw new StorageDriverError(
        'invalid_config',
        `Invalid ${prefix}_ACCOUNT_NAME format.`,
      )
    }

    return resolveAuthFromInput(
      {
        authMode: parsedAuthMode,
        accountName: prefixedAccountName,
        accountKey: prefixedAccountKey,
        sasToken: prefixedSasToken,
        connectionString: prefixedConnectionString,
        endpoint: options.settings.endpoint,
      },
      prefix,
      'invalid_config',
    )
  }

  return resolveAuthFromInput(
    {
      authMode: options.settings.authMode,
      accountName: options.settings.accountName,
      accountKey: options.settings.accountKey,
      sasToken: options.settings.sasToken,
      connectionString: options.settings.connectionString,
      endpoint: options.settings.endpoint,
    },
    'OM_STORAGE_AZURE',
    'invalid_settings',
  )
}

export function normalizeAzureBlobBinding(input: {
  readonly settings: AzureBlobSettings
  readonly config: Readonly<Record<string, unknown>>
}): Record<string, unknown> {
  const container =
    typeof input.config.container === 'string' && input.config.container.trim()
      ? input.config.container.trim()
      : (input.settings.container?.trim() ?? '')

  const rawPathPrefix =
    typeof input.config.pathPrefix === 'string' && input.config.pathPrefix.trim()
      ? input.config.pathPrefix
      : (input.settings.pathPrefix ?? '')
  let normalizedPrefix = ''
  try {
    normalizedPrefix = normalizeObjectPathPrefix(rawPathPrefix).replace(/\/+$/, '')
  } catch {
    normalizedPrefix = rawPathPrefix.trim().replace(/^\/+|\/+$/g, '')
  }

  const credentialsEnvPrefix =
    typeof input.config.credentialsEnvPrefix === 'string'
      ? input.config.credentialsEnvPrefix.trim()
      : ''

  let accountName = ''
  let endpoint = ''
  if (input.settings.connectionString) {
    const parsed = parseAzureConnectionStringIdentity(input.settings.connectionString)
    accountName = (parsed.accountName ?? '').trim().toLowerCase()
    if (parsed.blobEndpoint) {
      endpoint = normalizeEndpointUrl(parsed.blobEndpoint)
    }
  } else {
    accountName = (input.settings.accountName ?? '').trim().toLowerCase()
    if (input.settings.endpoint) {
      endpoint = normalizeEndpointUrl(input.settings.endpoint)
    } else if (accountName) {
      endpoint = normalizeEndpointUrl(`https://${accountName}${DEFAULT_AZURE_BLOB_HOST_SUFFIX}`)
    }
  }

  return {
    accountName,
    container,
    endpoint,
    pathPrefix: normalizedPrefix,
    credentialsEnvPrefix,
  }
}

export interface AzureUserDelegationKeyLike {
  readonly signedObjectId: string
  readonly signedTenantId: string
  readonly signedStartsOn: Date
  readonly signedExpiresOn: Date
  readonly signedService: string
  readonly signedVersion: string
  readonly value: string
}

export interface AzureBlockBlobClientLike {
  readonly url?: string
  uploadData(
    data: Buffer | Uint8Array | ArrayBuffer | ArrayBufferView,
    options?: {
      readonly conditions?: { readonly ifNoneMatch?: string }
      readonly blobHTTPHeaders?: { readonly blobContentType?: string }
      readonly abortSignal?: AbortSignal
    },
  ): Promise<{ readonly etag?: string } | void>
  uploadStream(
    stream: Readable,
    bufferSize?: number,
    maxConcurrency?: number,
    options?: {
      readonly conditions?: { readonly ifNoneMatch?: string }
      readonly blobHTTPHeaders?: { readonly blobContentType?: string }
      readonly abortSignal?: AbortSignal
    },
  ): Promise<{ readonly etag?: string } | void>
  download?(
    offset?: number,
    count?: number,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<{
    readonly readableStreamBody?: NodeJS.ReadableStream | AsyncIterable<Uint8Array> | null
    readonly contentType?: string
  }>
  downloadToBuffer?(
    offset?: number,
    count?: number,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<Buffer>
  deleteIfExists(options?: { readonly abortSignal?: AbortSignal }): Promise<{ readonly succeeded?: boolean } | unknown>
}

export interface AzureBlobListItemLike {
  readonly name: string
  readonly properties?: {
    readonly contentLength?: number
    readonly lastModified?: Date
  }
}

export interface AzureBlobListPageLike {
  readonly continuationToken?: string
  readonly segment?: {
    readonly blobItems?: readonly AzureBlobListItemLike[]
  }
}

export interface AzureBlobListIterableLike extends AsyncIterable<AzureBlobListItemLike> {
  byPage?(settings?: {
    readonly maxPageSize?: number
    readonly continuationToken?: string
  }): AsyncIterableIterator<AzureBlobListPageLike>
}

export interface AzureContainerClientLike {
  exists(options?: { readonly abortSignal?: AbortSignal }): Promise<boolean>
  getBlockBlobClient(blobName: string): AzureBlockBlobClientLike
  listBlobsFlat(options?: { readonly prefix?: string }): AzureBlobListIterableLike
}

export interface AzureBlobServiceClientLike {
  getContainerClient(containerName: string): AzureContainerClientLike
  getUserDelegationKey?(
    startsOn: Date,
    expiresOn: Date,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<AzureUserDelegationKeyLike>
}

export interface AzureBlobClientFactoryContext {
  readonly container: string
  readonly endpoint: string
  readonly accountName?: string
  readonly authMode: AzureBlobAuthMode
  readonly connectionString?: string
  readonly accountKey?: string
  readonly sasToken?: string
  readonly timeoutMs: number
}

export interface AzureBlobClientsBundle {
  readonly containerClient: AzureContainerClientLike
  readonly serviceClient?: AzureBlobServiceClientLike
}

export type AzureContainerClientFactory = (
  context: AzureBlobClientFactoryContext,
) =>
  | Promise<AzureBlobClientsBundle | AzureContainerClientLike>
  | AzureBlobClientsBundle
  | AzureContainerClientLike

export interface AzureBlobDriverOptions {
  readonly settings: AzureBlobSettings
  readonly config?: Readonly<Record<string, unknown>>
  readonly env?: Record<string, string | undefined>
  readonly scope?: StorageDriverScope | null
  readonly namespace?: string
  readonly logger?: StorageDriverLogger
  readonly isSuperAdmin?: boolean
  readonly lookupHost?: HostLookup
  readonly containerClientFactory?: AzureContainerClientFactory
}

function isClientsBundle(
  value: AzureBlobClientsBundle | AzureContainerClientLike,
): value is AzureBlobClientsBundle {
  return typeof (value as AzureBlobClientsBundle).containerClient === 'object' &&
    (value as AzureBlobClientsBundle).containerClient !== null
}

function assertCleanRawConfig(rawConfig: Readonly<Record<string, unknown>> | undefined): void {
  if (!rawConfig) return
  const secretKeys = findForbiddenStorageConfigSecretKeys(rawConfig)
  if (secretKeys.length > 0) {
    throw new StorageDriverError(
      'invalid_config',
      `Secret keys are not allowed in Azure Blob configuration: ${secretKeys.join(', ')}.`,
    )
  }
  const disallowedEndpoints = findDisallowedConfigEndpointKeys(rawConfig)
  if (disallowedEndpoints.length > 0) {
    throw new StorageDriverError(
      'invalid_config',
      `Fields "${disallowedEndpoints.join(', ')}" cannot be configured per partition or caller.`,
    )
  }
}

function scrubAdditionalSecrets(message: string, secrets: readonly string[]): string {
  let result = scrubStorageSecrets(message)
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && result.includes(secret)) {
      result = result.split(secret).join('[redacted]')
    }
  }
  return result
}

function extractAzureErrorMeta(error: unknown): {
  readonly statusCode?: number
  readonly errorCode?: string
  readonly name?: string
  readonly rawMessage: string
} {
  if (!error || typeof error !== 'object') {
    return { rawMessage: String(error) }
  }
  const rec = error as {
    statusCode?: unknown
    status?: unknown
    code?: unknown
    name?: unknown
    message?: unknown
    details?: {
      errorCode?: unknown
      statusCode?: unknown
    }
  }
  const statusCode =
    typeof rec.statusCode === 'number'
      ? rec.statusCode
      : typeof rec.status === 'number'
        ? rec.status
        : typeof rec.details?.statusCode === 'number'
          ? rec.details.statusCode
          : undefined
  const errorCode =
    typeof rec.details?.errorCode === 'string'
      ? rec.details.errorCode
      : typeof rec.code === 'string'
        ? rec.code
        : undefined
  const name = typeof rec.name === 'string' ? rec.name : undefined
  const rawMessage = typeof rec.message === 'string' ? rec.message : String(error)
  return { statusCode, errorCode, name, rawMessage }
}

function classifyAzureError(
  error: unknown,
  fallback:
    | 'auth_failed'
    | 'permission_denied'
    | 'upload_failed'
    | 'download_failed'
    | 'delete_failed'
    | 'probe_failed',
  activeSecrets: readonly string[] = [],
): StorageDriverError {
  if (isStorageDriverError(error)) return error

  const { statusCode, errorCode, name, rawMessage } = extractAzureErrorMeta(error)
  const scrubbedMessage = scrubAdditionalSecrets(rawMessage, activeSecrets)
  const sanitizedCause = new Error(scrubbedMessage)
  sanitizedCause.name = name ?? 'Error'

  const lowerCode = (errorCode ?? '').toLowerCase()

  if (
    lowerCode === 'blobnotfound' ||
    (statusCode === 404 && lowerCode !== 'containernotfound' && fallback !== 'probe_failed')
  ) {
    return new StorageDriverError(
      'object_not_found',
      `Azure Blob object not found: ${scrubbedMessage}`,
      { cause: sanitizedCause },
    )
  }

  if (
    lowerCode === 'blobalreadyexists' ||
    lowerCode === 'conditionnotmet' ||
    statusCode === 412 ||
    (statusCode === 409 && /BlobAlreadyExists|ConditionNotMet/i.test(rawMessage))
  ) {
    return new StorageDriverError(
      'object_already_exists',
      `Azure Blob object already exists: ${scrubbedMessage}`,
      { cause: sanitizedCause },
    )
  }

  if (
    statusCode === 401 ||
    lowerCode === 'authenticationfailed' ||
    /AuthenticationFailed|CredentialUnavailable/i.test(rawMessage)
  ) {
    return new StorageDriverError(
      'auth_failed',
      `Azure Blob authentication failed: ${scrubbedMessage}`,
      { cause: sanitizedCause },
    )
  }

  if (
    statusCode === 403 ||
    lowerCode === 'authorizationpermissionmismatch' ||
    lowerCode === 'authorizationfailure' ||
    /AuthorizationPermissionMismatch|AuthorizationFailure/i.test(rawMessage)
  ) {
    return new StorageDriverError(
      'permission_denied',
      `Azure Blob permission denied: ${scrubbedMessage}`,
      { cause: sanitizedCause },
    )
  }

  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    lowerCode === 'abort_err' ||
    lowerCode === 'etimedout' ||
    statusCode === 408
  ) {
    return new StorageDriverError(
      'timeout',
      `Azure Blob operation timed out: ${scrubbedMessage}`,
      { cause: sanitizedCause },
    )
  }

  return new StorageDriverError(
    fallback,
    `Azure Blob operation failed: ${scrubbedMessage}`,
    { cause: sanitizedCause },
  )
}

async function withAbortTimeout<T>(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (externalSignal?.aborted) {
    throw externalSignal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
  }
  const controller = new AbortController()
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason)
  }
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer = setTimeout(() => {
    controller.abort(Object.assign(new Error(`Timed out after ${timeoutMs}ms`), { name: 'TimeoutError' }))
  }, timeoutMs)
  if (typeof timer.unref === 'function') {
    timer.unref()
  }
  try {
    return await fn(controller.signal)
  } finally {
    clearTimeout(timer)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
}

async function asyncIterableToBuffer(
  stream: NodeJS.ReadableStream | AsyncIterable<Uint8Array>,
): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
    if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk)
    } else if (typeof chunk === 'string') {
      chunks.push(Buffer.from(chunk))
    } else {
      chunks.push(Buffer.from(chunk))
    }
  }
  return Buffer.concat(chunks)
}

export class AzureBlobStorageDriver implements StorageDriverInstance {
  readonly key = AZURE_BLOB_DRIVER_KEY
  readonly providerId = AZURE_BLOB_PROVIDER_ID
  readonly capabilities: StorageCapabilities = AZURE_BLOB_CAPABILITIES

  private readonly container: string
  private readonly auth: ResolvedAzureBlobAuth
  private readonly pathPrefix: string
  private readonly scope: StorageDriverScope | null
  private readonly defaultNamespace?: string
  private readonly logger?: StorageDriverLogger
  private readonly env: Record<string, string | undefined>
  private readonly allowInternalEndpoints: boolean
  private readonly timeoutMs: number
  private readonly uploadBufferSizeBytes: number
  private readonly uploadMaxConcurrency: number
  private readonly lookupHost?: HostLookup
  private readonly containerClientFactory?: AzureContainerClientFactory
  private readonly activeSecrets: readonly string[]
  private clientsPromise: Promise<AzureBlobClientsBundle> | null = null

  constructor(options: AzureBlobDriverOptions) {
    const env = options.env ?? process.env
    assertEnterpriseStorageEnabled(env, AZURE_BLOB_PACKAGE_NAME)

    assertCleanRawConfig(options.config)

    const parsedSettings = azureBlobSettingsSchema.safeParse(options.settings)
    if (!parsedSettings.success) {
      const detail = parsedSettings.error.issues
        .map((issue) => `${issue.path.map(String).join('.') || 'settings'}: ${issue.message}`)
        .join('; ')
      throw new StorageDriverError('invalid_settings', `Invalid Azure Blob settings: ${detail}`)
    }

    const parsedConfig = azureBlobConfigSchema.safeParse(options.config ?? {})
    if (!parsedConfig.success) {
      const detail = parsedConfig.error.issues
        .map((issue) => `${issue.path.map(String).join('.') || 'config'}: ${issue.message}`)
        .join('; ')
      throw new StorageDriverError('invalid_config', `Invalid Azure Blob configuration: ${detail}`)
    }

    const settings = parsedSettings.data
    const config = parsedConfig.data

    const container = config.container ?? settings.container
    if (!container) {
      throw new StorageDriverError(
        'invalid_config',
        'Azure Blob requires a container in partition/caller config or OM_STORAGE_AZURE_CONTAINER.',
        { missing: ['OM_STORAGE_AZURE_CONTAINER'] },
      )
    }

    const auth = resolveAzureBlobAuth({
      settings,
      credentialsEnvPrefix: config.credentialsEnvPrefix,
      env,
      isSuperAdmin: options.isSuperAdmin,
    })

    const allowInternal =
      settings.allowInternalEndpoints ?? isAllowInternalStorageEndpointsEnabled(env)

    assertStaticallySafeStorageEndpoint(auth.endpoint, {
      allowInternal,
      env,
    })

    const pathPrefix = normalizeObjectPathPrefix(config.pathPrefix ?? settings.pathPrefix)

    let validatedScope: StorageDriverScope | null = null
    if (options.scope) {
      const orgId = options.scope.organizationId?.trim()
      const tenantId = options.scope.tenantId?.trim()
      if (!orgId || !tenantId) {
        throw new StorageDriverError(
          'scope_violation',
          'Azure Blob driver requires both organizationId and tenantId when scoped.',
        )
      }
      validatedScope = { organizationId: orgId, tenantId }
    }

    this.container = container
    this.auth = auth
    this.pathPrefix = pathPrefix
    this.scope = validatedScope
    this.defaultNamespace = options.namespace?.trim() || undefined
    this.logger = options.logger
    this.env = env
    this.allowInternalEndpoints = allowInternal
    this.timeoutMs = settings.timeoutMs ?? DEFAULT_AZURE_TIMEOUT_MS
    this.uploadBufferSizeBytes =
      settings.uploadBufferSizeBytes ?? DEFAULT_AZURE_UPLOAD_BUFFER_SIZE_BYTES
    this.uploadMaxConcurrency =
      settings.uploadMaxConcurrency ?? DEFAULT_AZURE_UPLOAD_MAX_CONCURRENCY
    this.lookupHost = options.lookupHost
    this.containerClientFactory = options.containerClientFactory

    const secrets: string[] = []
    if (auth.accountKey) secrets.push(auth.accountKey)
    if (auth.sasToken) {
      secrets.push(auth.sasToken)
      const stripped = auth.sasToken.startsWith('?') ? auth.sasToken.slice(1) : auth.sasToken
      if (stripped && stripped !== auth.sasToken) secrets.push(stripped)
    }
    if (auth.connectionString) secrets.push(auth.connectionString)
    this.activeSecrets = Object.freeze(secrets)
  }

  getContainer(): string {
    return this.container
  }

  getEndpoint(): string {
    return this.auth.endpoint
  }

  getAuthMode(): AzureBlobAuthMode {
    return this.auth.mode
  }

  private async getClients(): Promise<AzureBlobClientsBundle> {
    if (!this.clientsPromise) {
      this.clientsPromise = this.initClients().catch((err) => {
        this.clientsPromise = null
        throw err
      })
    }
    return this.clientsPromise
  }

  private async initClients(): Promise<AzureBlobClientsBundle> {
    const shouldCheckDns =
      !this.allowInternalEndpoints &&
      (Boolean(this.lookupHost) ||
        (!this.containerClientFactory &&
          !isStandardAzureBlobEndpoint(this.auth.endpoint, this.auth.accountName)))

    if (shouldCheckDns) {
      await assertSafeStorageEndpoint(this.auth.endpoint, {
        allowInternal: this.allowInternalEndpoints,
        env: this.env,
        lookupHost: this.lookupHost,
      })
    }

    if (this.containerClientFactory) {
      const created = await this.containerClientFactory({
        container: this.container,
        endpoint: this.auth.endpoint,
        accountName: this.auth.accountName,
        authMode: this.auth.mode,
        connectionString: this.auth.connectionString,
        accountKey: this.auth.accountKey,
        sasToken: this.auth.sasToken,
        timeoutMs: this.timeoutMs,
      })
      return isClientsBundle(created) ? created : { containerClient: created }
    }

    try {
      const { BlobServiceClient, StorageSharedKeyCredential } = await import('@azure/storage-blob')
      let serviceClient: InstanceType<typeof BlobServiceClient>

      switch (this.auth.mode) {
        case 'connection_string': {
          serviceClient = BlobServiceClient.fromConnectionString(this.auth.connectionString!)
          break
        }
        case 'sas': {
          const cleanSas = this.auth.sasToken!.startsWith('?')
            ? this.auth.sasToken!
            : `?${this.auth.sasToken!}`
          serviceClient = new BlobServiceClient(`${this.auth.endpoint}${cleanSas}`)
          break
        }
        case 'account_key': {
          serviceClient = new BlobServiceClient(
            this.auth.endpoint,
            new StorageSharedKeyCredential(this.auth.accountName!, this.auth.accountKey!),
          )
          break
        }
        case 'managed_identity': {
          const { DefaultAzureCredential } = await import('@azure/identity')
          serviceClient = new BlobServiceClient(this.auth.endpoint, new DefaultAzureCredential())
          break
        }
      }

      const containerClient = serviceClient.getContainerClient(this.container)
      return {
        containerClient: containerClient as unknown as AzureContainerClientLike,
        serviceClient: serviceClient as unknown as AzureBlobServiceClientLike,
      }
    } catch (error) {
      if (isStorageDriverError(error)) throw error
      const rawMessage = error instanceof Error ? error.message : String(error)
      throw new StorageDriverError(
        'invalid_settings',
        `Invalid Azure Blob Storage client configuration: ${scrubAdditionalSecrets(rawMessage, this.activeSecrets)}`,
        { cause: new Error(scrubAdditionalSecrets(rawMessage, this.activeSecrets)) },
      )
    }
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
    const { effectiveOrgId, effectiveTenantId } = this.resolveWriteScope(
      payload.orgId,
      payload.tenantId,
    )
    return buildStorageObjectKey({
      pathPrefix: this.pathPrefix,
      partitionCode: payload.partitionCode,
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
    const { effectiveScope } = this.resolveWriteScope(payload.orgId, payload.tenantId)
    const key = payload.storagePath
      ? assertStorageKeyScoped(payload.storagePath, effectiveScope, {
          pathPrefix: this.pathPrefix,
          partitionCode: payload.partitionCode,
        })
      : this.prepareStoragePath(payload)

    const { containerClient } = await this.getClients()
    const blobClient = containerClient.getBlockBlobClient(key)
    try {
      const result = await withAbortTimeout(this.timeoutMs, undefined, (abortSignal) =>
        blobClient.uploadData(payload.buffer, {
          conditions: { ifNoneMatch: '*' },
          ...(payload.contentType
            ? { blobHTTPHeaders: { blobContentType: payload.contentType } }
            : {}),
          abortSignal,
        }),
      )
      return {
        storagePath: key,
        driverMeta: {
          container: this.container,
          ...(result && typeof result === 'object' && 'etag' in result && result.etag
            ? { etag: result.etag }
            : {}),
        },
      }
    } catch (error) {
      throw classifyAzureError(error, 'upload_failed', this.activeSecrets)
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
    const { effectiveScope } = this.resolveWriteScope(payload.orgId, payload.tenantId)
    const key = payload.storagePath
      ? assertStorageKeyScoped(payload.storagePath, effectiveScope, {
          pathPrefix: this.pathPrefix,
          partitionCode: payload.partitionCode,
        })
      : this.prepareStoragePath(payload)

    const { containerClient } = await this.getClients()
    const blobClient = containerClient.getBlockBlobClient(key)
    try {
      const result = await withAbortTimeout(this.timeoutMs, undefined, (abortSignal) =>
        blobClient.uploadStream(
          payload.stream,
          this.uploadBufferSizeBytes,
          this.uploadMaxConcurrency,
          {
            conditions: { ifNoneMatch: '*' },
            ...(payload.contentType
              ? { blobHTTPHeaders: { blobContentType: payload.contentType } }
              : {}),
            abortSignal,
          },
        ),
      )
      return {
        storagePath: key,
        driverMeta: {
          container: this.container,
          ...(result && typeof result === 'object' && 'etag' in result && result.etag
            ? { etag: result.etag }
            : {}),
        },
      }
    } catch (error) {
      throw classifyAzureError(error, 'upload_failed', this.activeSecrets)
    }
  }

  async read(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ buffer: Buffer; contentType?: string }> {
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: partitionCode || undefined,
    })

    const { containerClient } = await this.getClients()
    const blobClient = containerClient.getBlockBlobClient(key)
    try {
      return await withAbortTimeout(this.timeoutMs, undefined, async (abortSignal) => {
        if (typeof blobClient.download === 'function') {
          const dl = await blobClient.download(0, undefined, { abortSignal })
          if (dl.readableStreamBody) {
            const buffer = await asyncIterableToBuffer(dl.readableStreamBody)
            return {
              buffer,
              ...(dl.contentType ? { contentType: dl.contentType } : {}),
            }
          }
          if (typeof blobClient.downloadToBuffer === 'function') {
            const buffer = await blobClient.downloadToBuffer(0, undefined, { abortSignal })
            return {
              buffer,
              ...(dl.contentType ? { contentType: dl.contentType } : {}),
            }
          }
          return {
            buffer: Buffer.alloc(0),
            ...(dl.contentType ? { contentType: dl.contentType } : {}),
          }
        }
        if (typeof blobClient.downloadToBuffer === 'function') {
          const buffer = await blobClient.downloadToBuffer(0, undefined, { abortSignal })
          return { buffer }
        }
        throw new StorageDriverError(
          'download_failed',
          'Azure Blob client does not support download or downloadToBuffer.',
        )
      })
    } catch (error) {
      throw classifyAzureError(error, 'download_failed', this.activeSecrets)
    }
  }

  async readStream(partitionCode: string, storagePath: string): Promise<Readable> {
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: partitionCode || undefined,
    })

    const { containerClient } = await this.getClients()
    const blobClient = containerClient.getBlockBlobClient(key)
    try {
      if (typeof blobClient.download === 'function') {
        const dl = await blobClient.download(0, undefined)
        if (!dl.readableStreamBody) {
          throw new StorageDriverError(
            'download_failed',
            'Azure Blob download response did not include a readable stream.',
          )
        }
        if (dl.readableStreamBody instanceof Readable) {
          return dl.readableStreamBody
        }
        return Readable.from(dl.readableStreamBody as AsyncIterable<Uint8Array>)
      }
      if (typeof blobClient.downloadToBuffer === 'function') {
        const buffer = await blobClient.downloadToBuffer(0, undefined)
        return Readable.from([buffer])
      }
      throw new StorageDriverError(
        'download_failed',
        'Azure Blob client does not support download.',
      )
    } catch (error) {
      throw classifyAzureError(error, 'download_failed', this.activeSecrets)
    }
  }

  async toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    const stream = await this.readStream(partitionCode, storagePath)
    return toLocalPathFromStream(stream, storagePath, { prefix: 'om-azure-' })
  }

  async delete(partitionCode: string, storagePath: string): Promise<void> {
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: partitionCode || undefined,
    })
    try {
      const { containerClient } = await this.getClients()
      const blobClient = containerClient.getBlockBlobClient(key)
      await withAbortTimeout(this.timeoutMs, undefined, (abortSignal) =>
        blobClient.deleteIfExists({ abortSignal }),
      )
    } catch (error) {
      if (
        isStorageDriverError(error) &&
        (error.code === 'scope_violation' ||
          error.code === 'path_traversal' ||
          error.code === 'unsafe_endpoint' ||
          error.code === 'edition_unavailable')
      ) {
        throw error
      }
      const mapped = classifyAzureError(error, 'delete_failed', this.activeSecrets)
      this.logger?.warn('Best-effort Azure Blob object delete failed', {
        container: this.container,
        code: mapped.code,
      })
    }
  }

  async deleteStrict(partitionCode: string, storagePath: string): Promise<void> {
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: partitionCode || undefined,
    })
    try {
      const { containerClient } = await this.getClients()
      const blobClient = containerClient.getBlockBlobClient(key)
      await withAbortTimeout(this.timeoutMs, undefined, (abortSignal) =>
        blobClient.deleteIfExists({ abortSignal }),
      )
    } catch (error) {
      throw classifyAzureError(error, 'delete_failed', this.activeSecrets)
    }
  }

  async deletePendingUpload(partitionCode: string, storagePath: string): Promise<void> {
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: partitionCode || undefined,
    })
    try {
      const { containerClient } = await this.getClients()
      const blobClient = containerClient.getBlockBlobClient(key)
      await withAbortTimeout(this.timeoutMs, undefined, (abortSignal) =>
        blobClient.deleteIfExists({ abortSignal }),
      )
    } catch (error) {
      throw classifyAzureError(error, 'delete_failed', this.activeSecrets)
    }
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
    const scopedPrefix = assertStorageListPrefixScoped(input.prefix, this.scope, {
      pathPrefix: this.pathPrefix,
      namespace: this.defaultNamespace,
    })
    const maxKeys =
      typeof input.maxKeys === 'number' && Number.isFinite(input.maxKeys) && input.maxKeys > 0
        ? Math.min(Math.floor(input.maxKeys), 5000)
        : 1000

    try {
      const { containerClient } = await this.getClients()
      const iterable = containerClient.listBlobsFlat({ prefix: scopedPrefix })
      const rawFiles: Array<{ key: string; size: number; lastModified: Date }> = []
      let truncated = false
      let nextContinuationToken: string | undefined

      if (typeof iterable.byPage === 'function') {
        const pageIterator = iterable.byPage({
          maxPageSize: maxKeys,
          ...(input.continuationToken ? { continuationToken: input.continuationToken } : {}),
        })
        const firstPage = (await pageIterator.next()).value
        const items = firstPage?.segment?.blobItems ?? []
        for (const item of items) {
          rawFiles.push({
            key: item.name,
            size: item.properties?.contentLength ?? 0,
            lastModified: item.properties?.lastModified
              ? new Date(item.properties.lastModified)
              : new Date(0),
          })
        }
        const token = firstPage?.continuationToken?.trim()
        if (token) {
          truncated = true
          nextContinuationToken = token
        }
      } else {
        const startIndex = input.continuationToken
          ? Math.max(0, Number.parseInt(input.continuationToken, 10) || 0)
          : 0
        const collected: AzureBlobListItemLike[] = []
        for await (const item of iterable) {
          collected.push(item)
        }
        const slice = collected.slice(startIndex, startIndex + maxKeys)
        for (const item of slice) {
          rawFiles.push({
            key: item.name,
            size: item.properties?.contentLength ?? 0,
            lastModified: item.properties?.lastModified
              ? new Date(item.properties.lastModified)
              : new Date(0),
          })
        }
        if (startIndex + maxKeys < collected.length) {
          truncated = true
          nextContinuationToken = String(startIndex + maxKeys)
        }
      }

      const files = filterScopedObjects(rawFiles, this.scope, {
        pathPrefix: this.pathPrefix,
        namespace: this.defaultNamespace,
      })

      return {
        files,
        truncated,
        ...(nextContinuationToken ? { nextContinuationToken } : {}),
      }
    } catch (error) {
      throw classifyAzureError(error, 'download_failed', this.activeSecrets)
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
    const key = assertStorageKeyScoped(input.storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      namespace: this.defaultNamespace,
    })

    const expiresInSeconds = input.expiresInSeconds ?? DEFAULT_AZURE_SIGNED_URL_EXPIRES_SECONDS
    if (
      !Number.isFinite(expiresInSeconds) ||
      expiresInSeconds <= 0 ||
      expiresInSeconds > MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS
    ) {
      throw new StorageDriverError(
        'invalid_config',
        `Azure Blob signed URL expiresInSeconds must be between 1 and ${MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS}.`,
      )
    }

    const nowMs = Date.now()
    const startsOn = new Date(nowMs - 60_000)
    const expiresOn = new Date(nowMs + Math.floor(expiresInSeconds) * 1000)

    try {
      const {
        BlobSASPermissions,
        SASProtocol,
        StorageSharedKeyCredential,
        generateBlobSASQueryParameters,
      } = await import('@azure/storage-blob')

      const permissions = BlobSASPermissions.parse(
        input.operation === 'upload' ? (input.createOnly ? 'c' : 'cw') : 'r',
      )
      const protocol = this.auth.endpoint.startsWith('http://')
        ? SASProtocol.HttpsAndHttp
        : SASProtocol.Https

      const sasValues = {
        containerName: this.container,
        blobName: key,
        permissions,
        startsOn,
        expiresOn,
        protocol,
        ...(input.contentType ? { contentType: input.contentType } : {}),
      }

      const { containerClient, serviceClient } = await this.getClients()
      const blobClient = containerClient.getBlockBlobClient(key)
      const baseBlobUrl =
        typeof blobClient.url === 'string' && blobClient.url.trim().length > 0
          ? stripUrlQueryAndHash(blobClient.url.trim())
          : `${trimTrailingSlashes(this.auth.endpoint)}/${encodeURIComponent(this.container)}/${encodeBlobPath(key)}`

      // Account/Service SAS when account key is available (account_key or connection_string with AccountKey)
      if (this.auth.accountKey && this.auth.accountName) {
        const credential = new StorageSharedKeyCredential(
          this.auth.accountName,
          this.auth.accountKey,
        )
        const query = generateBlobSASQueryParameters(sasValues, credential).toString()
        return `${baseBlobUrl}?${query}`
      }

      // User Delegation SAS for Managed Identity / Entra Workload Identity
      if (this.auth.mode === 'managed_identity') {
        if (!serviceClient || typeof serviceClient.getUserDelegationKey !== 'function') {
          throw new StorageDriverError(
            'auth_failed',
            'Azure Blob User Delegation SAS requires a BlobServiceClient supporting getUserDelegationKey.',
          )
        }
        const accountName =
          this.auth.accountName ?? extractAccountNameFromEndpoint(this.auth.endpoint)
        if (!accountName) {
          throw new StorageDriverError(
            'auth_failed',
            'Azure Blob User Delegation SAS requires an account name.',
          )
        }
        const delegationKey = await withAbortTimeout(this.timeoutMs, undefined, (abortSignal) =>
          serviceClient.getUserDelegationKey!(startsOn, expiresOn, { abortSignal }),
        )
        const query = generateBlobSASQueryParameters(
          sasValues,
          delegationKey,
          accountName,
        ).toString()
        return `${baseBlobUrl}?${query}`
      }

      throw new StorageDriverError(
        'auth_failed',
        'Azure Blob signed URL generation requires account_key, connection_string with AccountKey, or managed_identity authentication.',
      )
    } catch (error) {
      throw classifyAzureError(error, 'auth_failed', this.activeSecrets)
    }
  }

  async probe(
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; code?: StorageDriverErrorCode; detail?: string }> {
    try {
      const { containerClient } = await this.getClients()
      const exists = await withAbortTimeout(this.timeoutMs, signal, (abortSignal) =>
        containerClient.exists({ abortSignal }),
      )
      if (!exists) {
        return {
          ok: false,
          code: 'probe_failed',
          detail: `Azure Blob container "${this.container}" does not exist.`,
        }
      }
      return { ok: true, detail: `Azure Blob container "${this.container}" is reachable.` }
    } catch (error) {
      const mapped = classifyAzureError(error, 'probe_failed', this.activeSecrets)
      return { ok: false, code: mapped.code, detail: mapped.message }
    }
  }
}

export const azureBlobStorageDriver: StorageDriverDefinition<
  AzureBlobSettings,
  AzureBlobConfig
> = defineStorageDriver<AzureBlobSettings, AzureBlobConfig>({
  contractVersion: STORAGE_DRIVER_CONTRACT_VERSION,
  id: AZURE_BLOB_PROVIDER_ID,
  driverKey: AZURE_BLOB_DRIVER_KEY,
  mode: 'remote',
  edition: 'enterprise',
  capabilities: AZURE_BLOB_CAPABILITIES,
  configFields: AZURE_BLOB_CONFIG_FIELDS,
  settingsSchema: azureBlobSettingsSchema,
  configSchema: azureBlobConfigSchema,
  validateConfig(context) {
    if (findForbiddenStorageConfigSecretKeys(context.config).length > 0) return false
    if (findDisallowedConfigEndpointKeys(context.config).length > 0) return false

    const parsedConfig = azureBlobConfigSchema.safeParse(context.config)
    if (!parsedConfig.success) return false

    const config = parsedConfig.data

    let candidateEndpoint: string | null = null
    if (context.settings.connectionString) {
      const parsed = parseAzureConnectionStringIdentity(context.settings.connectionString)
      candidateEndpoint = parsed.blobEndpoint
    } else if (context.settings.endpoint) {
      candidateEndpoint = context.settings.endpoint
    } else if (context.settings.accountName) {
      candidateEndpoint = `https://${context.settings.accountName.toLowerCase()}${DEFAULT_AZURE_BLOB_HOST_SUFFIX}`
    }

    if (candidateEndpoint) {
      // Propagate StorageDriverError('unsafe_endpoint') directly so resolveStorageProvider
      // surfaces `unsafe_endpoint` while sync validator bridges catch it as `false`.
      assertStaticallySafeStorageEndpoint(candidateEndpoint, {
        allowInternal: context.settings.allowInternalEndpoints,
      })
    }

    if (context.stage === 'resolved') {
      const effectiveContainer = config.container ?? context.settings.container
      if (!effectiveContainer) return false
      if (!config.credentialsEnvPrefix && !candidateEndpoint) return false
    }

    return true
  },
  normalizeBinding(input) {
    return normalizeAzureBlobBinding(input)
  },
  create({ settings, rawConfig }, host: StorageDriverHost): StorageDriverInstance {
    assertEnterpriseStorageEnabled(host.env, AZURE_BLOB_PACKAGE_NAME)
    return new AzureBlobStorageDriver({
      settings,
      config: rawConfig,
      env: host.env,
      scope: host.scope ?? null,
      namespace: host.namespace ?? host.partitionCode,
      logger: host.logger,
    })
  },
})

export default azureBlobStorageDriver
