import crypto from 'node:crypto'
import { parseBooleanToken } from '../boolean'
import { createLogger } from '../logger'
import { readSecretEnv } from '../env/secretEnv'

const logger = createLogger('shared').child({ component: 'encryption-key-policy' })

const MIN_SECRET_BYTES = 32
const MIN_DISTINCT_CHARACTERS = 8
const FORMS_MASTER_KEY_BYTES = 32
const VAULT_DRIVER_ID = 'open-mercato/vault'

export const PUBLISHED_KEY_RUNBOOK_URL =
  'https://docs.openmercato.com/user-guide/encryption#replace-a-published-key'

/**
 * SHA-256 hex digests of tenant encryption secrets published in this repository.
 * Source never carries the literal secrets; refusal probes live only in tests.
 */
export const PUBLISHED_TENANT_KEY_DIGESTS: ReadonlySet<string> = new Set([
  'c7eabc7b8d9e7cd03f1bf71364dfdd871518a68c0b9b684c14f4ece5fd7a0e3e',
  '98ad4a4afedee55ac36b52033d320ea341406e01aa28a3604dba7f30d47a294a',
  '1ddaf04dcf69200b4e44e3b35a04e558ea833f3fbdcea75270196a32b2269472',
  '68fe65529a84f01100e5ed78ea304e3020b8b19b50545aac49c54652baf61b76',
  '1b64067151000c77316ca44dfee4ea09e195f3d2956a42ff745035db351dd639',
  'b8edced4f85915bb81fa4550efbdce754d1b39cd049af926b797eb85404bd33e',
  '0fa16ead8dc970c2b4b74dd435cae66b3d210f2e562ee401ce9fcca2770bbd43',
])

/**
 * SHA-256 hex digests of the decoded 32-byte forms master keys published in this repository.
 * Hashing the decoded bytes ensures hex and base64 spellings match identically.
 */
export const PUBLISHED_FORMS_MASTER_KEY_DIGESTS: ReadonlySet<string> = new Set([
  'c375c793d6cfcfbb77d3c35be39c8484af1eb95f996126c2d6d7c3d38c1ae664',
  'fa4c960afa25c2d222b2e1f499fed43e235ca035c500f159281dcc7449134c9e',
])

export type TenantEncryptionSecretStatus = 'published' | 'weak' | 'unset' | 'ok'

export type PublishedEncryptionKeyErrorCode =
  | 'published_tenant_key'
  | 'published_forms_master_key'
  | 'weak_tenant_key'

export type PublishedEncryptionKeyEnvName =
  | 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY'
  | 'TENANT_DATA_ENCRYPTION_KEY'
  | 'FORMS_ENCRYPTION_MASTER_KEY'

type TenantSecretEnvName =
  | 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY'
  | 'TENANT_DATA_ENCRYPTION_KEY'

const PUBLISHED_ENCRYPTION_KEY_ERROR_BRAND = Symbol.for(
  '@open-mercato/shared/encryption/PublishedEncryptionKeyError',
)
const KEY_POLICY_LOGGED_KEYS = Symbol.for(
  '@open-mercato/shared/encryption/key-policy-logged-keys',
)

