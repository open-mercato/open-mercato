import { NextResponse } from 'next/server'
import { SELECTED_ORGANIZATION_COOKIE, SELECTED_TENANT_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import {
  buildClearSessionCookieOptions,
  getStaffAuthCookieName,
  getStaffSessionCookieName,
} from '@open-mercato/shared/lib/auth/cookies'
import { setOnboardingStatusCookie } from './status-authorization'

const TENANT_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 14

function clearAuthCookies(response: NextResponse) {
  const clearOptions = buildClearSessionCookieOptions()
  response.cookies.set(getStaffAuthCookieName(), '', clearOptions)
  response.cookies.set(getStaffSessionCookieName(), '', clearOptions)
  response.cookies.set('om_login_tenant', '', { path: '/', maxAge: 0 })
  // These redirects end a session, so the scope selection made under the ended
  // identity must not outlive it: `applySuperAdminScope` honors these cookies for
  // super-admins without checking who made the selection, and a stale pair would
  // silently re-scope whoever signs in next on this browser. Mirrors the auth
  // login/logout clears.
  response.cookies.set(SELECTED_ORGANIZATION_COOKIE, '', { path: '/', maxAge: 0 })
  response.cookies.set(SELECTED_TENANT_COOKIE, '', { path: '/', maxAge: 0 })
}

function setTenantCookie(response: NextResponse, tenantId: string) {
  response.cookies.set('om_login_tenant', tenantId, {
    httpOnly: false,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: TENANT_COOKIE_MAX_AGE_SECONDS,
  })
}

export function redirectWithStatus(baseUrl: string, status: string) {
  return NextResponse.redirect(`${baseUrl}/onboarding?status=${encodeURIComponent(status)}`)
}

export function redirectToPreparing(baseUrl: string, tenantId: string | null, requestId?: string) {
  const tenantParam = tenantId ? `?tenant=${encodeURIComponent(tenantId)}` : ''
  const response = NextResponse.redirect(`${baseUrl}/onboarding/preparing${tenantParam}`)
  clearAuthCookies(response)
  if (tenantId) {
    setTenantCookie(response, tenantId)
    if (requestId) setOnboardingStatusCookie(response, tenantId, requestId)
  }
  return response
}

export function redirectToLogin(baseUrl: string, tenantId: string | null) {
  const tenantParam = tenantId ? `?tenant=${encodeURIComponent(tenantId)}` : ''
  const response = NextResponse.redirect(`${baseUrl}/login${tenantParam}`)
  clearAuthCookies(response)
  if (tenantId) {
    setTenantCookie(response, tenantId)
  }
  return response
}
