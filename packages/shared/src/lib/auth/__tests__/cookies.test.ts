import {
  CUSTOMER_AUTH_COOKIE_NAME,
  CUSTOMER_SESSION_COOKIE_NAME,
  STAFF_AUTH_COOKIE_NAME,
  STAFF_SESSION_COOKIE_NAME,
  buildClearSessionCookieOptions,
  buildSessionCookieOptions,
  getCustomerAuthCookieName,
  getCustomerSessionCookieName,
  getSessionCookieName,
  getStaffAuthCookieName,
  getStaffSessionCookieName,
  hasSessionCookieInHeader,
  readUniqueCookieFromHeader,
  readUniqueSessionCookieFromHeader,
  readUniqueSessionCookieFromStore,
  resolveSessionCookiePrefix,
  shouldUseSecureSessionCookie,
} from '../cookies'

describe('auth session cookie helpers', () => {
  describe('resolveSessionCookiePrefix and cookie names', () => {
    it('defaults to empty prefix when OM_SESSION_COOKIE_PREFIX is unset', () => {
      const env = {} as NodeJS.ProcessEnv
      expect(resolveSessionCookiePrefix(env)).toBe('')
      expect(getStaffAuthCookieName(env)).toBe('auth_token')
      expect(getStaffSessionCookieName(env)).toBe('session_token')
      expect(getCustomerAuthCookieName(env)).toBe('customer_auth_token')
      expect(getCustomerSessionCookieName(env)).toBe('customer_session_token')
    })

    it('applies __Host- prefix to staff and customer portal session cookies', () => {
      const env = { OM_SESSION_COOKIE_PREFIX: '__Host-' } as unknown as NodeJS.ProcessEnv
      expect(resolveSessionCookiePrefix(env)).toBe('__Host-')
      expect(getStaffAuthCookieName(env)).toBe('__Host-auth_token')
      expect(getStaffSessionCookieName(env)).toBe('__Host-session_token')
      expect(getCustomerAuthCookieName(env)).toBe('__Host-customer_auth_token')
      expect(getCustomerSessionCookieName(env)).toBe('__Host-customer_session_token')
    })

    it('applies __Secure- prefix when configured', () => {
      const env = { OM_SESSION_COOKIE_PREFIX: ' __Secure- ' } as unknown as NodeJS.ProcessEnv
      expect(resolveSessionCookiePrefix(env)).toBe('__Secure-')
      expect(getSessionCookieName(STAFF_AUTH_COOKIE_NAME, env)).toBe('__Secure-auth_token')
    })

    it('throws on unsupported non-empty prefix values so misconfiguration fails closed', () => {
      const env = { OM_SESSION_COOKIE_PREFIX: 'custom_' } as unknown as NodeJS.ProcessEnv
      expect(() => resolveSessionCookiePrefix(env)).toThrow(/\[internal\] Invalid OM_SESSION_COOKIE_PREFIX/)
    })
  })

  describe('buildSessionCookieOptions and buildClearSessionCookieOptions', () => {
    it('forces Secure and Path=/ for __Host- even outside production', () => {
      const env = {
        NODE_ENV: 'development',
        OM_SESSION_COOKIE_PREFIX: '__Host-',
      } as unknown as NodeJS.ProcessEnv

      expect(shouldUseSecureSessionCookie(env, false)).toBe(true)
      expect(buildSessionCookieOptions({ secure: false, path: '/api', maxAge: 3600 }, env)).toEqual({
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: true,
        maxAge: 3600,
      })
      expect(buildClearSessionCookieOptions({}, env)).toEqual({
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: true,
        maxAge: 0,
      })
    })

    it('forces Secure for __Secure- even when clearing cookies', () => {
      const env = {
        NODE_ENV: 'test',
        OM_SESSION_COOKIE_PREFIX: '__Secure-',
      } as unknown as NodeJS.ProcessEnv

      expect(buildClearSessionCookieOptions({}, env)).toEqual({
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: true,
        maxAge: 0,
      })
    })

    it('keeps non-production clear options non-secure by default when unprefixed', () => {
      const env = { NODE_ENV: 'test' } as unknown as NodeJS.ProcessEnv
      expect(buildClearSessionCookieOptions({}, env)).toEqual({
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: false,
        maxAge: 0,
      })
    })
  })

  describe('duplicate-rejecting cookie readers', () => {
    it('returns missing when cookie is absent or empty', () => {
      expect(readUniqueCookieFromHeader('', 'auth_token')).toEqual({ status: 'missing' })
      expect(readUniqueCookieFromHeader('other=1; auth_token=', 'auth_token')).toEqual({ status: 'missing' })
    })

    it('returns decoded value when cookie appears exactly once', () => {
      expect(readUniqueCookieFromHeader('foo=bar; auth_token=tok%2B1', 'auth_token')).toEqual({
        status: 'present',
        value: 'tok+1',
        rawValue: 'tok%2B1',
      })
    })

    it('returns duplicate when a Cookie header contains two cookies with the same name', () => {
      expect(
        readUniqueCookieFromHeader('auth_token=attacker; auth_token=victim', 'auth_token'),
      ).toEqual({ status: 'duplicate' })
      expect(
        readUniqueCookieFromHeader('auth_token=; auth_token=victim', 'auth_token'),
      ).toEqual({ status: 'duplicate' })
    })

    it('ignores unprefixed cookies when __Host- prefix is configured', () => {
      const env = { OM_SESSION_COOKIE_PREFIX: '__Host-' } as unknown as NodeJS.ProcessEnv
      expect(
        readUniqueSessionCookieFromHeader('auth_token=tossed; __Host-auth_token=legit', STAFF_AUTH_COOKIE_NAME, { env }),
      ).toEqual({
        status: 'present',
        value: 'legit',
        rawValue: 'legit',
      })
      expect(
        readUniqueSessionCookieFromHeader('auth_token=tossed', STAFF_AUTH_COOKIE_NAME, { env }),
      ).toEqual({ status: 'missing' })
    })

    it('detects duplicate cookies in Next.js cookie stores via getAll', () => {
      const store = {
        get: (name: string) => ({ value: name === 'auth_token' ? 'last' : '' }),
        getAll: (name?: string) =>
          name === 'auth_token'
            ? [
                { name: 'auth_token', value: 'attacker' },
                { name: 'auth_token', value: 'victim' },
              ]
            : [],
      }
      expect(readUniqueSessionCookieFromStore(store, STAFF_AUTH_COOKIE_NAME, {} as NodeJS.ProcessEnv)).toEqual({
        status: 'duplicate',
      })
    })

    it('falls back to get() for minimal cookie store mocks without getAll', () => {
      const env = { OM_SESSION_COOKIE_PREFIX: '__Host-' } as unknown as NodeJS.ProcessEnv
      const store = {
        get: (name: string) => (name === '__Host-customer_auth_token' ? { value: 'cust-jwt' } : undefined),
      }
      expect(readUniqueSessionCookieFromStore(store, CUSTOMER_AUTH_COOKIE_NAME, env)).toEqual({
        status: 'present',
        value: 'cust-jwt',
        rawValue: 'cust-jwt',
      })
    })
  })

  describe('hasSessionCookieInHeader', () => {
    it('matches only active prefixed session cookies when prefix is configured', () => {
      const env = { OM_SESSION_COOKIE_PREFIX: '__Host-' } as unknown as NodeJS.ProcessEnv
      expect(hasSessionCookieInHeader('auth_token=plain', env)).toBe(false)
      expect(hasSessionCookieInHeader('__Host-auth_token=prefixed', env)).toBe(true)
      expect(hasSessionCookieInHeader('__Host-customer_session_token=portal', env)).toBe(true)
      expect(hasSessionCookieInHeader('__Host-session_token=', env)).toBe(false)
      expect(hasSessionCookieInHeader('session_token=plain', {} as NodeJS.ProcessEnv)).toBe(true)
      expect(getSessionCookieName(STAFF_SESSION_COOKIE_NAME, env)).toBe('__Host-session_token')
      expect(getSessionCookieName(CUSTOMER_SESSION_COOKIE_NAME, env)).toBe('__Host-customer_session_token')
    })
  })
})
