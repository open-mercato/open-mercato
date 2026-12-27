import { NextResponse, type NextRequest } from 'next/server'
import { REFRESH_COOKIE, SESSION_COOKIE, buildAccountRequest, parseSessionCookies, readEnvironment, sessionCookieOptions } from '@/lib/api-core'

export const config = {
  matcher: [
    {
      source: '/((?!_next/static|_next/image|favicon.ico).*)',
      has: [{ type: 'cookie', key: 'customer_session_token' }],
      missing: [{ type: 'cookie', key: 'customer_auth_token' }],
    },
  ],
}

/**
 * The access cookie lives 8 hours, the session cookie 30 days. When only the session cookie is left,
 * a new access cookie is fetched before the page renders, so the buyer stays signed in.
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const refreshToken = request.cookies.get(REFRESH_COOKIE)?.value
  if (!refreshToken || request.cookies.has(SESSION_COOKIE)) return NextResponse.next()

  const incoming = {
    host: request.headers.get('x-forwarded-host') ?? request.headers.get('host'),
    acceptLanguage: request.headers.get('accept-language'),
    sessionToken: null,
  }
  const { url, init } = buildAccountRequest('/portal/sessions-refresh', incoming, readEnvironment(), { method: 'POST', refreshToken })
  try {
    const response = await fetch(url, init)
    if (response.status === 401) {
      const ended = NextResponse.next()
      ended.cookies.delete(REFRESH_COOKIE)
      return ended
    }
    const renewed = response.ok ? parseSessionCookies(response.headers.getSetCookie()).find((cookie) => cookie.name === SESSION_COOKIE) : undefined
    if (!renewed) return NextResponse.next()
    request.cookies.set(SESSION_COOKIE, renewed.value)
    const next = NextResponse.next({ request: { headers: request.headers } })
    next.cookies.set(SESSION_COOKIE, renewed.value, sessionCookieOptions(renewed))
    return next
  } catch (error) {
    console.error('[storefront] session refresh failed', error)
    return NextResponse.next()
  }
}
