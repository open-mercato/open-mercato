/** @jest-environment node */
import {
  applyLoginCookies,
  applyPreparingCookies,
  redirectToLogin,
  redirectToPreparing,
  redirectToVerify,
  redirectWithStatus,
} from '../modules/onboarding/lib/verify-redirects'
import { NextResponse } from 'next/server'

const AUTH_COOKIES = ['auth_token', 'session_token', 'om_login_tenant'] as const
const SCOPE_COOKIES = ['om_selected_org', 'om_selected_tenant'] as const

function getCookie(response: ReturnType<typeof redirectWithStatus>, name: string) {
  return response.cookies.get(name)
}

describe('onboarding verify redirect helpers', () => {
  describe('redirectWithStatus (validation / error paths)', () => {
    it('does NOT clear auth cookies on any status path (logout CSRF guard)', () => {
      for (const status of ['invalid', 'error', 'already_exists']) {
        const response = redirectWithStatus('https://app.example.com', status)
        for (const cookieName of AUTH_COOKIES) {
          expect(getCookie(response, cookieName)).toBeUndefined()
        }
      }
    })

    it('redirects to the onboarding status URL', () => {
      const response = redirectWithStatus('https://app.example.com', 'invalid')
      expect(response.headers.get('location')).toBe(
        'https://app.example.com/onboarding?status=invalid',
      )
    })

    it('does not mutate cookies even for an attacker-supplied error path', () => {
      const response = redirectWithStatus('https://app.example.com', 'error')
      expect(response.cookies.getAll()).toHaveLength(0)
    })
  })

  describe('redirectToVerify (pending verification handoff)', () => {
    it('redirects to /onboarding/verify with no-store and no-referrer headers without mutating auth cookies', () => {
      const response = redirectToVerify('https://app.example.com', 'token-123')
      expect(response.headers.get('location')).toBe(
        'https://app.example.com/onboarding/verify?token=token-123',
      )
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      expect(response.cookies.getAll()).toHaveLength(0)
    })
  })

  describe('applyPreparingCookies / applyLoginCookies (JSON verify responses)', () => {
    it('applies tenant and status cookies while clearing prior auth and scope cookies', () => {
      const response = applyPreparingCookies(NextResponse.json({ ok: true }), 'tenant-123')
      expect(getCookie(response, 'om_login_tenant')?.value).toBe('tenant-123')
      expect(getCookie(response, 'auth_token')?.maxAge).toBe(0)
      expect(getCookie(response, 'om_selected_tenant')?.maxAge).toBe(0)

      const loginResponse = applyLoginCookies(NextResponse.json({ ok: true }), 'tenant-456')
      expect(getCookie(loginResponse, 'om_login_tenant')?.value).toBe('tenant-456')
      expect(getCookie(loginResponse, 'session_token')?.maxAge).toBe(0)
    })
  })

  describe('redirectToPreparing (success transition)', () => {
    it('clears auth_token and session_token', () => {
      const response = redirectToPreparing('https://app.example.com', 'tenant-123')
      expect(getCookie(response, 'auth_token')?.value).toBe('')
      expect(getCookie(response, 'auth_token')?.maxAge).toBe(0)
      expect(getCookie(response, 'session_token')?.value).toBe('')
      expect(getCookie(response, 'session_token')?.maxAge).toBe(0)
    })

    it('expires the super-admin scope-selection cookies (GHSA-6729)', () => {
      const response = redirectToPreparing('https://app.example.com', 'tenant-123')
      for (const cookieName of SCOPE_COOKIES) {
        expect(getCookie(response, cookieName)?.value).toBe('')
        expect(getCookie(response, cookieName)?.maxAge).toBe(0)
      }
    })

    it('sets om_login_tenant to the provisioned tenant id', () => {
      const response = redirectToPreparing('https://app.example.com', 'tenant-123')
      const tenantCookie = getCookie(response, 'om_login_tenant')
      expect(tenantCookie?.value).toBe('tenant-123')
      expect(tenantCookie?.maxAge).toBeGreaterThan(0)
    })

    it('clears om_login_tenant when no tenant id is provided', () => {
      const response = redirectToPreparing('https://app.example.com', null)
      expect(getCookie(response, 'om_login_tenant')?.value).toBe('')
      expect(getCookie(response, 'om_login_tenant')?.maxAge).toBe(0)
    })
  })

  describe('redirectToLogin (success transition)', () => {
    it('clears auth_token and session_token', () => {
      const response = redirectToLogin('https://app.example.com', 'tenant-123')
      expect(getCookie(response, 'auth_token')?.value).toBe('')
      expect(getCookie(response, 'auth_token')?.maxAge).toBe(0)
      expect(getCookie(response, 'session_token')?.value).toBe('')
      expect(getCookie(response, 'session_token')?.maxAge).toBe(0)
    })

    it('expires the super-admin scope-selection cookies (GHSA-6729)', () => {
      const response = redirectToLogin('https://app.example.com', 'tenant-123')
      for (const cookieName of SCOPE_COOKIES) {
        expect(getCookie(response, cookieName)?.value).toBe('')
        expect(getCookie(response, cookieName)?.maxAge).toBe(0)
      }
    })

    it('sets om_login_tenant to the provisioned tenant id', () => {
      const response = redirectToLogin('https://app.example.com', 'tenant-123')
      expect(getCookie(response, 'om_login_tenant')?.value).toBe('tenant-123')
    })
  })
})
