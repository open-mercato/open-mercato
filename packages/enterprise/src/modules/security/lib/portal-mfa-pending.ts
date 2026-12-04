import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { z } from 'zod'
import { signAudienceJwt, verifyAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import { readCookieFromHeader } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import type { CustomerSecondFactorGateCookie } from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import { readSecurityModuleConfig } from './security-config'

export const PORTAL_MFA_PENDING_COOKIE = 'customer_mfa_pending'
export const PORTAL_MFA_PENDING_COOKIE_PATH = '/api/security/portal/mfa'
export const PORTAL_MFA_PENDING_AUDIENCE = 'customer_mfa_pending'

export const portalMfaPendingStepSchema = z.enum(['challenge', 'enroll'])
export const portalMfaPendingFlowSchema = z.enum(['password', 'magic_link', 'invitation'])

export const portalMfaPendingClaimsSchema = z.object({
  sub: z.string().uuid(),
  tenantId: z.string().uuid(),
  orgId: z.string().uuid().nullable(),
  challengeId: z.string().min(1),
  step: portalMfaPendingStepSchema,
  flow: portalMfaPendingFlowSchema,
  orgSlug: z.string().min(1).nullable(),
})

export type PortalMfaPendingStep = z.infer<typeof portalMfaPendingStepSchema>
export type PortalMfaPendingFlow = z.infer<typeof portalMfaPendingFlowSchema>
export type PortalMfaPendingClaims = z.infer<typeof portalMfaPendingClaimsSchema>

export function defaultPortalMfaPendingTtlMs(): number {
  return readSecurityModuleConfig().mfa.challengeTtlMs
}

function toTtlSeconds(ttlMs: number): number {
  return Math.max(1, Math.ceil(ttlMs / 1000))
}

export function signPortalMfaPendingToken(
  claims: PortalMfaPendingClaims,
  ttlMs: number = defaultPortalMfaPendingTtlMs(),
): string {
  const parsed = portalMfaPendingClaimsSchema.parse(claims)
  return signAudienceJwt(PORTAL_MFA_PENDING_AUDIENCE, parsed, toTtlSeconds(ttlMs))
}

export function verifyPortalMfaPendingToken(token: string | null | undefined): PortalMfaPendingClaims | null {
  if (!token) return null
  const payload = verifyAudienceJwt(PORTAL_MFA_PENDING_AUDIENCE, token)
  if (!payload) return null
  const parsed = portalMfaPendingClaimsSchema.safeParse(payload)
  return parsed.success ? parsed.data : null
}

export function readPortalMfaPendingFromRequest(req: Request): PortalMfaPendingClaims | null {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) return null
  const token = readCookieFromHeader(req.headers.get('cookie'), PORTAL_MFA_PENDING_COOKIE)
  return verifyPortalMfaPendingToken(token)
}

export function buildPortalMfaPendingCookie(
  token: string,
  maxAgeSeconds: number = toTtlSeconds(defaultPortalMfaPendingTtlMs()),
): CustomerSecondFactorGateCookie {
  return {
    name: PORTAL_MFA_PENDING_COOKIE,
    value: token,
    maxAgeSeconds,
    path: PORTAL_MFA_PENDING_COOKIE_PATH,
  }
}

export function buildClearPortalMfaPendingCookie(): CustomerSecondFactorGateCookie {
  return {
    name: PORTAL_MFA_PENDING_COOKIE,
    value: '',
    maxAgeSeconds: 0,
    path: PORTAL_MFA_PENDING_COOKIE_PATH,
  }
}
