import {
  DEFAULT_OPENBAO_DEK_TTL_MS,
  DEFAULT_OPENBAO_KV_MOUNT,
  DEFAULT_OPENBAO_KV_PREFIX,
  DEFAULT_OPENBAO_MAX_RETRIES,
  DEFAULT_OPENBAO_REQUEST_TIMEOUT_MS,
  DEFAULT_OPENBAO_TRANSIT_MOUNT,
  OpenBaoKmsClient,
  normalizeOpenBaoSetting,
  trimSlashes,
  trimTrailingSlashes,
  type OpenBaoKmsLogger,
  type OpenBaoTenantDek,
} from './client'

export {
  DEFAULT_OPENBAO_DEK_MAX_ENTRIES,
  DEFAULT_OPENBAO_DEK_TTL_MS,
  DEFAULT_OPENBAO_KV_MOUNT,
  DEFAULT_OPENBAO_KV_PREFIX,
  DEFAULT_OPENBAO_MAX_RETRIES,
  DEFAULT_OPENBAO_REQUEST_TIMEOUT_MS,
  DEFAULT_OPENBAO_TRANSIT_MOUNT,
  OPENBAO_ENVELOPE_FORMAT,
  OpenBaoKmsClient,
  OpenBaoKmsError,
  buildOpenBaoScopeContext,
  normalizeOpenBaoSetting,
  type OpenBaoKmsClientOptions,
  type OpenBaoKmsErrorCode,
  type OpenBaoKmsLogger,
  type OpenBaoScopeContext,
  type OpenBaoTenantDek,
} from './client'

export const OPENBAO_KMS_DRIVER_ID = 'open-mercato/openbao'

export type OpenBaoKmsDriverSettings = {
  openBaoAddr: string
  openBaoToken?: string
  openBaoTokenFile?: string
  openBaoNamespace?: string
  deploymentNamespace: string
  transitMount: string
  transitKeyName: string
  kvMount: string
  kvPrefix: string
  requestTimeoutMs: number
  maxRetries: number
  ttlMs: number
  allowInsecureHttp: boolean
}

type SettingsIssue = { path: string[]; code: string }
type SettingsParseResult =
  | { success: true; data: OpenBaoKmsDriverSettings }
  | { success: false; error: { issues: SettingsIssue[] } }

const KNOWN_KEYS = new Set([
  'openBaoAddr',
  'openBaoToken',
  'openBaoTokenFile',
  'openBaoNamespace',
  'deploymentNamespace',
  'transitMount',
  'transitKeyName',
  'kvMount',
  'kvPrefix',
  'requestTimeoutMs',
  'maxRetries',
  'ttlMs',
  'allowInsecureHttp',
])

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]'
}

function readOptionalBoolean(input: Record<string, unknown>, key: string, fallback: boolean, issues: SettingsIssue[]): boolean {
  const raw = input[key]
  if (raw === undefined || raw === null || raw === '') return fallback
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  }
  issues.push({ path: [key], code: 'invalid_boolean' })
  return fallback
}

function readNonNegativeInt(
  input: Record<string, unknown>,
  key: string,
  fallback: number,
  options: { min: number; max: number },
  issues: SettingsIssue[],
): number {
  const raw = input[key]
  if (raw === undefined || raw === null || raw === '') return fallback
  const parsed = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && /^\d+$/.test(raw.trim())
      ? Number.parseInt(raw.trim(), 10)
      : Number.NaN
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < options.min || parsed > options.max) {
    issues.push({ path: [key], code: 'invalid_integer' })
    return fallback
  }
  return parsed
}

function readOptionalString(input: Record<string, unknown>, key: string, issues: SettingsIssue[]): string | undefined {
  const raw = input[key]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') {
    issues.push({ path: [key], code: 'invalid_type' })
    return undefined
  }
  const normalized = normalizeOpenBaoSetting(raw)
  return normalized || undefined
}

function readRequiredString(input: Record<string, unknown>, key: string, issues: SettingsIssue[]): string {
  const value = readOptionalString(input, key, issues)
  if (!value) {
    issues.push({ path: [key], code: 'required' })
    return ''
  }
  return value
}

/**
 * Strict settings schema for `OM_KMS_DRIVER=open-mercato/openbao`.
 * Enforces HTTPS for non-loopback addresses unless `allowInsecureHttp` is explicitly true.
 * Never echoes raw setting values in validation issues.
 */
