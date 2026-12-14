import {
  RateLimitProviderError,
  defineRateLimitProvider,
  defineRateLimitProviderRegistration,
  type RateLimitProviderDefinition,
  type RateLimitProviderEnv,
  type RateLimitProviderRegistration,
  type RateLimitProviderSettingsParseResult,
} from '@open-mercato/shared/lib/ratelimit/provider'

export const ENTERPRISE_MODULES_ENV = 'OM_ENABLE_ENTERPRISE_MODULES'
export const ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV = 'OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS'

export const OFFICIAL_ENTERPRISE_RATE_LIMIT_PROVIDER_IDS = [
  'open-mercato/aws-elasticache',
  'open-mercato/google-memorystore',
  'open-mercato/azure-managed-redis',
  'open-mercato/cloudflare-durable-objects',
  'open-mercato/vercel-upstash',
] as const

export type OfficialEnterpriseRateLimitProviderId = typeof OFFICIAL_ENTERPRISE_RATE_LIMIT_PROVIDER_IDS[number]

const TRUE_TOKENS = new Set(['1', 'true', 'yes', 'y', 'on', 'enable', 'enabled'])

function isTrue(raw: string | undefined): boolean {
  return typeof raw === 'string' && TRUE_TOKENS.has(raw.trim().toLowerCase())
}

export function isOfficialEnterpriseRateLimitProviderId(id: unknown): id is OfficialEnterpriseRateLimitProviderId {
  return typeof id === 'string' && (OFFICIAL_ENTERPRISE_RATE_LIMIT_PROVIDER_IDS as ReadonlyArray<string>).includes(id)
}

/**
 * Dual-flag runtime activation gate for official Enterprise cloud rate-limit providers.
 * Both `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`
 * must be enabled; fails closed with no fallback to local memory or stock Redis.
 */
export function isEnterpriseRateLimitProviderActivationEnabled(env: RateLimitProviderEnv = process.env): boolean {
  return isTrue(env[ENTERPRISE_MODULES_ENV]) && isTrue(env[ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV])
}

export function enterpriseRateLimitActivationError(providerId: OfficialEnterpriseRateLimitProviderId): RateLimitProviderError {
  return new RateLimitProviderError(
    'enterprise_required',
    `Rate-limit provider "${providerId}" is unavailable (enterprise_required). `
      + `Set ${ENTERPRISE_MODULES_ENV}=true and ${ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV}=true in a licensed Enterprise deployment `
      + `(web and worker processes alike), or select another rate-limit provider. `
      + 'No cloud SDK was imported, no settings were evaluated, and no local fallback is used.',
    { providerId },
  )
}

export function assertEnterpriseRateLimitProviderActivation(
  providerId: OfficialEnterpriseRateLimitProviderId,
  env: RateLimitProviderEnv = process.env,
): void {
  if (!isEnterpriseRateLimitProviderActivationEnabled(env)) {
    throw enterpriseRateLimitActivationError(providerId)
  }
}

export const ENTERPRISE_DISABLED_RATE_LIMIT_CONFIG: Readonly<{ enterpriseActivation: 'disabled' }> = Object.freeze({
  enterpriseActivation: 'disabled' as const,
})

export type EnterpriseDisabledRateLimitConfig = typeof ENTERPRISE_DISABLED_RATE_LIMIT_CONFIG

export function isEnterpriseDisabledRateLimitConfig(config: unknown): config is EnterpriseDisabledRateLimitConfig {
  return config === ENTERPRISE_DISABLED_RATE_LIMIT_CONFIG
}

/**
 * Stand-in definition returned when the Enterprise gate is closed: never inspects
 * settings, never imports the adapter or any cloud SDK, and fails `create()` closed.
 */
export function createDisabledEnterpriseRateLimitProvider(
  providerId: OfficialEnterpriseRateLimitProviderId,
): RateLimitProviderDefinition<EnterpriseDisabledRateLimitConfig> {
  return defineRateLimitProvider<EnterpriseDisabledRateLimitConfig>({
    id: providerId,
    settings: {
      safeParse: (): RateLimitProviderSettingsParseResult<EnterpriseDisabledRateLimitConfig> => ({
        success: true,
        data: ENTERPRISE_DISABLED_RATE_LIMIT_CONFIG,
      }),
    },
    capability: () => ({ placement: 'shared' }),
    create: () => {
      throw enterpriseRateLimitActivationError(providerId)
    },
    redact: () => ({ enterpriseActivation: 'disabled' }),
  })
}

export function gateEnterpriseRateLimitProvider<TConfig>(
  providerId: OfficialEnterpriseRateLimitProviderId,
  definition: RateLimitProviderDefinition<TConfig>,
  env?: RateLimitProviderEnv,
): RateLimitProviderDefinition<TConfig> {
  const readEnv = (): RateLimitProviderEnv => env ?? process.env
  return {
    ...definition,
    settings: {
      safeParse(input: unknown): RateLimitProviderSettingsParseResult<TConfig> {
        if (!isEnterpriseRateLimitProviderActivationEnabled(readEnv())) {
          return {
            success: true,
            data: ENTERPRISE_DISABLED_RATE_LIMIT_CONFIG as unknown as TConfig,
          }
        }
        return definition.settings.safeParse(input)
      },
    },
    capability(config) {
      if (isEnterpriseDisabledRateLimitConfig(config)) return { placement: 'shared' }
      return definition.capability(config)
    },
    async create(config, context) {
      assertEnterpriseRateLimitProviderActivation(providerId, readEnv())
      if (isEnterpriseDisabledRateLimitConfig(config)) {
        throw enterpriseRateLimitActivationError(providerId)
      }
      return definition.create(config, context)
    },
    redact(config) {
      if (isEnterpriseDisabledRateLimitConfig(config)) return { enterpriseActivation: 'disabled' }
      return definition.redact ? definition.redact(config) : {}
    },
  }
}

export type EnterpriseRateLimitProviderRegistrationOptions = {
  settings: () => unknown
  /** Environment read by the activation gate (defaults to `process.env` at call time). */
  env?: RateLimitProviderEnv
}

/**
 * Gated `/registration` helper for official Enterprise cloud rate-limit providers.
 * With the dual-flag gate closed, neither `load()` (cloud SDK import) nor `settings()`
 * is evaluated; initialization then fails closed with `enterprise_required`.
 */
export function defineEnterpriseRateLimitProviderRegistration<TConfig>(registration: {
  id: OfficialEnterpriseRateLimitProviderId
  load: (env: RateLimitProviderEnv) => Promise<RateLimitProviderDefinition<TConfig>>
  settings: () => unknown
  env?: RateLimitProviderEnv
}): RateLimitProviderRegistration {
  if (!isOfficialEnterpriseRateLimitProviderId(registration.id)) {
    throw new RateLimitProviderError(
      'invalid_registration',
      'Enterprise rate-limit provider registrations must use an official Enterprise provider id',
    )
  }
  const providerId = registration.id
  const readEnv = (): RateLimitProviderEnv => registration.env ?? process.env
  return defineRateLimitProviderRegistration<unknown>({
    id: providerId,
    load: async () => {
      const env = readEnv()
      if (!isEnterpriseRateLimitProviderActivationEnabled(env)) {
        return createDisabledEnterpriseRateLimitProvider(providerId) as RateLimitProviderDefinition<unknown>
      }
      return (await registration.load(env)) as RateLimitProviderDefinition<unknown>
    },
    settings: () => (isEnterpriseRateLimitProviderActivationEnabled(readEnv()) ? registration.settings() : undefined),
  })
}
