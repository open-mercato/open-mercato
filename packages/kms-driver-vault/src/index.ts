import {
  DEFAULT_VAULT_MOUNT_PATH,
  DEFAULT_VAULT_RECOVERY_COOLDOWN_MS,
  DEFAULT_VAULT_REQUEST_TIMEOUT_MS,
  VaultKmsClient,
  normalizeVaultSetting,
  parseVaultDekCacheTtlMs,
  trimTrailingSlashes,
  type VaultKmsLogger,
  type VaultTenantDek,
} from './client'

export {
  VaultKmsClient,
  VaultKmsError,
  type VaultKmsClientOptions,
  type VaultKmsErrorCode,
  type VaultKmsLogger,
  type VaultPreflightCheck,
  type VaultPreflightResult,
  type VaultTenantDek,
} from './client'

export const VAULT_KMS_DRIVER_ID = 'open-mercato/vault'

export type VaultKmsDriverSettings = {
  vaultAddr: string
  vaultToken: string
  vaultTokenFile?: string
  mountPath: string
  requestTimeoutMs: number
  recoveryCooldownMs: number
  dekCacheTtlMs?: number
}

type SettingsIssue = { path: string[]; code: string }
type SettingsParseResult =
  | { success: true; data: VaultKmsDriverSettings }
  | { success: false; error: { issues: SettingsIssue[] } }

const KNOWN_KEYS = new Set(['vaultAddr', 'vaultToken', 'vaultTokenFile', 'mountPath', 'requestTimeoutMs', 'recoveryCooldownMs', 'dekCacheTtlMs'])

function readDuration(input: Record<string, unknown>, key: string, fallback: number, issues: SettingsIssue[]): number {
  const raw = input[key]
  if (raw === undefined || raw === null || raw === '') return fallback
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : Number.NaN
  if (!Number.isFinite(parsed) || parsed <= 0) {
    issues.push({ path: [key], code: 'invalid_duration' })
    return fallback
  }
  return Math.floor(parsed)
}

function isValidHttpUrl(value: string): boolean {
  if (/\s/.test(value)) return false
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
  } catch {
    return false
  }
}

function readRequiredString(input: Record<string, unknown>, key: string, issues: SettingsIssue[]): string {
  const raw = input[key]
  if (raw !== undefined && typeof raw !== 'string') {
    issues.push({ path: [key], code: 'invalid_type' })
    return ''
  }
  const value = normalizeVaultSetting(raw)
  if (!value) issues.push({ path: [key], code: 'required' })
  return value
}

/**
 * Strict settings parser (structurally compatible with a Zod schema's `safeParse`). Duration fields
 * accept numeric environment strings; omitted values use the legacy defaults. Issues carry field
 * paths and codes only, never the rejected values.
 */
export const vaultKmsDriverSettingsSchema = {
  safeParse(input: unknown): SettingsParseResult {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { success: false, error: { issues: [{ path: [], code: 'invalid_type' }] } }
    }
    const record = input as Record<string, unknown>
    const issues: SettingsIssue[] = []
    for (const key of Object.keys(record)) {
      if (!KNOWN_KEYS.has(key)) issues.push({ path: [key], code: 'unrecognized_key' })
    }
    const rawVaultAddr = readRequiredString(record, 'vaultAddr', issues)
    if (rawVaultAddr && !isValidHttpUrl(rawVaultAddr)) issues.push({ path: ['vaultAddr'], code: 'invalid_url' })
    const vaultAddr = rawVaultAddr ? trimTrailingSlashes(rawVaultAddr) : rawVaultAddr
    const rawTokenFile = record.vaultTokenFile
    if (rawTokenFile !== undefined && typeof rawTokenFile !== 'string') issues.push({ path: ['vaultTokenFile'], code: 'invalid_type' })
    const vaultTokenFile = typeof rawTokenFile === 'string' ? normalizeVaultSetting(rawTokenFile) : ''
    const vaultToken = vaultTokenFile ? '' : readRequiredString(record, 'vaultToken', issues)
    const rawMount = record.mountPath
    if (rawMount !== undefined && typeof rawMount !== 'string') issues.push({ path: ['mountPath'], code: 'invalid_type' })
    const mountPath = (typeof rawMount === 'string' ? normalizeVaultSetting(rawMount) : '') || DEFAULT_VAULT_MOUNT_PATH
    const requestTimeoutMs = readDuration(record, 'requestTimeoutMs', DEFAULT_VAULT_REQUEST_TIMEOUT_MS, issues)
    const recoveryCooldownMs = readDuration(record, 'recoveryCooldownMs', DEFAULT_VAULT_RECOVERY_COOLDOWN_MS, issues)
    const dekCacheTtlMs = parseVaultDekCacheTtlMs(record.dekCacheTtlMs)
    if (dekCacheTtlMs === null) issues.push({ path: ['dekCacheTtlMs'], code: 'invalid_duration' })
    if (dekCacheTtlMs === null || issues.length > 0) return { success: false, error: { issues } }
    return { success: true, data: { vaultAddr, vaultToken, ...(vaultTokenFile ? { vaultTokenFile } : {}), mountPath, requestTimeoutMs, recoveryCooldownMs, ...(dekCacheTtlMs === undefined ? {} : { dekCacheTtlMs }) } }
  },
}

type DriverHost = { signal: AbortSignal; deadlineMs: number; logger: VaultKmsLogger; debug: boolean }

type DriverService = {
  isHealthy(): boolean
  getTenantDek(tenantId: string): Promise<VaultTenantDek | null>
  createTenantDek(tenantId: string): Promise<VaultTenantDek | null>
  getCachedTenantDek(tenantId: string): VaultTenantDek | null
  invalidateDek(tenantId: string): void
}

/**
 * KMS driver descriptor for `OM_KMS_DRIVER=open-mercato/vault` (contract version 1). Structurally
 * matches `KmsDriverDefinition` from `@open-mercato/shared/lib/encryption/kms-driver`, declared
 * without importing the host so this package stays dependency-free. Explicit selection uses the
 * strict client: a missing key is `null` only on HTTP 404, every other failure throws.
 */
export const kmsDriver = Object.freeze({
  contractVersion: 1 as const,
  id: VAULT_KMS_DRIVER_ID,
  edition: 'oss' as const,
  settingsSchema: vaultKmsDriverSettingsSchema,
  create(settings: VaultKmsDriverSettings, host: DriverHost) {
    const client = new VaultKmsClient({
      ...settings,
      strict: true,
      redactSensitiveLogs: true,
      logger: host.logger,
      debug: host.debug,
    })
    const service: DriverService = client
    return {
      service,
      probe: ({ signal }: { signal: AbortSignal }) => client.probe(signal),
      close: () => client.close(),
    }
  },
})
