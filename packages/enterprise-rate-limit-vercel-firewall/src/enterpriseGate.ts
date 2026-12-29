import { RateLimitAdmissionProviderError } from '@open-mercato/shared/lib/ratelimit/admission'

export const ENTERPRISE_MODULES_ENV_KEY = 'OM_ENABLE_ENTERPRISE_MODULES' as const
export const ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV_KEY = 'OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS' as const

const TRUE_TOKENS = new Set(['1', 'true', 'yes', 'on'])

function isTruthyFlag(value: string | undefined): boolean {
  if (typeof value !== 'string') return false
  return TRUE_TOKENS.has(value.trim().toLowerCase())
}

/**
 * Dual-flag fail-closed Enterprise activation gate.
 * Requires BOTH `OM_ENABLE_ENTERPRISE_MODULES=true` AND
 * `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`.
 */
export function isEnterpriseRateLimitProvidersEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isTruthyFlag(env[ENTERPRISE_MODULES_ENV_KEY])
    && isTruthyFlag(env[ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV_KEY])
  )
}

export function assertEnterpriseRateLimitProvidersEnabled(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isEnterpriseRateLimitProvidersEnabled(env)) return
  throw new RateLimitAdmissionProviderError(
    'enterprise_required',
    `[internal] Rate-limit admission provider "${providerId}" requires ${ENTERPRISE_MODULES_ENV_KEY}=true and ${ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV_KEY}=true.`,
  )
}
