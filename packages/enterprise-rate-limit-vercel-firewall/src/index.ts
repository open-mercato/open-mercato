import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  deriveAdmissionBucketKey,
  matchAdmissionRoute,
  normalizeAdmissionPathname,
  RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
  validateAdmissionPolicyRequirements,
  type RateLimitAdmissionCheckInput,
  type RateLimitAdmissionDecision,
  type RateLimitAdmissionProvider,
  type RateLimitAdmissionProviderCapabilities,
  type RateLimitAdmissionProviderDefinition,
} from '@open-mercato/shared/lib/ratelimit/admission'
import { assertEnterpriseRateLimitProvidersEnabled } from './enterpriseGate'
import {
  parseVercelFirewallAdmissionSettings,
  VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
  type NormalizedVercelFirewallSettings,
  type VercelFirewallAdmissionSettingsInput,
  type VercelFirewallPolicyMapping,
} from './schema'

export {
  DEFAULT_VERCEL_FIREWALL_TIMEOUT_MS,
  MAX_VERCEL_FIREWALL_TIMEOUT_MS,
  MIN_VERCEL_FIREWALL_TIMEOUT_MS,
  VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
  parseVercelFirewallAdmissionSettings,
  vercelFirewallAdmissionSettingsSchema,
} from './schema'
export type {
  NormalizedVercelFirewallPolicy,
  NormalizedVercelFirewallSettings,
  VercelFirewallAdmissionSettingsInput,
  VercelFirewallPolicyMapping,
} from './schema'
export {
  ENTERPRISE_MODULES_ENV_KEY,
  ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV_KEY,
  isEnterpriseRateLimitProvidersEnabled,
} from './enterpriseGate'

const logger = createLogger('ratelimit').child({ component: 'vercel-firewall-admission' })

export type VercelFirewallCheckRateLimitOptions = {
  firewallHostForDevelopment?: string
  rateLimitKey?: string
  headers?: Headers | Record<string, string> | Record<string, string | string[]>
  request?: Request
  timeout?: number
}

export type VercelFirewallCheckRateLimitResult = {
  rateLimited: boolean
  error?: 'not-found' | 'blocked'
}

export type VercelFirewallCheckRateLimitFn = (
  rateLimitId: string,
  options?: VercelFirewallCheckRateLimitOptions,
) => Promise<VercelFirewallCheckRateLimitResult>

const CAPABILITIES: RateLimitAdmissionProviderCapabilities = Object.freeze({
  consistency: 'regional',
  supportsReset: false,
  supportsDynamicThreshold: false,
  supportsWeightedConsume: false,
  supportsRequireShared: false,
})

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  return name === 'TimeoutError' || name === 'AbortError'
}

function hasRequiredRuntimeContext(): boolean {
  return (
    typeof globalThis.fetch === 'function'
    && typeof globalThis.crypto?.subtle?.digest === 'function'
  )
}

function normalizeSdkOutcome(
  policyId: string,
  result: unknown,
): RateLimitAdmissionDecision {
  if (!result || typeof result !== 'object') {
    return {
      status: 'unavailable',
      providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
      policyId,
      reason: 'unexpected_response',
    }
  }

  const candidate = result as { rateLimited?: unknown; error?: unknown }

  // Explicit error checks run BEFORE inspecting `rateLimited`:
  // - `not-found` has `rateLimited: false` in the SDK, yet MUST be treated as unavailable.
  // - `blocked` has `rateLimited: true` in the SDK, yet represents a firewall block on the
  //   helper request itself rather than user quota exhaustion — return unavailable (`firewall_blocked`).
  if (candidate.error === 'not-found') {
    return {
      status: 'unavailable',
      providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
      policyId,
      reason: 'rule_not_found',
    }
  }
  if (candidate.error === 'blocked') {
    return {
      status: 'unavailable',
      providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
      policyId,
      reason: 'firewall_blocked',
    }
  }
  if (candidate.error !== undefined) {
    return {
      status: 'unavailable',
      providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
      policyId,
      reason: 'unexpected_response',
    }
  }

  if (candidate.rateLimited === false) {
    return {
      status: 'allowed',
      providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
      policyId,
    }
  }
  if (candidate.rateLimited === true) {
    return {
      status: 'limited',
      providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
      policyId,
    }
  }

  return {
    status: 'unavailable',
    providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
    policyId,
    reason: 'unexpected_response',
  }
}

export type CreateVercelFirewallAdmissionProviderOptions = {
  readonly settings: VercelFirewallAdmissionSettingsInput
  readonly env?: NodeJS.ProcessEnv
  /**
   * Optional SDK function injection for deterministic testing.
   * Omitted in production so `@vercel/firewall` is loaded lazily only after
   * the dual Enterprise gate and settings validation succeed.
   */
  readonly checkRateLimitImpl?: VercelFirewallCheckRateLimitFn
}

async function resolveCheckRateLimitFn(
  injected?: VercelFirewallCheckRateLimitFn,
): Promise<VercelFirewallCheckRateLimitFn> {
  if (injected) return injected
  const sdk = await import('@vercel/firewall')
  if (typeof sdk.checkRateLimit !== 'function') {
    throw new Error('[internal] @vercel/firewall did not export checkRateLimit')
  }
  return sdk.checkRateLimit as VercelFirewallCheckRateLimitFn
}

/**
 * Create a gated native Vercel Firewall SDK admission provider.
 *
 * Re-checks the dual Enterprise gate before evaluating settings or importing
 * `@vercel/firewall`, so direct programmatic invocations cannot bypass gating.
 */
