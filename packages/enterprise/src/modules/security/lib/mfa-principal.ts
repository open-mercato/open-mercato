import { EnforcementAudience, PrincipalType } from '../data/constants'
import type { MfaProviderUser } from './mfa-provider-interface'

export type MfaPrincipalType = PrincipalType | 'user' | 'customer_user'

export type MfaPrincipal = {
  type: MfaPrincipalType
  id: string
}

export type MfaPrincipalFilter = {
  userId: string
  principalType: PrincipalType
}

export type CustomerMfaPrincipalResolverLike = {
  resolve(customerUserId: string, scope?: { tenantId?: string }): Promise<MfaProviderUser | null>
}

export function normalizePrincipalType(type: MfaPrincipalType | null | undefined): PrincipalType {
  return type === PrincipalType.CUSTOMER_USER ? PrincipalType.CUSTOMER_USER : PrincipalType.USER
}

export function toMfaPrincipal(input: string | MfaPrincipal): MfaPrincipal {
  if (typeof input === 'string') {
    return { type: PrincipalType.USER, id: input }
  }
  return { type: normalizePrincipalType(input.type), id: input.id }
}

export function principalFilter(principal: MfaPrincipal): MfaPrincipalFilter {
  return { userId: principal.id, principalType: normalizePrincipalType(principal.type) }
}

export function isCustomerPrincipal(principal: MfaPrincipal): boolean {
  return normalizePrincipalType(principal.type) === PrincipalType.CUSTOMER_USER
}

export function audienceForPrincipal(principal: MfaPrincipal): EnforcementAudience {
  return isCustomerPrincipal(principal) ? EnforcementAudience.PORTAL : EnforcementAudience.BACKOFFICE
}

export function enrollmentLockKey(principal: MfaPrincipal): string {
  if (isCustomerPrincipal(principal)) {
    return `security:mfa:enrollment:${PrincipalType.CUSTOMER_USER}:${principal.id}`
  }
  return `security:mfa:enrollment:${principal.id}`
}

export type PrincipalEventPayload = {
  principalType?: string | null
  audience?: string | null
}

export function targetsPortalPrincipal(payload: PrincipalEventPayload | null | undefined): boolean {
  if (!payload) return false
  return payload.principalType === PrincipalType.CUSTOMER_USER || payload.audience === EnforcementAudience.PORTAL
}

export type MfaCommandAuthLike = {
  sub?: string | null
  principalType?: unknown
} | null | undefined

export function principalFromCommandAuth(auth: MfaCommandAuthLike): MfaPrincipal | null {
  if (!auth?.sub) return null
  const type = auth.principalType === PrincipalType.CUSTOMER_USER ? PrincipalType.CUSTOMER_USER : PrincipalType.USER
  return { type, id: auth.sub }
}
