import { PassThrough, Readable } from 'node:stream'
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
export const AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV_ALIAS =
  'OM_STORAGE_AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES' as const
export const AZURE_BLOB_ALLOWED_CONTAINERS_ENV =
  'OM_STORAGE_AZURE_ALLOWED_CONTAINERS' as const
export const AZURE_BLOB_ALLOWED_CONTAINERS_ENV_ALIAS =
  'OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS' as const

export const DEFAULT_AZURE_UPLOAD_BUFFER_SIZE_BYTES = 8 * 1024 * 1024 // 8 MiB
export const MIN_AZURE_UPLOAD_BUFFER_SIZE_BYTES = 256 * 1024 // 256 KiB
export const MAX_AZURE_UPLOAD_BUFFER_SIZE_BYTES = 100 * 1024 * 1024 // 100 MiB
export const DEFAULT_AZURE_UPLOAD_MAX_CONCURRENCY = 4
export const DEFAULT_AZURE_TIMEOUT_MS = 30_000
export const DEFAULT_AZURE_SIGNED_URL_EXPIRES_SECONDS = 900
export const MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS = 7 * 24 * 60 * 60 // 7 days (Azure User Delegation SAS limit)

export type AzureBlobAuthMode = (typeof AZURE_BLOB_AUTH_MODES)[number]

const CONTAINER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/
const ACCOUNT_NAME_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])$/
const ENDPOINT_SUFFIX_PATTERN =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])$/
const ENV_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/
const DISALLOWED_CONFIG_ENDPOINT_KEYS = new Set(['endpoint', 'publicbaseurl'])
const DEFAULT_AZURE_BLOB_HOST_SUFFIX = '.blob.core.windows.net'
const AZURITE_WELL_KNOWN_ACCOUNT_KEY =
  'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw=='
const KNOWN_CONNECTION_STRING_KEYS = new Set([
  'defaultendpointsprotocol',
  'accountname',
  'accountkey',
  'endpointsuffix',
  'blobendpoint',
  'sharedaccesssignature',
  'usedevelopmentstorage',
  'developmentstorageproxyuri',
  'queueendpoint',
  'tableendpoint',
  'fileendpoint',
])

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
    superAdminOrAllowlistedOnly: true,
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

function isValidEndpointUrl(value: string): boolean {
  if (value.includes('?') || value.includes('#')) return false
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (parsed.search || parsed.hash) return false
    return true
  } catch {
    return false
  }
}

function assertAzureEndpointStaticallySafe(
  rawEndpoint: string,
  options: {
    readonly allowInternal: boolean
    readonly env?: Record<string, string | undefined>
  },
): void {
  if (rawEndpoint.includes('?') || rawEndpoint.includes('#')) {
    throw new StorageDriverError(
      'unsafe_endpoint',
      'Azure Blob endpoint must not contain query parameters or fragments.',
    )
  }
  let parsed: URL
  try {
    parsed = new URL(rawEndpoint)
  } catch {
    throw new StorageDriverError('unsafe_endpoint', 'Azure Blob endpoint must be a valid URL.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new StorageDriverError(
      'unsafe_endpoint',
      'Azure Blob endpoint must use HTTPS (or HTTP only when OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true).',
    )
  }
  if (!options.allowInternal && parsed.protocol !== 'https:') {
    throw new StorageDriverError(
      'unsafe_endpoint',
      'Azure Blob endpoint must use HTTPS unless OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true.',
    )
  }
  assertStaticallySafeStorageEndpoint(rawEndpoint, {
    allowInternal: options.allowInternal,
    env: options.env,
  })
}

