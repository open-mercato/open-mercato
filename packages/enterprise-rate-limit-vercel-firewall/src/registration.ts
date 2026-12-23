import {
  defineRateLimitAdmissionProviderRegistration,
  RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
  type RateLimitAdmissionProviderDefinition,
  type RateLimitAdmissionProviderPackageMetadata,
  type RateLimitAdmissionProviderRegistration,
} from '@open-mercato/shared/lib/ratelimit/admission'
import {
  assertEnterpriseRateLimitProvidersEnabled,
  isEnterpriseRateLimitProvidersEnabled,
} from './enterpriseGate'
import {
  VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
  type VercelFirewallAdmissionSettingsInput,
} from './schema'

export { VERCEL_FIREWALL_ADMISSION_PROVIDER_ID }
export type { VercelFirewallAdmissionSettingsInput }

export type VercelFirewallRegistrationOptions = {
  /**
   * Lazy settings callback. Never evaluated when the provider is unselected or
   * when either Enterprise activation flag is disabled.
   */
  readonly settings: (env: NodeJS.ProcessEnv) => VercelFirewallAdmissionSettingsInput
}

function createDisabledStandInDefinition(): RateLimitAdmissionProviderDefinition<
  VercelFirewallAdmissionSettingsInput | undefined
> {
  return {
    contractVersion: RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
    id: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
    edition: 'enterprise',
    create({ env }) {
      assertEnterpriseRateLimitProvidersEnabled(VERCEL_FIREWALL_ADMISSION_PROVIDER_ID, env)
      // Unreachable when gate is closed; defensive fallback if env flipped between load() and create().
      return import('./index').then(({ vercelFirewallAdmissionProviderDefinition }) =>
        vercelFirewallAdmissionProviderDefinition.create({ settings: undefined as never, env }),
      )
    },
  }
}

/**
 * Lightweight, side-effect-free registration helper for `<app>/src/providers/rate-limit-admission.ts`.
 *
 * Imports ZERO `@vercel/firewall` SDK modules. When the dual Enterprise gate
 * (`OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS`)
 * is closed, `load()` returns a disabled stand-in definition and `settings()` is never called.
 */
const PACKAGE_METADATA: RateLimitAdmissionProviderPackageMetadata = Object.freeze({
  name: '@open-mercato/enterprise-rate-limit-vercel-firewall',
  openMercato: Object.freeze({
    rateLimitAdmissionProvider: Object.freeze({
      contractVersion: RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
      id: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
      edition: 'enterprise',
    }),
  }),
})

export function vercelFirewallRateLimitAdmissionRegistration(
  options: VercelFirewallRegistrationOptions,
): RateLimitAdmissionProviderRegistration<VercelFirewallAdmissionSettingsInput | undefined> {
  return defineRateLimitAdmissionProviderRegistration<VercelFirewallAdmissionSettingsInput | undefined>({
    packageMetadata: PACKAGE_METADATA,
    load: async () => {
      if (!isEnterpriseRateLimitProvidersEnabled(process.env)) {
        return createDisabledStandInDefinition()
      }
      const mod = await import('./index')
      return mod.vercelFirewallAdmissionProviderDefinition as RateLimitAdmissionProviderDefinition<
        VercelFirewallAdmissionSettingsInput | undefined
      >
    },
    settings: (env) => {
      if (!isEnterpriseRateLimitProvidersEnabled(env)) {
        return undefined
      }
      return options.settings(env)
    },
  })
}
