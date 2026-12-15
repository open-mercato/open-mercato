import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { StorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'

export const ENTERPRISE_MODULES_ENV = 'OM_ENABLE_ENTERPRISE_MODULES' as const

const ENV_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/

export function isEnterpriseStorageEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return parseBooleanWithDefault(env[ENTERPRISE_MODULES_ENV], false) === true
}

/**
 * Fail-closed runtime edition gate enforced inside every Enterprise storage
 * driver package in addition to `storage-host`.
 */
export function assertEnterpriseStorageEnabled(
  env: Record<string, string | undefined> = process.env,
  packageName?: string,
): void {
  if (isEnterpriseStorageEnabled(env)) return
  const subject = packageName?.trim()
    ? `Enterprise storage provider "${packageName.trim()}"`
    : 'Enterprise storage providers'
  throw new StorageDriverError(
    'edition_unavailable',
    `${subject} requires ${ENTERPRISE_MODULES_ENV}=true.`,
    { missing: [ENTERPRISE_MODULES_ENV] },
  )
}

/**
 * Parses a comma-separated allowlist of credential environment variable prefixes
 * (for example `OM_STORAGE_R2_ALLOWED_CREDENTIAL_PREFIXES`).
 */
export function parseAllowedCredentialPrefixes(raw: string | null | undefined): string[] {
  if (!raw || typeof raw !== 'string') return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    if (!ENV_PREFIX_PATTERN.test(trimmed)) {
      throw new StorageDriverError(
        'invalid_settings',
        `Invalid credentials environment prefix "${trimmed}" in allowlist.`,
      )
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      result.push(trimmed)
    }
  }
  return result
}

export interface AssertCredentialsEnvPrefixOptions {
  readonly allowedPrefixes?: readonly string[]
  readonly isSuperAdmin?: boolean
  readonly providerName?: string
}

/**
 * Validates a caller/partition `credentialsEnvPrefix` against syntax rules and
 * the Enterprise superadmin / operator allowlist policy.
 */
export function assertCredentialsEnvPrefixAllowed(
  prefix: string | null | undefined,
  options: AssertCredentialsEnvPrefixOptions = {},
): string | undefined {
  if (prefix == null) return undefined
  const trimmed = prefix.trim()
  if (!trimmed) return undefined
  if (!ENV_PREFIX_PATTERN.test(trimmed)) {
    throw new StorageDriverError(
      'invalid_config',
      'Invalid credentialsEnvPrefix format. Expected uppercase letters, digits, and underscores.',
    )
  }
  if (options.isSuperAdmin === true) {
    return trimmed
  }
  const allowlist = options.allowedPrefixes ?? []
  if (!allowlist.includes(trimmed)) {
    const providerLabel = options.providerName ? ` for ${options.providerName}` : ''
    throw new StorageDriverError(
      'permission_denied',
      `credentialsEnvPrefix "${trimmed}" is not allowlisted${providerLabel}.`,
    )
  }
  return trimmed
}