export async function createVercelFirewallAdmissionProvider(
  options: CreateVercelFirewallAdmissionProviderOptions,
): Promise<RateLimitAdmissionProvider> {
  const env = options.env ?? process.env
  assertEnterpriseRateLimitProvidersEnabled(VERCEL_FIREWALL_ADMISSION_PROVIDER_ID, env)

  const config: NormalizedVercelFirewallSettings = parseVercelFirewallAdmissionSettings(
    options.settings,
    env,
  )
  const sdkCheckRateLimit = await resolveCheckRateLimitFn(options.checkRateLimitImpl)

  return {
    id: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
    capabilities: CAPABILITIES,

    excludesPath(pathname) {
      const normalized = normalizeAdmissionPathname(pathname).toLowerCase()
      const endpoint = '/.well-known/vercel/rate-limit-api'
      return normalized.endsWith(endpoint) || normalized.includes(`${endpoint}/`)
    },

    getPolicy(policyId: string) {
      return config.policies.get(policyId) ?? null
    },

    matchRoutePolicy({ method, pathname }) {
      for (const policy of config.policies.values()) {
        if (!policy.routes || policy.routes.length === 0) continue
        if (policy.routes.some((matcher) => matchAdmissionRoute(matcher, method, pathname))) {
          return policy
        }
      }
      return null
    },

    async check(input: RateLimitAdmissionCheckInput): Promise<RateLimitAdmissionDecision> {
      const policy = config.policies.get(input.policyId)
      if (!policy) {
        return {
          status: 'unavailable',
          providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
          policyId: input.policyId,
          reason: 'not_configured',
        }
      }

      const mergedRequirements =
        policy.requirements || input.requirements
          ? { ...policy.requirements, ...input.requirements }
          : undefined
      if (validateAdmissionPolicyRequirements(mergedRequirements)) {
        return {
          status: 'unavailable',
          providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
          policyId: policy.policyId,
          reason: 'unsupported_policy',
        }
      }

      if (input.subject.scope !== policy.identityScope) {
        return {
          status: 'unavailable',
          providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
          policyId: policy.policyId,
          reason: 'missing_identity',
        }
      }

      if (!hasRequiredRuntimeContext()) {
        return {
          status: 'unavailable',
          providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
          policyId: policy.policyId,
          reason: 'missing_runtime_context',
        }
      }

      // Explicitly prevent `@vercel/firewall`'s silent development no-op:
      // `@vercel/firewall` checks `process.env.NODE_ENV !== 'production' && !firewallHostForDevelopment`
      // and silently returns `{ rateLimited: false }`. Require BOTH env and process runtime to be
      // production, or an explicit validated `developmentHost`.
      const isProduction = env.NODE_ENV === 'production' && process.env.NODE_ENV === 'production'
      let targetHost: string
      let firewallHostForDevelopment: string | undefined
      if (isProduction) {
        targetHost = config.host
      } else {
        if (!config.developmentHost) {
          logger.warn(
            'Refusing silent @vercel/firewall development no-op; configure developmentHost for non-production enforcement',
            {
              providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
              policyId: policy.policyId,
            },
          )
          return {
            status: 'unavailable',
            providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
            policyId: policy.policyId,
            reason: 'development_host_required',
          }
        }
        targetHost = config.developmentHost
        firewallHostForDevelopment = config.developmentHost
      }

      const opaqueKey = deriveAdmissionBucketKey({
        digestKey: config.digestKey,
        namespace: config.namespace,
        policyId: policy.policyId,
        subject: input.subject,
      })

      // Construct an explicit minimal allowlisted Headers object sourced strictly from
      // validated deployment config. Never pass the inbound Request or inbound headers
      // (Authorization, Cookie, API keys, Host/X-Forwarded-Host, raw IP, tenant headers),
      // because `@vercel/firewall` forwards passed headers as `x-rr-*` and can forward `_vercel_jwt`.
      const minimalHeaders = new Headers({
        host: targetHost,
      })

      const sdkOptions: VercelFirewallCheckRateLimitOptions = {
        headers: minimalHeaders,
        rateLimitKey: opaqueKey,
        timeout: config.timeoutMs,
        ...(firewallHostForDevelopment ? { firewallHostForDevelopment } : {}),
      }

      try {
        // Exactly one SDK attempt: never retry on timeout or transport error because
        // the edge request may already have consumed quota.
        const rawResult = await sdkCheckRateLimit(policy.ruleId, sdkOptions)
        const decision = normalizeSdkOutcome(policy.policyId, rawResult)
        if (decision.status === 'unavailable') {
          logger.warn('Vercel Firewall admission check returned non-enforcing outcome', {
            providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
            policyId: policy.policyId,
            reason: decision.reason,
          })
        }
        return decision
      } catch (error) {
        const reason = isTimeoutError(error) ? 'timeout' : 'transport_error'
        logger.warn('Vercel Firewall admission check failed', {
          providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
          policyId: policy.policyId,
          reason,
        })
        void error
        return {
          status: 'unavailable',
          providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
          policyId: policy.policyId,
          reason,
        }
      }
    },
  }
}

export const vercelFirewallAdmissionProviderDefinition: RateLimitAdmissionProviderDefinition<
  VercelFirewallAdmissionSettingsInput
> = {
  contractVersion: RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
  id: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
  edition: 'enterprise',
  create: ({ settings, env }) => createVercelFirewallAdmissionProvider({ settings, env }),
}
