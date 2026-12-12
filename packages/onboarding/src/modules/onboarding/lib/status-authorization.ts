import { signAudienceJwt, verifyAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import type { NextResponse } from 'next/server'
import { z } from 'zod'

export const ONBOARDING_STATUS_COOKIE = 'om_onboarding_status'

const audience = 'onboarding-status'
const maxAge = 60 * 60
const statusClaims = z.object({
  tenantId: z.string().uuid(),
  requestId: z.string().uuid(),
  exp: z.number().int(),
})

export function setOnboardingStatusCookie(response: NextResponse, tenantId: string, requestId: string) {
  response.cookies.set(ONBOARDING_STATUS_COOKIE, signAudienceJwt(audience, { tenantId, requestId }, maxAge), {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/api/onboarding/onboarding/status',
    maxAge,
  })
}

export function resolveAuthorizedOnboardingRequestId(token: string, tenantId: string): string | null {
  const claims = statusClaims.safeParse(verifyAudienceJwt(audience, token))
  if (!claims.success || claims.data.tenantId !== tenantId || claims.data.exp <= Math.floor(Date.now() / 1000)) {
    return null
  }
  return claims.data.requestId
}