function normalizeEnv(value: string | undefined): string {
  if (!value) return ''
  return value.trim().replace(/(?:^['"]|['"]$)/g, '')
}

function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function isTenantEncryptionEnabledInEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = env.TENANT_DATA_ENCRYPTION
  if (raw === undefined) return true
  const trimmed = raw.trim()
  if (!trimmed) return true
  const parsed = parseBooleanToken(trimmed)
  return parsed === null ? true : parsed
}

function resolveEffectiveTenantSecret(
  env: NodeJS.ProcessEnv,
): { secret: string; envName: TenantSecretEnvName } | null {
  const candidates: ReadonlyArray<{ value: string | undefined; envName: TenantSecretEnvName }> = [
    { value: readSecretEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY', env), envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' },
    { value: readSecretEnv('TENANT_DATA_ENCRYPTION_KEY', env), envName: 'TENANT_DATA_ENCRYPTION_KEY' },
  ]
  for (const candidate of candidates) {
    const normalized = normalizeEnv(candidate.value)
    if (normalized) {
      return { secret: normalized, envName: candidate.envName }
    }
  }
  return null
}

function hasConfiguredRemoteKms(env: NodeJS.ProcessEnv): boolean {
  const selectedDriver = normalizeEnv(env.OM_KMS_DRIVER)
  if (selectedDriver && selectedDriver !== VAULT_DRIVER_ID) {
    return true
  }
  const hasVaultAddr = Boolean(normalizeEnv(env.VAULT_ADDR))
  const hasVaultToken = Boolean(normalizeEnv(env.VAULT_TOKEN_FILE) || normalizeEnv(env.VAULT_TOKEN))
  return hasVaultAddr && hasVaultToken
}

function decodeFormsMasterKey(encoded: string): Buffer | null {
  if (/^[0-9a-fA-F]+$/.test(encoded) && encoded.length % 2 === 0) {
    const hex = Buffer.from(encoded, 'hex')
    if (hex.length === encoded.length / 2) return hex
  }
  if (/^[A-Za-z0-9+/=_-]+$/.test(encoded)) {
    const base64 = Buffer.from(encoded, 'base64')
    if (base64.length > 0) return base64
  }
  return null
}

function formatPublishedKeyMessage(envName: PublishedEncryptionKeyEnvName): string {
  return (
    `${envName} is set to a key published in the Open Mercato repository. `
    + `Follow ${PUBLISHED_KEY_RUNBOOK_URL} to migrate safely; do not generate a new key over existing data.`
  )
}

function formatPublishedKeyEscapeMessage(envName: PublishedEncryptionKeyEnvName): string {
  return (
    `OM_ALLOW_PUBLISHED_DEV_KEY is set in production and allowing ${envName} `
    + `even though its value is published in the Open Mercato repository. `
    + `Follow ${PUBLISHED_KEY_RUNBOOK_URL} to migrate safely; do not generate a new key over existing data.`
  )
}

function formatWeakTenantKeyMessage(envName: TenantSecretEnvName): string {
  return (
    `${envName} is weak: supply a unique high-entropy secret. `
    + `Follow ${PUBLISHED_KEY_RUNBOOK_URL} before rotating; `
    + `do not generate a new key over existing data.`
  )
}

function getLoggedKeys(): Set<string> {
  const state = globalThis as typeof globalThis & { [KEY_POLICY_LOGGED_KEYS]?: Set<string> }
  state[KEY_POLICY_LOGGED_KEYS] ??= new Set<string>()
  return state[KEY_POLICY_LOGGED_KEYS]
}

function logOnce(level: 'warn' | 'error', key: string, message: string): void {
  const logged = getLoggedKeys()
  if (logged.has(key)) return
  logged.add(key)
  logger[level](message)
}

export class PublishedEncryptionKeyError extends Error {
  readonly [PUBLISHED_ENCRYPTION_KEY_ERROR_BRAND] = true as const
  readonly code: PublishedEncryptionKeyErrorCode
  readonly envName: PublishedEncryptionKeyEnvName

  constructor(
    code: PublishedEncryptionKeyErrorCode,
    envName: PublishedEncryptionKeyEnvName,
    message?: string,
  ) {
    const defaultMessage = code === 'weak_tenant_key' && (envName === 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' || envName === 'TENANT_DATA_ENCRYPTION_KEY')
      ? formatWeakTenantKeyMessage(envName)
      : formatPublishedKeyMessage(envName)
    super(message ?? defaultMessage)
    this.name = 'PublishedEncryptionKeyError'
    this.code = code
    this.envName = envName
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

export function isPublishedEncryptionKeyError(err: unknown): err is PublishedEncryptionKeyError {
  return (
    typeof err === 'object'
    && err !== null
    && (err as Record<PropertyKey, unknown>)[PUBLISHED_ENCRYPTION_KEY_ERROR_BRAND] === true
  )
}

export function inspectTenantEncryptionSecret(
  env: NodeJS.ProcessEnv = process.env,
): TenantEncryptionSecretStatus {
  if (!isTenantEncryptionEnabledInEnv(env)) {
    return 'unset'
  }
  const effective = resolveEffectiveTenantSecret(env)
  if (!effective) {
    return hasConfiguredRemoteKms(env) ? 'ok' : 'unset'
  }
  if (PUBLISHED_TENANT_KEY_DIGESTS.has(sha256Hex(effective.secret))) {
    return 'published'
  }
  if (
    Buffer.byteLength(effective.secret, 'utf8') < MIN_SECRET_BYTES
    || new Set(effective.secret).size < MIN_DISTINCT_CHARACTERS
  ) {
    return 'weak'
  }
  return 'ok'
}

export function isPublishedFormsMasterKey(value: string | undefined | null): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  const decoded = decodeFormsMasterKey(trimmed)
  if (!decoded || decoded.length !== FORMS_MASTER_KEY_BYTES) return false
  return PUBLISHED_FORMS_MASTER_KEY_DIGESTS.has(sha256Hex(decoded))
}

export function assertEncryptionKeyPolicy(env: NodeJS.ProcessEnv = process.env): void {
  const isProduction = env.NODE_ENV === 'production'
  const escapeAllowed = parseBooleanToken(normalizeEnv(env.OM_ALLOW_PUBLISHED_DEV_KEY)) === true
  const enforcedProduction = isProduction && !escapeAllowed

  const tenantStatus = inspectTenantEncryptionSecret(env)
  const effectiveTenant = tenantStatus === 'published' || tenantStatus === 'weak'
    ? resolveEffectiveTenantSecret(env)
    : null
  const formsPublished = isPublishedFormsMasterKey(env.FORMS_ENCRYPTION_MASTER_KEY)

  if (enforcedProduction) {
    if (tenantStatus === 'published' && effectiveTenant) {
      throw new PublishedEncryptionKeyError('published_tenant_key', effectiveTenant.envName)
    }
    if (formsPublished) {
      throw new PublishedEncryptionKeyError('published_forms_master_key', 'FORMS_ENCRYPTION_MASTER_KEY')
    }
    if (tenantStatus === 'weak' && effectiveTenant) {
      throw new PublishedEncryptionKeyError('weak_tenant_key', effectiveTenant.envName)
    } else if (tenantStatus === 'unset') {
      logOnce(
        'warn',
        'prod-unset-tenant-key',
        'Tenant data encryption key is unset or tenant encryption is disabled in production; configure TENANT_DATA_ENCRYPTION_FALLBACK_KEY or a KMS backend.',
      )
    }
    return
  }

  if (isProduction && escapeAllowed) {
    if (tenantStatus === 'published' && effectiveTenant) {
      logOnce(
        'error',
        `prod-escape:${effectiveTenant.envName}`,
        formatPublishedKeyEscapeMessage(effectiveTenant.envName),
      )
    }
    if (formsPublished) {
      logOnce(
        'error',
        'prod-escape:FORMS_ENCRYPTION_MASTER_KEY',
        formatPublishedKeyEscapeMessage('FORMS_ENCRYPTION_MASTER_KEY'),
      )
    }
    return
  }

  if (tenantStatus === 'published' && effectiveTenant) {
    logOnce(
      'warn',
      `dev-published:${effectiveTenant.envName}`,
      formatPublishedKeyMessage(effectiveTenant.envName),
    )
  }
  if (formsPublished) {
    logOnce(
      'warn',
      'dev-published:FORMS_ENCRYPTION_MASTER_KEY',
      formatPublishedKeyMessage('FORMS_ENCRYPTION_MASTER_KEY'),
    )
  }
}

/** @internal Test seam to clear once-per-process warning/error deduplication. */
export function resetEncryptionKeyPolicyWarningsForTests(): void {
  const state = globalThis as typeof globalThis & { [KEY_POLICY_LOGGED_KEYS]?: Set<string> }
  delete state[KEY_POLICY_LOGGED_KEYS]
}