async function assertAzureEndpointRuntimeSafe(
  rawEndpoint: string,
  options: {
    readonly allowInternal: boolean
    readonly env?: Record<string, string | undefined>
    readonly lookupHost?: HostLookup
  },
): Promise<void> {
  assertAzureEndpointStaticallySafe(rawEndpoint, {
    allowInternal: options.allowInternal,
    env: options.env,
  })
  await assertSafeStorageEndpoint(rawEndpoint, {
    allowInternal: options.allowInternal,
    env: options.env,
    lookupHost: options.lookupHost,
  })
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
      const candidate = host.slice(0, idx)
      return ACCOUNT_NAME_PATTERN.test(candidate) ? candidate : undefined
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

export function isStandardAzureBlobEndpoint(endpoint: string, accountName?: string): boolean {
  if (endpoint.includes('?') || endpoint.includes('#')) return false
  try {
    const parsed = new URL(endpoint)
    if (parsed.protocol !== 'https:') return false
    if (parsed.port !== '') return false
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
    const cleanPath = trimTrailingSlashes(parsed.pathname)
    if (cleanPath.length > 0) return false
    const host = parsed.hostname.toLowerCase()
    if (!host.endsWith(DEFAULT_AZURE_BLOB_HOST_SUFFIX)) return false
    const accountLabel = host.slice(0, -DEFAULT_AZURE_BLOB_HOST_SUFFIX.length)
    if (!accountLabel || accountLabel.includes('.') || !ACCOUNT_NAME_PATTERN.test(accountLabel)) {
      return false
    }
    if (accountName) {
      return accountLabel === accountName.toLowerCase()
    }
    return true
  } catch {
    return false
  }
}

export interface ParsedAzureConnectionStringIdentity {
  readonly accountName: string | null
  readonly blobEndpoint: string | null
}

type ParsedAzureConnectionStringInternal =
  | {
      readonly ok: true
      readonly accountName: string | null
      readonly blobEndpoint: string | null
      readonly accountKey: string | null
      readonly sasToken: string | null
      readonly defaultEndpointsProtocol: 'http' | 'https' | null
    }
  | {
      readonly ok: false
      readonly errorCode: 'invalid_settings' | 'unsafe_endpoint'
      readonly error: string
    }

function parseAzureConnectionStringInternal(
  connectionString: string,
  options: { readonly allowInternalEndpoints?: boolean } = {},
): ParsedAzureConnectionStringInternal {
  const allowInternal = options.allowInternalEndpoints === true
  const trimmed = connectionString.trim()
  if (!trimmed) {
    return {
      ok: false,
      errorCode: 'invalid_settings',
      error: 'Azure Blob connection string must not be empty.',
    }
  }

  const fields = new Map<string, string>()
  const rawSegments = trimmed.split(';')
  for (let i = 0; i < rawSegments.length; i += 1) {
    const segment = rawSegments[i]
    if (segment === '') {
      // Allow a single trailing semicolon (standard Azure format)
      if (i === rawSegments.length - 1) continue
      return {
        ok: false,
        errorCode: 'invalid_settings',
        error: 'Azure Blob connection string contains an empty segment.',
      }
    }
    const separator = segment.indexOf('=')
    if (separator <= 0) {
      return {
        ok: false,
        errorCode: 'invalid_settings',
        error: 'Azure Blob connection string contains a malformed key/value segment.',
      }
    }
    const rawKey = segment.slice(0, separator)
    const rawValue = segment.slice(separator + 1)
    if (rawKey !== rawKey.trim() || /\s/.test(rawKey)) {
      return {
        ok: false,
        errorCode: 'invalid_settings',
        error: 'Azure Blob connection string keys must not contain whitespace.',
      }
    }
    if (!rawValue || /^\s/.test(rawValue) || /\s$/.test(rawValue)) {
      return {
        ok: false,
        errorCode: 'invalid_settings',
        error: `Azure Blob connection string value for "${rawKey}" must not be empty or have surrounding whitespace.`,
      }
    }
    const lowerName = rawKey.toLowerCase()
    if (!KNOWN_CONNECTION_STRING_KEYS.has(lowerName)) {
      return {
        ok: false,
        errorCode: 'invalid_settings',
        error: `Unknown Azure Blob connection string key "${rawKey}".`,
      }
    }
    if (fields.has(lowerName)) {
      return {
        ok: false,
        errorCode: 'invalid_settings',
        error: `Duplicate Azure Blob connection string key "${rawKey}".`,
      }
    }
    fields.set(lowerName, rawValue)
  }

  if (fields.size === 0) {
    return {
      ok: false,
      errorCode: 'invalid_settings',
      error: 'Azure Blob connection string does not contain any valid key/value pairs.',
    }
  }

  const proxyUri = fields.get('developmentstorageproxyuri')
  if (proxyUri !== undefined && !allowInternal) {
    return {
      ok: false,
      errorCode: 'unsafe_endpoint',
      error:
        'DevelopmentStorageProxyUri is not allowed unless OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true.',
    }
  }

  const useDevStorage = fields.get('usedevelopmentstorage')
  if (useDevStorage !== undefined) {
    if (useDevStorage.toLowerCase() !== 'true') {
      return {
        ok: false,
        errorCode: 'invalid_settings',
        error: 'UseDevelopmentStorage must be set to "true".',
      }
    }
    for (const key of fields.keys()) {
      if (key !== 'usedevelopmentstorage' && key !== 'developmentstorageproxyuri') {
        return {
          ok: false,
          errorCode: 'invalid_settings',
          error: `UseDevelopmentStorage=true cannot be combined with "${key}".`,
        }
      }
    }
    let blobEndpoint = 'http://127.0.0.1:10000/devstoreaccount1'
    if (proxyUri !== undefined) {
      if (!isValidEndpointUrl(proxyUri)) {
        return {
          ok: false,
          errorCode: 'invalid_settings',
          error: 'DevelopmentStorageProxyUri must be a valid HTTP(S) URL without query or fragment.',
        }
      }
      const parsedProxy = new URL(proxyUri)
      if (parsedProxy.username || parsedProxy.password) {
        return {
          ok: false,
          errorCode: 'unsafe_endpoint',
          error: 'DevelopmentStorageProxyUri must not contain embedded credentials.',
        }
      }
      const port = parsedProxy.port || '10000'
      const cleanPath = trimTrailingSlashes(parsedProxy.pathname)
      const path = cleanPath.length > 0 ? cleanPath : '/devstoreaccount1'
      blobEndpoint = `${parsedProxy.protocol}//${parsedProxy.hostname}:${port}${path}`
    }
    return {
      ok: true,
      accountName: 'devstoreaccount1',
      blobEndpoint,
      accountKey: AZURITE_WELL_KNOWN_ACCOUNT_KEY,
      sasToken: null,
      defaultEndpointsProtocol: 'http',
    }
  }

  if (proxyUri !== undefined) {
    return {
      ok: false,
      errorCode: 'invalid_settings',
      error: 'DevelopmentStorageProxyUri requires UseDevelopmentStorage=true.',
    }
  }

  const rawProtocol = fields.get('defaultendpointsprotocol')
  let defaultEndpointsProtocol: 'http' | 'https' | null = null
  if (rawProtocol !== undefined) {
    const lowerProto = rawProtocol.toLowerCase()
    if (lowerProto !== 'http' && lowerProto !== 'https') {
      return {
        ok: false,
        errorCode: 'invalid_settings',
        error: 'DefaultEndpointsProtocol must be "https" or "http".',
      }
    }
    defaultEndpointsProtocol = lowerProto
  }

  const accountName = fields.get('accountname') ?? null
  if (accountName !== null && !ACCOUNT_NAME_PATTERN.test(accountName)) {
    return {
      ok: false,
      errorCode: 'invalid_settings',
      error:
        'AccountName in Azure Blob connection string must be a valid DNS label (alphanumeric, no leading or trailing hyphen).',
    }
  }

  const rawSuffix = fields.get('endpointsuffix')
  if (
    rawSuffix !== undefined &&
    (rawSuffix.length > 253 || !ENDPOINT_SUFFIX_PATTERN.test(rawSuffix))
  ) {
    return {
      ok: false,
      errorCode: 'invalid_settings',
      error: 'EndpointSuffix in Azure Blob connection string must be a valid DNS hostname.',
    }
  }

  const accountKey = fields.get('accountkey') ?? null
  const sasToken = fields.get('sharedaccesssignature') ?? null
  if (accountKey && sasToken) {
    return {
      ok: false,
      errorCode: 'invalid_settings',
      error: 'Azure Blob connection string cannot specify both AccountKey and SharedAccessSignature.',
    }
  }
  if (!accountKey && !sasToken) {
    return {
      ok: false,
      errorCode: 'invalid_settings',
      error: 'Azure Blob connection string must specify AccountKey or SharedAccessSignature.',
    }
  }
  if (sasToken && (/[\s\u0000-\u001f\u007f#]/.test(sasToken))) {
    return {
      ok: false,
      errorCode: 'invalid_settings',
      error: 'SharedAccessSignature in Azure Blob connection string contains invalid characters.',
    }
  }

  const explicitEndpoint = fields.get('blobendpoint')
  let blobEndpoint: string | null = null
  if (explicitEndpoint !== undefined) {
    if (!isValidEndpointUrl(explicitEndpoint)) {
      return {
        ok: false,
        errorCode: 'invalid_settings',
        error: 'BlobEndpoint in Azure Blob connection string must be a valid HTTP(S) URL without query or fragment.',
      }
    }
    blobEndpoint = trimTrailingSlashes(explicitEndpoint)
  } else {
    if (!accountName) {
      return {
        ok: false,
        errorCode: 'invalid_settings',
        error: 'Azure Blob connection string must specify BlobEndpoint or AccountName.',
      }
    }
    const protocol = defaultEndpointsProtocol ?? 'https'
    const suffix = (rawSuffix ?? 'core.windows.net').toLowerCase()
    blobEndpoint = `${protocol}://${accountName.toLowerCase()}.blob.${suffix}`
  }

  if (accountKey && !(accountName || (blobEndpoint && extractAccountNameFromEndpoint(blobEndpoint)))) {
    return {
      ok: false,
      errorCode: 'invalid_settings',
      error: 'Azure Blob connection string with AccountKey requires a valid AccountName.',
    }
  }

  return {
    ok: true,
    accountName,
    blobEndpoint,
    accountKey,
    sasToken,
    defaultEndpointsProtocol,
  }
}

/**
 * Extracts only non-secret identity fields (`accountName`, `blobEndpoint`) from
 * an Azure Storage connection string.
 */
export function parseAzureConnectionStringIdentity(
  connectionString: string,
  options: { readonly allowInternalEndpoints?: boolean } = {},
): ParsedAzureConnectionStringIdentity {
  const parsed = parseAzureConnectionStringInternal(connectionString, options)
  if (!parsed.ok) {
    return {
      accountName: null,
      blobEndpoint: null,
    }
  }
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

function parseAllowedAzureBlobContainers(
  raw: string | undefined,
  envName: string = AZURE_BLOB_ALLOWED_CONTAINERS_ENV,
): string[] {
  const containers: string[] = []
  const seen = new Set<string>()
  for (const trimmed of parseCommaSeparatedList(raw)) {
    const parsed = containerSchema.safeParse(trimmed)
    if (!parsed.success) {
      throw new StorageDriverError(
        'invalid_settings',
        `Invalid container "${trimmed}" in ${envName}.`,
      )
    }
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data)
      containers.push(parsed.data)
    }
  }
  return containers
}

function readAzureBlobAllowedContainersFromEnv(
  env: Record<string, string | undefined>,
): string[] {
  const merged = new Set<string>()
  for (const envName of [
    AZURE_BLOB_ALLOWED_CONTAINERS_ENV,
    AZURE_BLOB_ALLOWED_CONTAINERS_ENV_ALIAS,
  ]) {
    for (const container of parseAllowedAzureBlobContainers(env[envName], envName)) {
      merged.add(container)
    }
  }
  return [...merged]
}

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
  readonly errorCode?: 'invalid_settings' | 'unsafe_endpoint'
}

function validateAuthCombination(
  input: AuthValidationInput,
  envVarPrefix: string,
  requireIdentity: boolean,
  options: { readonly allowInternalEndpoints?: boolean } = {},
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
          const parsed = parseAzureConnectionStringInternal(input.connectionString!, options)
          if (!parsed.ok) {
            issues.push({
              path: 'connectionString',
              message: parsed.error,
              errorCode: parsed.errorCode,
            })
          } else if (!parsed.blobEndpoint || !isValidEndpointUrl(parsed.blobEndpoint)) {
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
    const parsed = parseAzureConnectionStringInternal(input.connectionString!, options)
    if (!parsed.ok) {
      issues.push({
        path: 'connectionString',
        message: parsed.error,
        errorCode: parsed.errorCode,
      })
    } else if (!parsed.blobEndpoint || !isValidEndpointUrl(parsed.blobEndpoint)) {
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
    sasToken: z.preprocess(
      optionalTrimmedString,
      z
        .string()
        .min(1)
        .refine(
          (val) => !/[\s\u0000-\u001f\u007f#]/.test(val),
          'OM_STORAGE_AZURE_SAS_TOKEN must not contain whitespace, control characters, or fragments',
        )
        .optional(),
    ),
    connectionString: z.preprocess(optionalTrimmedString, z.string().min(1).optional()),
    endpoint: z.preprocess(
      optionalTrimmedString,
      z
        .string()
        .refine(
          isValidEndpointUrl,
          'OM_STORAGE_AZURE_ENDPOINT must be a valid HTTP(S) URL without query parameters or fragments',
        )
        .optional(),
    ),
    pathPrefix: z.preprocess(optionalTrimmedString, pathPrefixSchema.optional()),
    allowedContainers: z
      .union([
        z.array(containerSchema),
        z.string().transform((raw, ctx) => {
          try {
            return parseAllowedAzureBlobContainers(raw)
          } catch (error) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: error instanceof Error ? error.message : 'Invalid allowedContainers',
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
      z.coerce
        .number()
        .int()
        .min(MIN_AZURE_UPLOAD_BUFFER_SIZE_BYTES)
        .max(MAX_AZURE_UPLOAD_BUFFER_SIZE_BYTES)
        .optional(),
    ),
    uploadMaxConcurrency: z.preprocess(
      optionalTrimmedString,
      z.coerce.number().int().positive().max(64).optional(),
    ),
    allowInternalEndpoints: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    const issues = validateAuthCombination(data, 'OM_STORAGE_AZURE', false, {
      allowInternalEndpoints: data.allowInternalEndpoints === true,
    })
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
  const mergedAllowedPrefixes = [
    ...parseAllowedCredentialPrefixes(env[AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV]),
    ...parseAllowedCredentialPrefixes(env[AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV_ALIAS]),
  ]
  const rawAllowedPrefixes = mergedAllowedPrefixes.length > 0 ? mergedAllowedPrefixes.join(',') : undefined
  const rawAllowedContainerParts = [
    env[AZURE_BLOB_ALLOWED_CONTAINERS_ENV]?.trim(),
    env[AZURE_BLOB_ALLOWED_CONTAINERS_ENV_ALIAS]?.trim(),
  ].filter((part): part is string => Boolean(part))
  const rawAllowedContainers =
    rawAllowedContainerParts.length > 0 ? rawAllowedContainerParts.join(',') : undefined
  return {
    container:
      env.OM_STORAGE_AZURE_CONTAINER?.trim() ||
      env.OM_STORAGE_AZURE_BLOB_CONTAINER?.trim() ||
      undefined,
    authMode: env.OM_STORAGE_AZURE_AUTH_MODE?.trim().toLowerCase() || undefined,
    accountName: env.OM_STORAGE_AZURE_ACCOUNT_NAME?.trim() || undefined,
    accountKey: env.OM_STORAGE_AZURE_ACCOUNT_KEY?.trim() || undefined,
    sasToken: env.OM_STORAGE_AZURE_SAS_TOKEN?.trim() || undefined,
    connectionString: env.OM_STORAGE_AZURE_CONNECTION_STRING?.trim() || undefined,
    endpoint: env.OM_STORAGE_AZURE_ENDPOINT?.trim() || undefined,
    pathPrefix: env.OM_STORAGE_AZURE_PATH_PREFIX?.trim() || undefined,
    allowedContainers: rawAllowedContainers || undefined,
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
  options: {
    readonly allowInternalEndpoints: boolean
    readonly env?: Record<string, string | undefined>
  },
): ResolvedAzureBlobAuth {
  const issues = validateAuthCombination(input, envVarPrefix, true, {
    allowInternalEndpoints: options.allowInternalEndpoints,
  })
  if (issues.length > 0) {
    const unsafeIssue = issues.find((i) => i.errorCode === 'unsafe_endpoint')
    if (unsafeIssue) {
      throw new StorageDriverError('unsafe_endpoint', unsafeIssue.message)
    }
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
    const parsed = parseAzureConnectionStringInternal(input.connectionString!, {
      allowInternalEndpoints: options.allowInternalEndpoints,
    })
    if (!parsed.ok) {
      throw new StorageDriverError(
        parsed.errorCode === 'unsafe_endpoint' ? 'unsafe_endpoint' : errorCode,
        parsed.error,
      )
    }
    if (!options.allowInternalEndpoints && parsed.defaultEndpointsProtocol === 'http') {
      throw new StorageDriverError(
        'unsafe_endpoint',
        'DefaultEndpointsProtocol=http is not allowed unless OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true.',
      )
    }
    const endpoint = parsed.blobEndpoint
    if (!endpoint || !isValidEndpointUrl(endpoint)) {
      throw new StorageDriverError(
        errorCode,
        'Azure Blob connection string must specify a valid BlobEndpoint or AccountName.',
      )
    }
    const cleanEndpoint = trimTrailingSlashes(endpoint)
    assertAzureEndpointStaticallySafe(cleanEndpoint, {
      allowInternal: options.allowInternalEndpoints,
      env: options.env,
    })
    return {
      mode,
      endpoint: cleanEndpoint,
      accountName: parsed.accountName?.toLowerCase() || extractAccountNameFromEndpoint(cleanEndpoint),
      connectionString: input.connectionString!,
      ...(parsed.accountKey ? { accountKey: parsed.accountKey } : {}),
      ...(parsed.sasToken ? { sasToken: parsed.sasToken } : {}),
    }
  }

  const normalizedAccountName = input.accountName?.trim().toLowerCase() || undefined
  const endpoint = input.endpoint?.trim()
    ? trimTrailingSlashes(input.endpoint.trim())
    : `https://${normalizedAccountName!}${DEFAULT_AZURE_BLOB_HOST_SUFFIX}`

  assertAzureEndpointStaticallySafe(endpoint, {
    allowInternal: options.allowInternalEndpoints,
    env: options.env,
  })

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
  assertEnterpriseStorageEnabled(env, AZURE_BLOB_PACKAGE_NAME)

  const allowInternalEndpoints =
    options.settings.allowInternalEndpoints ?? isAllowInternalStorageEndpointsEnabled(env)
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
        ...parseAllowedCredentialPrefixes(env[AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV]),
        ...parseAllowedCredentialPrefixes(env[AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV_ALIAS]),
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

    if (prefixedSasToken && /[\s\u0000-\u001f\u007f#]/.test(prefixedSasToken)) {
      throw new StorageDriverError(
        'invalid_config',
        `Invalid ${prefix}_SAS_TOKEN format.`,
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
      { allowInternalEndpoints, env },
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
    { allowInternalEndpoints, env },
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
    normalizedPrefix = trimTrailingSlashes(normalizeObjectPathPrefix(rawPathPrefix))
  } catch {
    normalizedPrefix = trimSlashes(rawPathPrefix.trim())
  }

  const credentialsEnvPrefix =
    typeof input.config.credentialsEnvPrefix === 'string'
      ? input.config.credentialsEnvPrefix.trim()
      : ''

  let accountName = ''
  let endpoint = ''
  if (input.settings.connectionString) {
    const parsed = parseAzureConnectionStringIdentity(input.settings.connectionString, {
      allowInternalEndpoints: input.settings.allowInternalEndpoints === true,
    })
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

  if (!accountName && endpoint) {
    accountName = (extractAccountNameFromEndpoint(endpoint) ?? '').trim().toLowerCase()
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
  stageBlock?(
    blockId: string,
    body: unknown,
    contentLength: number,
    options?: {
      readonly abortSignal?: AbortSignal
      readonly [key: string]: unknown
    },
  ): Promise<unknown>
  commitBlockList?(
    blocks: string[],
    options?: {
      readonly conditions?: { readonly ifNoneMatch?: string }
      readonly blobHTTPHeaders?: { readonly blobContentType?: string }
      readonly abortSignal?: AbortSignal
      readonly [key: string]: unknown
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
  listBlobsFlat(options?: {
    readonly prefix?: string
    readonly abortSignal?: AbortSignal
  }): AzureBlobListIterableLike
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
    .replace(/\b(Bearer\s+)[^\s'",;]+/gi, '$1[redacted]')
    .replace(/\b(SharedKey(?:Lite)?\s+)[^\s'",;]+/gi, '$1[redacted]')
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
  let rejectAbort: ((reason: unknown) => void) | undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject
  })
  abortPromise.catch(() => undefined)

  const triggerAbort = (reason: unknown) => {
    const err =
      reason instanceof Error
        ? reason
        : Object.assign(new Error(reason ? String(reason) : 'Aborted'), { name: 'AbortError' })
    if (!controller.signal.aborted) {
      controller.abort(err)
    }
    rejectAbort?.(err)
  }

  const onExternalAbort = () => {
    triggerAbort(
      externalSignal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }),
    )
  }
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer = setTimeout(() => {
    triggerAbort(Object.assign(new Error(`Timed out after ${timeoutMs}ms`), { name: 'TimeoutError' }))
  }, timeoutMs)
  if (typeof timer.unref === 'function') {
    timer.unref()
  }
  try {
    const workPromise = Promise.resolve().then(() => fn(controller.signal))
    workPromise.catch(() => undefined)
    return await Promise.race([workPromise, abortPromise])
  } finally {
    clearTimeout(timer)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
}

async function asyncIterableToBuffer(
  stream: NodeJS.ReadableStream | AsyncIterable<Uint8Array>,
  abortSignal?: AbortSignal,
): Promise<Buffer> {
  if (abortSignal?.aborted) {
    throw abortSignal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
  }
  const onAbort = () => {
    const maybeDestroyable = stream as { destroy?: (error?: Error) => void }
    if (typeof maybeDestroyable.destroy === 'function') {
      maybeDestroyable.destroy(
        abortSignal?.reason instanceof Error
          ? abortSignal.reason
          : Object.assign(new Error('Aborted'), { name: 'AbortError' }),
      )
    }
  }
  if (abortSignal) {
    abortSignal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const chunks: Buffer[] = []
    for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
      if (abortSignal?.aborted) {
        throw abortSignal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
      }
      if (Buffer.isBuffer(chunk)) {
        chunks.push(chunk)
      } else if (typeof chunk === 'string') {
        chunks.push(Buffer.from(chunk))
      } else {
        chunks.push(Buffer.from(chunk))
      }
    }
    return Buffer.concat(chunks)
  } finally {
    if (abortSignal) {
      abortSignal.removeEventListener('abort', onAbort)
    }
  }
}

function wrapBlockBlobClientWithAbortSignal(
  blobClient: AzureBlockBlobClientLike,
  abortSignal: AbortSignal,
): AzureBlockBlobClientLike {
  if (
    typeof blobClient.stageBlock !== 'function' &&
    typeof blobClient.commitBlockList !== 'function'
  ) {
    return blobClient
  }
  const wrapped = Object.create(blobClient) as AzureBlockBlobClientLike
  if (typeof blobClient.stageBlock === 'function') {
    const origStageBlock = blobClient.stageBlock.bind(blobClient)
    wrapped.stageBlock = (blockId, body, contentLength, options) => {
      if (abortSignal.aborted) {
        return Promise.reject(
          abortSignal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }),
        )
      }
      return origStageBlock(blockId, body, contentLength, {
        ...options,
        abortSignal: options?.abortSignal ?? abortSignal,
      })
    }
  }
  if (typeof blobClient.commitBlockList === 'function') {
    const origCommitBlockList = blobClient.commitBlockList.bind(blobClient)
    wrapped.commitBlockList = (blocks, options) => {
      if (abortSignal.aborted) {
        return Promise.reject(
          abortSignal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }),
        )
      }
      return origCommitBlockList(blocks, {
        ...options,
        abortSignal: options?.abortSignal ?? abortSignal,
      })
    }
  }
  return wrapped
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
  private readonly activeUploads = new Map<string, Set<AbortController>>()
  private clientsPromise: Promise<AzureBlobClientsBundle> | null = null

  constructor(options: AzureBlobDriverOptions) {
    const env = options.env ?? process.env
    assertEnterpriseStorageEnabled(env, AZURE_BLOB_PACKAGE_NAME)

    assertCleanRawConfig(options.config)

    const rawSettingsObj =
      options.settings && typeof options.settings === 'object'
        ? (options.settings as Record<string, unknown>)
        : null
    const effectiveAllowInternal =
      typeof rawSettingsObj?.allowInternalEndpoints === 'boolean'
        ? rawSettingsObj.allowInternalEndpoints
        : isAllowInternalStorageEndpointsEnabled(env)

    if (typeof rawSettingsObj?.connectionString === 'string' && rawSettingsObj.connectionString.trim()) {
      const preParsed = parseAzureConnectionStringInternal(rawSettingsObj.connectionString, {
        allowInternalEndpoints: effectiveAllowInternal,
      })
      if (!preParsed.ok && preParsed.errorCode === 'unsafe_endpoint') {
        throw new StorageDriverError('unsafe_endpoint', preParsed.error)
      }
    }

    const settingsInput =
      rawSettingsObj && rawSettingsObj.allowInternalEndpoints === undefined
        ? { ...rawSettingsObj, allowInternalEndpoints: effectiveAllowInternal }
        : options.settings

    const parsedSettings = azureBlobSettingsSchema.safeParse(settingsInput)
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

    if (config.container && config.container !== settings.container && options.isSuperAdmin !== true) {
      const envDefaultContainer =
        env.OM_STORAGE_AZURE_CONTAINER?.trim() || env.OM_STORAGE_AZURE_BLOB_CONTAINER?.trim()
      const mergedAllowedContainers = new Set<string>([
        ...(settings.allowedContainers ?? []),
        ...readAzureBlobAllowedContainersFromEnv(env),
        ...(envDefaultContainer ? [envDefaultContainer] : []),
      ])
      if (!mergedAllowedContainers.has(config.container)) {
        throw new StorageDriverError(
          'permission_denied',
          `Azure Blob container override "${config.container}" requires superadmin privileges or an allowlisted container in ${AZURE_BLOB_ALLOWED_CONTAINERS_ENV}.`,
        )
      }
    }

    const allowInternal =
      settings.allowInternalEndpoints ?? isAllowInternalStorageEndpointsEnabled(env)

    const auth = resolveAzureBlobAuth({
      settings,
      credentialsEnvPrefix: config.credentialsEnvPrefix,
      env,
      isSuperAdmin: options.isSuperAdmin,
    })

    assertAzureEndpointStaticallySafe(auth.endpoint, {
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

  private async assertRuntimeEndpointSafe(): Promise<void> {
    if (this.allowInternalEndpoints) return
    const shouldCheckDns =
      Boolean(this.lookupHost) ||
      (!this.containerClientFactory &&
        !isStandardAzureBlobEndpoint(this.auth.endpoint, this.auth.accountName))

    if (!shouldCheckDns) return
    await assertAzureEndpointRuntimeSafe(this.auth.endpoint, {
      allowInternal: this.allowInternalEndpoints,
      env: this.env,
      lookupHost: this.lookupHost,
    })
  }

  private async getClients(): Promise<AzureBlobClientsBundle> {
    await this.assertRuntimeEndpointSafe()
    if (!this.clientsPromise) {
      this.clientsPromise = this.initClients().catch((err) => {
        this.clientsPromise = null
        throw err
      })
    }
    return this.clientsPromise
  }

  private async initClients(): Promise<AzureBlobClientsBundle> {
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
          if (this.auth.accountKey) {
            const accountName =
              this.auth.accountName ?? extractAccountNameFromEndpoint(this.auth.endpoint)
            if (!accountName) {
              throw new StorageDriverError(
                'invalid_settings',
                'Azure Blob connection string with AccountKey requires a valid AccountName.',
              )
            }
            serviceClient = new BlobServiceClient(
              this.auth.endpoint,
              new StorageSharedKeyCredential(accountName, this.auth.accountKey),
            )
          } else if (this.auth.sasToken) {
            const cleanSas = this.auth.sasToken.startsWith('?')
              ? this.auth.sasToken
              : `?${this.auth.sasToken}`
            serviceClient = new BlobServiceClient(`${this.auth.endpoint}${cleanSas}`)
          } else {
            throw new StorageDriverError(
              'invalid_settings',
              'Azure Blob connection string must include AccountKey or SharedAccessSignature.',
            )
          }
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

  private resolveEffectiveNamespace(partitionCode?: string | null): string | undefined {
    const requested =
      typeof partitionCode === 'string' && partitionCode.trim().length > 0
        ? partitionCode.trim()
        : undefined
    if (this.defaultNamespace) {
      if (requested && requested !== this.defaultNamespace) {
        throw new StorageDriverError(
          'scope_violation',
          `Storage operation namespace "${requested}" does not match active driver namespace "${this.defaultNamespace}".`,
        )
      }
      return this.defaultNamespace
    }
    return requested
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

    const uploadController = new AbortController()
    let controllers = this.activeUploads.get(key)
    if (!controllers) {
      controllers = new Set()
      this.activeUploads.set(key, controllers)
    }
    controllers.add(uploadController)

    try {
      const { containerClient } = await this.getClients()
      if (uploadController.signal.aborted) {
        throw (
          uploadController.signal.reason ??
          Object.assign(new Error('Upload aborted'), { name: 'AbortError' })
        )
      }
      const blobClient = containerClient.getBlockBlobClient(key)
      const result = await withAbortTimeout(
        this.timeoutMs,
        uploadController.signal,
        async (abortSignal) => {
          const guardedStream = new PassThrough()
          const noopErrorListener = () => undefined
          const onSourceError = (err: Error) => {
            if (!guardedStream.destroyed) {
              guardedStream.destroy(err)
            }
          }
          const onAbort = () => {
            const abortErr =
              abortSignal.reason instanceof Error
                ? abortSignal.reason
                : Object.assign(new Error('Upload aborted'), { name: 'AbortError' })
            payload.stream.unpipe(guardedStream)
            if (!guardedStream.destroyed) {
              guardedStream.destroy(abortErr)
            }
            if (!payload.stream.destroyed) {
              payload.stream.destroy()
            }
          }
          guardedStream.on('error', noopErrorListener)
          payload.stream.on('error', onSourceError)
          abortSignal.addEventListener('abort', onAbort, { once: true })
          payload.stream.pipe(guardedStream)

          const uploadClient = wrapBlockBlobClientWithAbortSignal(blobClient, abortSignal)
          try {
            return await uploadClient.uploadStream(
              guardedStream,
              this.uploadBufferSizeBytes,
              this.uploadMaxConcurrency,
              {
                conditions: { ifNoneMatch: '*' },
                ...(payload.contentType
                  ? { blobHTTPHeaders: { blobContentType: payload.contentType } }
                  : {}),
                abortSignal,
              },
            )
          } finally {
            abortSignal.removeEventListener('abort', onAbort)
            payload.stream.off('error', onSourceError)
            payload.stream.unpipe(guardedStream)
            if (!guardedStream.destroyed) {
              guardedStream.destroy()
            }
            guardedStream.off('error', noopErrorListener)
          }
        },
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
    } finally {
      controllers.delete(uploadController)
      if (controllers.size === 0) {
        this.activeUploads.delete(key)
      }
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

    const { containerClient } = await this.getClients()
    const blobClient = containerClient.getBlockBlobClient(key)
    try {
      return await withAbortTimeout(this.timeoutMs, undefined, async (abortSignal) => {
        if (typeof blobClient.download === 'function') {
          const dl = await blobClient.download(0, undefined, { abortSignal })
          if (dl.readableStreamBody) {
            const buffer = await asyncIterableToBuffer(dl.readableStreamBody, abortSignal)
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

  private async readStreamInternal(
    effectiveNamespace: string | undefined,
    storagePath: string,
    externalSignal?: AbortSignal,
  ): Promise<Readable> {
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })

    const { containerClient } = await this.getClients()
    const blobClient = containerClient.getBlockBlobClient(key)

    if (typeof blobClient.download === 'function') {
      if (externalSignal?.aborted) {
        throw classifyAzureError(
          externalSignal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }),
          'download_failed',
          this.activeSecrets,
        )
      }
      const controller = new AbortController()
      const onExternalAbort = () => {
        controller.abort(
          externalSignal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }),
        )
      }
      if (externalSignal) {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
      const timer = setTimeout(() => {
        controller.abort(
          Object.assign(new Error(`Timed out after ${this.timeoutMs}ms`), { name: 'TimeoutError' }),
        )
      }, this.timeoutMs)
      if (typeof timer.unref === 'function') {
        timer.unref()
      }

      const cleanupController = () => {
        clearTimeout(timer)
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort)
        }
      }

      let dl: {
        readonly readableStreamBody?: NodeJS.ReadableStream | AsyncIterable<Uint8Array> | null
        readonly contentType?: string
      }
      try {
        let rejectAbort: ((reason: unknown) => void) | undefined
        const abortPromise = new Promise<never>((_resolve, reject) => {
          rejectAbort = reject
        })
        abortPromise.catch(() => undefined)
        const onDownloadAbort = () => {
          rejectAbort?.(
            controller.signal.reason ??
              Object.assign(new Error(`Timed out after ${this.timeoutMs}ms`), {
                name: 'TimeoutError',
              }),
          )
        }
        if (controller.signal.aborted) {
          onDownloadAbort()
        } else {
          controller.signal.addEventListener('abort', onDownloadAbort, { once: true })
        }
        try {
          const dlPromise = Promise.resolve().then(() =>
            blobClient.download!(0, undefined, { abortSignal: controller.signal }),
          )
          dlPromise
            .then((lateDl) => {
              if (controller.signal.aborted && lateDl?.readableStreamBody) {
                const destroyable = lateDl.readableStreamBody as { destroy?: () => void }
                if (typeof destroyable.destroy === 'function') {
                  destroyable.destroy()
                }
              }
            })
            .catch(() => undefined)
          dl = await Promise.race([dlPromise, abortPromise])
        } finally {
          controller.signal.removeEventListener('abort', onDownloadAbort)
        }

        if (!dl.readableStreamBody) {
          throw new StorageDriverError(
            'download_failed',
            'Azure Blob download response did not include a readable stream.',
          )
        }
      } catch (error) {
        cleanupController()
        throw classifyAzureError(error, 'download_failed', this.activeSecrets)
      }

      const source: Readable =
        dl.readableStreamBody instanceof Readable
          ? dl.readableStreamBody
          : Readable.from(dl.readableStreamBody as AsyncIterable<Uint8Array>)
      const out = new PassThrough()
      let settled = false

      const finish = () => {
        if (settled) return
        settled = true
        cleanupController()
        controller.signal.removeEventListener('abort', onStreamAbort)
      }

      const onStreamAbort = () => {
        const mapped = classifyAzureError(
          controller.signal.reason ??
            Object.assign(new Error(`Timed out after ${this.timeoutMs}ms`), {
              name: 'TimeoutError',
            }),
          'download_failed',
          this.activeSecrets,
        )
        finish()
        source.unpipe(out)
        if (!source.destroyed) source.destroy()
        if (!out.destroyed) out.destroy(mapped)
      }

      controller.signal.addEventListener('abort', onStreamAbort, { once: true })
      source.on('error', (err) => {
        finish()
        source.unpipe(out)
        const mapped = classifyAzureError(err, 'download_failed', this.activeSecrets)
        if (!out.destroyed) out.destroy(mapped)
      })
      out.on('end', finish)
      out.on('close', () => {
        const wasSettled = settled
        finish()
        if (!wasSettled && !controller.signal.aborted) {
          controller.abort(
            Object.assign(new Error('Stream closed by consumer'), { name: 'AbortError' }),
          )
        }
        source.unpipe(out)
        if (!source.destroyed) source.destroy()
      })

      if (controller.signal.aborted) {
        onStreamAbort()
      } else {
        source.pipe(out)
      }
      return out
    }

    if (typeof blobClient.downloadToBuffer === 'function') {
      try {
        const buffer = await withAbortTimeout(this.timeoutMs, externalSignal, (abortSignal) =>
          blobClient.downloadToBuffer!(0, undefined, { abortSignal }),
        )
        const out = new PassThrough()
        out.end(buffer)
        return out
      } catch (error) {
        throw classifyAzureError(error, 'download_failed', this.activeSecrets)
      }
    }

    throw new StorageDriverError('download_failed', 'Azure Blob client does not support download.')
  }

  async readStream(partitionCode: string, storagePath: string): Promise<Readable> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    return this.readStreamInternal(effectiveNamespace, storagePath)
  }

  async toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    try {
      return await withAbortTimeout(this.timeoutMs, undefined, async (abortSignal) => {
        const stream = await this.readStreamInternal(effectiveNamespace, storagePath, abortSignal)
        try {
          return await toLocalPathFromStream(stream, storagePath, {
            prefix: 'om-azure-',
            signal: abortSignal,
          })
        } catch (error) {
          if (!stream.destroyed) {
            stream.destroy()
          }
          throw error
        }
      })
    } catch (error) {
      throw classifyAzureError(error, 'download_failed', this.activeSecrets)
    }
  }

  async delete(partitionCode: string, storagePath: string): Promise<void> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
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
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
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
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })

    const pending = this.activeUploads.get(key)
    if (pending) {
      const abortReason = Object.assign(new Error('Pending upload aborted'), { name: 'AbortError' })
      for (const controller of pending) {
        controller.abort(abortReason)
      }
    }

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

  async close(): Promise<void> {
    const abortReason = Object.assign(new Error('Storage driver closed'), { name: 'AbortError' })
    for (const controllers of this.activeUploads.values()) {
      for (const controller of controllers) {
        controller.abort(abortReason)
      }
    }
    this.activeUploads.clear()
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
    const maxKeys =
      typeof input.maxKeys === 'number' && Number.isFinite(input.maxKeys) && input.maxKeys > 0
        ? Math.min(Math.floor(input.maxKeys), 5000)
        : 1000

    try {
      const { containerClient } = await this.getClients()
      return await withAbortTimeout(this.timeoutMs, undefined, async (abortSignal) => {
        const iterable = containerClient.listBlobsFlat({ prefix: scopedPrefix, abortSignal })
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
            if (abortSignal.aborted) {
              throw (
                abortSignal.reason ??
                Object.assign(new Error('Aborted'), { name: 'AbortError' })
              )
            }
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
          namespace: effectiveNamespace,
        })

        return {
          files,
          truncated,
          ...(nextContinuationToken ? { nextContinuationToken } : {}),
        }
      })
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
    const effectiveNamespace = this.resolveEffectiveNamespace()
    const key = assertStorageKeyScoped(input.storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      namespace: effectiveNamespace,
    })

    const expiresInSeconds = input.expiresInSeconds ?? DEFAULT_AZURE_SIGNED_URL_EXPIRES_SECONDS
    if (
      typeof expiresInSeconds !== 'number' ||
      !Number.isFinite(expiresInSeconds) ||
      expiresInSeconds < 1 ||
      expiresInSeconds > MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS
    ) {
      throw new StorageDriverError(
        'invalid_config',
        `Azure Blob signed URL expiresInSeconds must be between 1 and ${MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS}.`,
      )
    }

    const nowMs = Date.now()
    const effectiveExpiresSeconds = Math.floor(expiresInSeconds)
    const expiresOn = new Date(nowMs + effectiveExpiresSeconds * 1000)
    const maxBackdateMs = Math.max(
      0,
      MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS * 1000 - effectiveExpiresSeconds * 1000,
    )
    const startsOn = new Date(nowMs - Math.min(60_000, maxBackdateMs))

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
      const protocol =
        this.allowInternalEndpoints && this.auth.endpoint.startsWith('http://')
          ? SASProtocol.HttpsAndHttp
          : SASProtocol.Https

      const sasValues = {
        containerName: this.container,
        blobName: key,
        permissions,
        startsOn,
        expiresOn,
        protocol,
        ...(input.operation === 'download' && input.contentType
          ? { contentType: input.contentType }
          : {}),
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
    const allowInternal = context.settings.allowInternalEndpoints === true

    let candidateEndpoint: string | null = null
    if (context.settings.connectionString) {
      const parsed = parseAzureConnectionStringInternal(context.settings.connectionString, {
        allowInternalEndpoints: allowInternal,
      })
      if (!parsed.ok) {
        if (parsed.errorCode === 'unsafe_endpoint') {
          throw new StorageDriverError('unsafe_endpoint', parsed.error)
        }
        return false
      }
      if (!allowInternal && parsed.defaultEndpointsProtocol === 'http') {
        throw new StorageDriverError(
          'unsafe_endpoint',
          'DefaultEndpointsProtocol=http is not allowed unless OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true.',
        )
      }
      candidateEndpoint = parsed.blobEndpoint
    } else if (context.settings.endpoint) {
      candidateEndpoint = context.settings.endpoint
    } else if (context.settings.accountName) {
      candidateEndpoint = `https://${context.settings.accountName.toLowerCase()}${DEFAULT_AZURE_BLOB_HOST_SUFFIX}`
    }

    if (candidateEndpoint) {
      // Propagate StorageDriverError('unsafe_endpoint') directly so resolveStorageProvider
      // surfaces `unsafe_endpoint` while sync validator bridges catch it as `false`.
      assertAzureEndpointStaticallySafe(candidateEndpoint, {
        allowInternal,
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
      isSuperAdmin: host.isSuperAdmin === true,
    })
  },
})

export default azureBlobStorageDriver
