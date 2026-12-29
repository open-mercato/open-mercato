import {
  ACCOUNT_MANAGE_FEATURE,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  TOKEN_MAX_LENGTH,
  checkNewPassword,
  checkSignUp,
  grantsFeature,
  readSignInNotice,
  readToken,
} from '@/lib/account-rules'
import { REFRESH_COOKIE, SESSION_COOKIE, buildAccountRequest, sessionCookieOptions } from '@/lib/api-core'

describe('account rules', () => {
  it('accepts a password only within the length the API allows', () => {
    expect(checkNewPassword('a'.repeat(PASSWORD_MIN_LENGTH - 1))).toBe('passwordShort')
    expect(checkNewPassword('a'.repeat(PASSWORD_MIN_LENGTH))).toBeNull()
    expect(checkNewPassword('a'.repeat(PASSWORD_MAX_LENGTH))).toBeNull()
    expect(checkNewPassword('a'.repeat(PASSWORD_MAX_LENGTH + 1))).toBe('passwordLong')
  })

  it('asks for every sign-up field before judging the password', () => {
    expect(checkSignUp({ displayName: '', email: 'a@b.test', password: 'long-enough' })).toBe('missing')
    expect(checkSignUp({ displayName: 'Ola', email: '', password: 'long-enough' })).toBe('missing')
    expect(checkSignUp({ displayName: 'Ola', email: 'a@b.test', password: '' })).toBe('missing')
    expect(checkSignUp({ displayName: 'Ola', email: 'a@b.test', password: 'short' })).toBe('passwordShort')
    expect(checkSignUp({ displayName: 'Ola', email: 'a@b.test', password: 'long-enough' })).toBeNull()
  })

  it('reads only known sign-in notices', () => {
    expect(readSignInNotice('verified')).toBe('verified')
    expect(readSignInNotice(['passwordReset', 'verified'])).toBe('passwordReset')
    expect(readSignInNotice('<script>')).toBeNull()
    expect(readSignInNotice(undefined)).toBeNull()
  })

  it('treats an empty or oversized token as no token', () => {
    expect(readToken(' abc ')).toBe('abc')
    expect(readToken(['abc', 'def'])).toBe('abc')
    expect(readToken('')).toBeNull()
    expect(readToken(undefined)).toBeNull()
    expect(readToken('a'.repeat(TOKEN_MAX_LENGTH + 1))).toBeNull()
  })

  it('matches features with the platform wildcard rules', () => {
    expect(grantsFeature([ACCOUNT_MANAGE_FEATURE], ACCOUNT_MANAGE_FEATURE)).toBe(true)
    expect(grantsFeature(['portal.account.*'], ACCOUNT_MANAGE_FEATURE)).toBe(true)
    expect(grantsFeature(['portal.*'], ACCOUNT_MANAGE_FEATURE)).toBe(true)
    expect(grantsFeature(['*'], ACCOUNT_MANAGE_FEATURE)).toBe(true)
    expect(grantsFeature(['portal.account'], ACCOUNT_MANAGE_FEATURE)).toBe(false)
    expect(grantsFeature(['portal.orders.*'], ACCOUNT_MANAGE_FEATURE)).toBe(false)
    expect(grantsFeature([], ACCOUNT_MANAGE_FEATURE)).toBe(false)
  })
})

describe('session cookies on the storefront host', () => {
  it('keeps the lifetime from the API and is secure only in production', () => {
    expect(sessionCookieOptions({ name: SESSION_COOKIE, value: 'jwt', maxAge: 28800 }, true)).toEqual({ httpOnly: true, sameSite: 'lax', secure: true, path: '/', maxAge: 28800 })
    expect(sessionCookieOptions({ name: REFRESH_COOKIE, value: 'raw', maxAge: null }, false)).toEqual({ httpOnly: true, sameSite: 'lax', secure: false, path: '/' })
  })

  it('refreshes with the session cookie alone', () => {
    const { url, init } = buildAccountRequest('/portal/sessions-refresh', { host: 'shop.test', acceptLanguage: null, sessionToken: null }, { apiUrl: 'http://api.test', devStoreSlug: null, organizationId: null }, { method: 'POST', refreshToken: 'raw' })
    expect(url).toBe('http://api.test/api/customer_accounts/portal/sessions-refresh')
    expect(init.headers).toMatchObject({ Cookie: `${REFRESH_COOKIE}=raw` })
  })
})
