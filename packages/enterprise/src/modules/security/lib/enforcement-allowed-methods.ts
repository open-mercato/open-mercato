import type { EnforcementAudience } from '../data/entities'
import { mfaProviderSupportsAudience } from './mfa-provider-interface'
import type { MfaProviderRegistry } from './mfa-provider-registry'
import { mfaProviders as defaultMfaProviders } from '../security.mfa-providers'

type AudienceRegistry = Pick<MfaProviderRegistry, 'listForAudience'>

type ContainerLike = {
  resolve: <T = unknown>(name: string) => T
  hasRegistration?: (name: string) => boolean
}

export function normalizeEnforcementAllowedMethods(
  allowedMethods?: string[] | null,
): string[] | null {
  if (!allowedMethods || allowedMethods.length === 0) {
    return null
  }
  const normalized = Array.from(
    new Set(allowedMethods.map((method) => method.trim()).filter(Boolean)),
  )
  return normalized.length > 0 ? normalized : null
}

export function getSupportedEnforcementMethodTypes(
  audience: EnforcementAudience,
  registry?: AudienceRegistry | null,
): Set<string> {
  if (registry && typeof registry.listForAudience === 'function') {
    return new Set(registry.listForAudience(audience).map((provider) => provider.type))
  }
  return new Set(
    defaultMfaProviders
      .filter((provider) => mfaProviderSupportsAudience(provider, audience))
      .map((provider) => provider.type),
  )
}

export function findUnsupportedEnforcementAllowedMethods(
  audience: EnforcementAudience,
  allowedMethods?: string[] | null,
  registry?: AudienceRegistry | null,
): string[] {
  if (!allowedMethods || allowedMethods.length === 0) {
    return []
  }
  const supported = getSupportedEnforcementMethodTypes(audience, registry)
  const unsupported: string[] = []
  const seen = new Set<string>()
  for (const rawMethod of allowedMethods) {
    const trimmed = rawMethod.trim()
    const key = trimmed || rawMethod
    if (seen.has(key)) continue
    if (!trimmed || !supported.has(trimmed)) {
      seen.add(key)
      unsupported.push(key)
    }
  }
  return unsupported
}

export const UNSUPPORTED_ALLOWED_METHODS_ERROR_KEY =
  'security.api.errors.unsupportedAllowedMethodsForAudience' as const

export type UnsupportedAllowedMethodsErrorDescriptor = {
  code: 'unsupported_allowed_methods_for_audience'
  key: typeof UNSUPPORTED_ALLOWED_METHODS_ERROR_KEY
  params: {
    audience: EnforcementAudience
    methods: string
  }
  fallback: string
}

export function buildUnsupportedAllowedMethodsError(
  audience: EnforcementAudience,
  unsupported: string[],
): UnsupportedAllowedMethodsErrorDescriptor {
  const methods = unsupported.join(', ')
  return {
    code: 'unsupported_allowed_methods_for_audience',
    key: UNSUPPORTED_ALLOWED_METHODS_ERROR_KEY,
    params: { audience, methods },
    fallback: `Unsupported MFA method(s) for audience '${audience}': ${methods}`,
  }
}

export function formatUnsupportedAllowedMethodsMessage(
  audience: EnforcementAudience,
  unsupported: string[],
): string {
  return buildUnsupportedAllowedMethodsError(audience, unsupported).fallback
}

export function tryResolveMfaProviderRegistry(
  container: ContainerLike,
): AudienceRegistry | null {
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration('mfaProviderRegistry')) {
      return null
    }
    const resolved = container.resolve<Partial<MfaProviderRegistry>>('mfaProviderRegistry')
    return typeof resolved?.listForAudience === 'function'
      ? (resolved as AudienceRegistry)
      : null
  } catch {
    return null
  }
}
