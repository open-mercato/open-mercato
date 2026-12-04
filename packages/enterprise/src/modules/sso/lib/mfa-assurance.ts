import type { SsoIdentityPayload } from './types'

export type SsoMfaAssurancePolicy = {
  mfaAssuranceAcrValues?: string[] | null
  mfaAssuranceAmrValues?: string[] | null
}

export type SsoAssuranceClaims = Pick<SsoIdentityPayload, 'acr' | 'amr'>

export function normalizeAssuranceValues(values: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(values)) return []
  const normalized = values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
  return Array.from(new Set(normalized))
}

export function extractAssuranceClaims(idTokenClaims: Record<string, unknown>): SsoAssuranceClaims {
  const acr = typeof idTokenClaims.acr === 'string' && idTokenClaims.acr.trim().length > 0
    ? idTokenClaims.acr.trim()
    : undefined
  const rawAmr = idTokenClaims.amr
  const amr = Array.isArray(rawAmr)
    ? normalizeAssuranceValues(rawAmr)
    : typeof rawAmr === 'string' && rawAmr.trim().length > 0
      ? [rawAmr.trim()]
      : []
  return {
    ...(acr ? { acr } : {}),
    ...(amr.length > 0 ? { amr } : {}),
  }
}

export function hasIdpMfaAssurancePolicy(policy: SsoMfaAssurancePolicy): boolean {
  return normalizeAssuranceValues(policy.mfaAssuranceAcrValues).length > 0
    || normalizeAssuranceValues(policy.mfaAssuranceAmrValues).length > 0
}

/**
 * IdP-asserted MFA replaces the local challenge only when the configuration explicitly lists the
 * accepted assurance and the verified ID token satisfies every configured rule: `acr` must equal
 * one of the accepted values and `amr` must contain every accepted method.
 */
export function isIdpMfaAssuranceSatisfied(policy: SsoMfaAssurancePolicy, claims: SsoAssuranceClaims): boolean {
  if (!hasIdpMfaAssurancePolicy(policy)) return false
  const acceptedAcr = normalizeAssuranceValues(policy.mfaAssuranceAcrValues)
  const requiredAmr = normalizeAssuranceValues(policy.mfaAssuranceAmrValues)
  if (acceptedAcr.length > 0 && (!claims.acr || !acceptedAcr.includes(claims.acr))) return false
  if (requiredAmr.length > 0) {
    const presented = new Set(claims.amr ?? [])
    if (!requiredAmr.every((method) => presented.has(method))) return false
  }
  return true
}
