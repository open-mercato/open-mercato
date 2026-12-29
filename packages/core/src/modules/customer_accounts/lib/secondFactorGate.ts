import type { NextResponse } from 'next/server'
import {
  buildClearSessionCookieOptions,
  getCustomerAuthCookieName,
  getCustomerSessionCookieName,
} from '@open-mercato/shared/lib/auth/cookies'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import type { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'

export type CustomerAuthFlow = 'password' | 'magic_link' | 'invitation'

export type CustomerSecondFactorGateInput = {
  user: CustomerUser
  tenantId: string
  organizationId: string | null
  flow: CustomerAuthFlow
  orgSlug: string | null
  request: Request
}

export type CustomerSecondFactorGateCookie = {
  name: string
  value: string
  maxAgeSeconds: number
  path: string
}

export type CustomerSecondFactorGateDecision =
  | { action: 'pass' }
  | {
      action: 'intercept'
      status: 200
      body: Record<string, unknown>
      cookies: CustomerSecondFactorGateCookie[]
    }

export type CustomerAuthSecondFactorGate = {
  evaluate(input: CustomerSecondFactorGateInput): Promise<CustomerSecondFactorGateDecision>
  evaluateContinuation?(input: CustomerSecondFactorGateInput): Promise<CustomerSecondFactorGateDecision>
}

export const CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY = 'customerAuthSecondFactorGate'

export const CUSTOMER_SECOND_FACTOR_GATE_COOKIE_PREFIX = 'customer_mfa_'

export const CUSTOMER_AUTH_COOKIES_CLEARED_ON_INTERCEPT = ['customer_auth_token', 'customer_session_token'] as const

function isSecondFactorGate(value: unknown): value is CustomerAuthSecondFactorGate {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false
  return typeof (value as { evaluate?: unknown }).evaluate === 'function'
}

export function resolveCustomerSecondFactorGate(container: SoftResolver): CustomerAuthSecondFactorGate | null {
  const resolved = tryResolve<unknown>(container, CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY)
  return isSecondFactorGate(resolved) ? resolved : null
}

export function applySecondFactorGateDecision(
  decision: CustomerSecondFactorGateDecision,
  res: NextResponse,
): NextResponse | null {
  if (decision.action !== 'intercept') return null
  for (const cookie of decision.cookies) {
    if (!cookie.name.startsWith(CUSTOMER_SECOND_FACTOR_GATE_COOKIE_PREFIX)) {
      throw new Error(`[internal] second-factor gate cookie "${cookie.name}" must start with "${CUSTOMER_SECOND_FACTOR_GATE_COOKIE_PREFIX}"`)
    }
  }
  const secure = process.env.NODE_ENV === 'production'
  for (const cookie of decision.cookies) {
    res.cookies.set(cookie.name, cookie.value, {
      httpOnly: true,
      path: cookie.path,
      sameSite: 'lax',
      secure,
      maxAge: cookie.maxAgeSeconds,
    })
  }
  const clearOptions = buildClearSessionCookieOptions()
  for (const name of [getCustomerAuthCookieName(), getCustomerSessionCookieName()]) {
    res.cookies.set(name, '', clearOptions)
  }
  return res
}
