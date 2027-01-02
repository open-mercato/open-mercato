import { parseBooleanToken } from '../boolean'
import { readSecretEnv } from '../env/secretEnv'
import { createLogger } from '../logger'
import { readSelectedKmsDriverId } from './kms-driver'

const logger = createLogger('shared').child({ component: 'kms' })

type KeyRequirementEnv = Record<string, string | undefined>

/**
 * Set by `mercato server dev` to its own process id on the processes it spawns. Those children run
 * with `NODE_ENV=production`, yet they belong to a development runtime, so the production refusal
 * below does not apply to them. It is honoured only by a direct child of that process (the value
 * must equal `process.ppid`), so copying it into another environment has no effect.
 * `mercato server start` strips it.
 */
export const DEV_SERVER_CHILD_ENV = 'OM_DEV_SERVER_CHILD'

const TENANT_ENCRYPTION_KEY_MISSING_BRAND = Symbol.for('@open-mercato/shared/tenant-encryption-key-missing-error')

export const TENANT_ENCRYPTION_KEY_MISSING_MESSAGE =
  'Refusing to start in production: tenant data encryption is on, but no key source is configured, '
  + 'so the process cannot encrypt tenant data. Set TENANT_DATA_ENCRYPTION_KEY '
  + '(or TENANT_DATA_ENCRYPTION_FALLBACK_KEY), configure VAULT_ADDR with VAULT_TOKEN or VAULT_TOKEN_FILE, '
  + 'or select a KMS driver with OM_KMS_DRIVER, then restart. To run without encryption on purpose, set TENANT_DATA_ENCRYPTION=no.'

export class TenantEncryptionKeyMissingError extends Error {
  readonly code = 'TENANT_ENCRYPTION_KEY_MISSING'
  readonly [TENANT_ENCRYPTION_KEY_MISSING_BRAND] = true

  constructor(message: string = TENANT_ENCRYPTION_KEY_MISSING_MESSAGE) {
    super(message)
    this.name = 'TenantEncryptionKeyMissingError'
  }
}

export function isTenantEncryptionKeyMissingError(error: unknown): error is TenantEncryptionKeyMissingError {
  if (typeof error !== 'object' || error === null) return false
  return (error as Record<PropertyKey, unknown>)[TENANT_ENCRYPTION_KEY_MISSING_BRAND] === true
}

function normalizeEnv(value: string | undefined): string {
  if (!value) return ''
  return value.trim().replace(/(?:^['"]|['"]$)/g, '')
}

function isEncryptionEnabledInEnv(env: KeyRequirementEnv): boolean {
  const raw = env.TENANT_DATA_ENCRYPTION?.trim()
  if (!raw) return true
  return parseBooleanToken(raw) ?? true
}

function hasTenantKeySource(env: KeyRequirementEnv): boolean {
  if (
    normalizeEnv(readSecretEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY', env as NodeJS.ProcessEnv))
    || normalizeEnv(readSecretEnv('TENANT_DATA_ENCRYPTION_KEY', env as NodeJS.ProcessEnv))
  ) return true
  const vaultTokenSource = normalizeEnv(env.VAULT_TOKEN_FILE) || normalizeEnv(env.VAULT_TOKEN)
  return Boolean(normalizeEnv(env.VAULT_ADDR).replace(/\/+$/, '') && vaultTokenSource)
}

const DEV_CHILD_WARNING_KEY = Symbol.for('@open-mercato/shared/kms-missing-key-dev-child-warning')
const ENCRYPTION_OFF_NOTICE_KEY = Symbol.for('@open-mercato/shared/kms-encryption-off-notice')

function logOnce(key: symbol, write: () => void): void {
  const state = globalThis as typeof globalThis & Record<symbol, boolean | undefined>
  if (state[key]) return
  state[key] = true
  write()
}

/**
 * Throws {@link TenantEncryptionKeyMissingError} when this process runs in production, where the
 * implicit KMS would otherwise fall back to the no-op service. Development, tests,
 * `next build` and children of `mercato server dev` keep the existing warning-only behaviour.
 */
export function refuseNoopKmsInProduction(
  env: KeyRequirementEnv = process.env,
  parentPid: number = process.ppid,
): void {
  if (env.NODE_ENV !== 'production') return
  if (env.NEXT_PHASE === 'phase-production-build') return
  if (parentPid > 1 && env[DEV_SERVER_CHILD_ENV]?.trim() === String(parentPid)) {
    logOnce(DEV_CHILD_WARNING_KEY, () => logger.warn(
      'No tenant encryption key source is configured; continuing because this process was started by `mercato server dev`',
    ))
    return
  }
  throw new TenantEncryptionKeyMissingError()
}

/**
 * Service-start check: refuses a production process whose tenant data encryption is on but has no
 * key source (no selected KMS driver, no tenant key, no Vault address with a token). With
 * `TENANT_DATA_ENCRYPTION=no` in production it logs once that encryption is off.
 */
export function assertTenantEncryptionKeyConfigured(
  env: KeyRequirementEnv = process.env,
  parentPid: number = process.ppid,
): void {
  if (env.NODE_ENV !== 'production' || env.NEXT_PHASE === 'phase-production-build') return
  if (!isEncryptionEnabledInEnv(env)) {
    logOnce(ENCRYPTION_OFF_NOTICE_KEY, () => logger.warn(
      'Tenant data encryption is off (TENANT_DATA_ENCRYPTION=no): encrypted fields are stored as plaintext',
    ))
    return
  }
  if (readSelectedKmsDriverId(env)) return
  if (hasTenantKeySource(env)) return
  refuseNoopKmsInProduction(env, parentPid)
}

/** @internal Lets tests observe the once-per-process log lines again. */
export function resetTenantEncryptionKeyRequirementLogsForTests(): void {
  const state = globalThis as typeof globalThis & Record<symbol, boolean | undefined>
  delete state[DEV_CHILD_WARNING_KEY]
  delete state[ENCRYPTION_OFF_NOTICE_KEY]
}