export const openBaoKmsDriverSettingsSchema = {
  safeParse(input: unknown): SettingsParseResult {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { success: false, error: { issues: [{ path: [], code: 'invalid_type' }] } }
    }
    const record = input as Record<string, unknown>
    const issues: SettingsIssue[] = []
    for (const key of Object.keys(record)) {
      if (!KNOWN_KEYS.has(key)) issues.push({ path: [key], code: 'unrecognized_key' })
    }

    const allowInsecureHttp = readOptionalBoolean(record, 'allowInsecureHttp', false, issues)
    const rawAddr = readRequiredString(record, 'openBaoAddr', issues)
    let openBaoAddr = ''
    if (rawAddr) {
      if (/\s/.test(rawAddr)) {
        issues.push({ path: ['openBaoAddr'], code: 'invalid_url' })
      } else {
        try {
          const parsed = new URL(rawAddr)
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            issues.push({ path: ['openBaoAddr'], code: 'invalid_url' })
          } else if (parsed.protocol === 'http:' && !allowInsecureHttp && !isLoopbackHost(parsed.hostname)) {
            issues.push({ path: ['openBaoAddr'], code: 'https_required' })
          } else {
            openBaoAddr = trimTrailingSlashes(rawAddr)
          }
        } catch {
          issues.push({ path: ['openBaoAddr'], code: 'invalid_url' })
        }
      }
    }

    const openBaoToken = readOptionalString(record, 'openBaoToken', issues)
    const openBaoTokenFile = readOptionalString(record, 'openBaoTokenFile', issues)
    if (!openBaoToken && !openBaoTokenFile) {
      issues.push({ path: ['openBaoToken'], code: 'required' })
    }
    if (openBaoToken && openBaoTokenFile) {
      issues.push({ path: ['openBaoTokenFile'], code: 'mutually_exclusive' })
    }

    const openBaoNamespace = readOptionalString(record, 'openBaoNamespace', issues)
    const deploymentNamespace = readRequiredString(record, 'deploymentNamespace', issues)
    if (deploymentNamespace && !IDENTIFIER_PATTERN.test(deploymentNamespace)) {
      issues.push({ path: ['deploymentNamespace'], code: 'invalid_identifier' })
    }

    const transitMount = trimSlashes(readOptionalString(record, 'transitMount', issues) ?? DEFAULT_OPENBAO_TRANSIT_MOUNT)
    if (!PATH_PATTERN.test(transitMount) || transitMount.includes('..')) {
      issues.push({ path: ['transitMount'], code: 'invalid_path' })
    }

    const transitKeyName = readRequiredString(record, 'transitKeyName', issues)
    if (transitKeyName && !IDENTIFIER_PATTERN.test(transitKeyName)) {
      issues.push({ path: ['transitKeyName'], code: 'invalid_identifier' })
    }

    const kvMount = trimSlashes(readOptionalString(record, 'kvMount', issues) ?? DEFAULT_OPENBAO_KV_MOUNT)
    if (!PATH_PATTERN.test(kvMount) || kvMount.includes('..')) {
      issues.push({ path: ['kvMount'], code: 'invalid_path' })
    }

    const kvPrefix = trimSlashes(readOptionalString(record, 'kvPrefix', issues) ?? DEFAULT_OPENBAO_KV_PREFIX)
    if (kvPrefix && (!PATH_PATTERN.test(kvPrefix) || kvPrefix.includes('..'))) {
      issues.push({ path: ['kvPrefix'], code: 'invalid_path' })
    }

    const requestTimeoutMs = readNonNegativeInt(
      record,
      'requestTimeoutMs',
      DEFAULT_OPENBAO_REQUEST_TIMEOUT_MS,
      { min: 100, max: 60_000 },
      issues,
    )
    const maxRetries = readNonNegativeInt(
      record,
      'maxRetries',
      DEFAULT_OPENBAO_MAX_RETRIES,
      { min: 0, max: 5 },
      issues,
    )
    const ttlMs = readNonNegativeInt(
      record,
      'ttlMs',
      DEFAULT_OPENBAO_DEK_TTL_MS,
      { min: 0, max: 24 * 60 * 60 * 1000 },
      issues,
    )

    if (issues.length > 0) return { success: false, error: { issues } }
    return {
      success: true,
      data: {
        openBaoAddr,
        ...(openBaoToken ? { openBaoToken } : {}),
        ...(openBaoTokenFile ? { openBaoTokenFile } : {}),
        ...(openBaoNamespace ? { openBaoNamespace } : {}),
        deploymentNamespace,
        transitMount,
        transitKeyName,
        kvMount,
        kvPrefix,
        requestTimeoutMs,
        maxRetries,
        ttlMs,
        allowInsecureHttp,
      },
    }
  },
}

type DriverHost = { signal: AbortSignal; deadlineMs: number; logger: OpenBaoKmsLogger; debug: boolean }

type DriverService = {
  isHealthy(): boolean
  getTenantDek(tenantId: string): Promise<OpenBaoTenantDek | null>
  createTenantDek(tenantId: string): Promise<OpenBaoTenantDek | null>
  provisionNewScopeDek(keyId: string): Promise<OpenBaoTenantDek>
  readonly scopeProvisioningIdentity: string
  getCachedTenantDek(tenantId: string): OpenBaoTenantDek | null
  invalidateDek(tenantId: string): void
}

/**
 * Opt-in OpenBao KMS driver (`OM_KMS_DRIVER=open-mercato/openbao`, contract version 1, OSS).
 * Wraps each 32-byte scoped DEK with a pre-provisioned OpenBao Transit AES-256-GCM key using
 * authenticated versioned scope context (`associated_data`) and stores only wrapped ciphertext in
 * OpenBao KV v2 using create-only CAS (`cas: 0`).
 */
export const kmsDriver = Object.freeze({
  contractVersion: 1 as const,
  id: OPENBAO_KMS_DRIVER_ID,
  edition: 'oss' as const,
  settingsSchema: openBaoKmsDriverSettingsSchema,
  create(settings: OpenBaoKmsDriverSettings, host: DriverHost): {
    service: DriverService
    probe(options: { signal: AbortSignal; deadlineMs: number }): Promise<void>
    close(): void
  } {
    const client = new OpenBaoKmsClient({
      ...settings,
      logger: host.logger,
      debug: host.debug,
    })
    return {
      service: client,
      probe: (options) => client.probe(options),
      close: () => client.close(),
    }
  },
})
