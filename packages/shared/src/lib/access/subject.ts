import type { AuthContext } from '../auth/server'
import type { AccessSubject, PrincipalAccessSubject, SystemAccessSubject } from './types'

export type BuildAccessSubjectInput = {
  auth: AuthContext | undefined
  requiredFeatures?: readonly string[] | null
  effectiveOrganizationId?: string | null
}

const SYSTEM_ACCESS_ACTOR_REASON_SYMBOL = Symbol.for('open-mercato.access.systemActorReason')

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

/**
 * Marks an in-process trusted `AuthContext` as an explicit system actor so access-scope
 * interceptors resolve it to `systemAccessSubject` without trusting string `sub` prefixes.
 */
export function markSystemAuthContext<T extends NonNullable<AuthContext>>(auth: T, reason: string): T {
  const normalizedReason = nonEmptyString(reason)
  if (!normalizedReason) throw new Error('[internal] system auth context requires a reason')
  Object.defineProperty(auth, SYSTEM_ACCESS_ACTOR_REASON_SYMBOL, {
    value: normalizedReason.trim(),
    enumerable: false,
    configurable: false,
  })
  return auth
}

export function readSystemAuthActorReason(auth: AuthContext | undefined): string | null {
  if (!auth || typeof auth !== 'object') return null
  return nonEmptyString((auth as Record<PropertyKey, unknown>)[SYSTEM_ACCESS_ACTOR_REASON_SYMBOL])
}

export function buildAccessSubject(input: BuildAccessSubjectInput): PrincipalAccessSubject | null {
  const auth = input.auth
  if (!auth) return null
  const tenantId = nonEmptyString(auth.tenantId)
  if (!tenantId) return null
  const userId = nonEmptyString(auth.userId) ?? nonEmptyString(auth.sub)
  if (!userId) return null
  const apiKeyId = auth.isApiKey === true ? nonEmptyString(auth.keyId) : null
  const requiredFeatures = Array.from(
    new Set((input.requiredFeatures ?? []).filter((feature) => nonEmptyString(feature) !== null)),
  )
  const effectiveOrganizationId = input.effectiveOrganizationId !== undefined
    ? input.effectiveOrganizationId
    : nonEmptyString(auth.orgId)
  return {
    kind: 'principal',
    userId,
    tenantId,
    apiKeyId,
    requiredFeatures,
    effectiveOrganizationId: effectiveOrganizationId ?? null,
  }
}

export function systemAccessSubject(tenantId: string | null, reason: string): SystemAccessSubject {
  const normalizedReason = nonEmptyString(reason)
  if (!normalizedReason) throw new Error('[internal] system access subject requires a reason')
  return { kind: 'system', tenantId: nonEmptyString(tenantId), reason: normalizedReason.trim() }
}

export function accessSubjectFingerprint(subject: AccessSubject): string {
  if (subject.kind === 'system') {
    return JSON.stringify(['system', subject.tenantId ?? null, subject.reason])
  }
  return JSON.stringify([
    'principal',
    subject.tenantId,
    subject.userId,
    subject.apiKeyId ?? null,
    subject.effectiveOrganizationId ?? null,
    [...subject.requiredFeatures].sort((left, right) => left.localeCompare(right)),
  ])
}
