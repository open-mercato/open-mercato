/** @jest-environment node */
import * as tokenHash from '@open-mercato/core/modules/auth/lib/tokenHash'
import * as telemetryRuntime from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AUTH_DEVICE_COOKIE,
  AUTH_DEVICE_COOKIE_MAX_AGE_SECONDS,
  buildAuthDeviceCookieOptions,
  createAuthDeviceToken,
  expireLegacyAuthDeviceCookie,
  resolveOrCreateLoginDevice,
  resolveVerifiedDeviceId,
} from '../deviceCookie'

describe('deviceCookie', () => {
  it('mints and verifies v1.<32-hex>.<64-hex> tokens via HMAC', () => {
    const minted = createAuthDeviceToken()
    expect(minted).not.toBeNull()
    expect(minted!.deviceId).toMatch(/^[a-f0-9]{32}$/)
    expect(minted!.token).toMatch(/^v1\.[a-f0-9]{32}\.[a-f0-9]{64}$/)

    const req = new Request('http://localhost/api/auth/login', {
      headers: { cookie: `${AUTH_DEVICE_COOKIE}=${minted!.token}` },
    })
    expect(resolveVerifiedDeviceId(req)).toBe(minted!.deviceId)

    const resolved = resolveOrCreateLoginDevice(req)
    expect(resolved).toEqual({
      deviceId: minted!.deviceId,
      cookieValue: minted!.token,
      isNew: false,
    })
  })

  it('rejects absent, malformed, wrong-version, and tampered cookies and mints a fresh deviceId', () => {
    const minted = createAuthDeviceToken()!
    const [version, id, mac] = minted.token.split('.')
    const tamperedMac = `${mac.slice(0, -1)}${mac.endsWith('0') ? '1' : '0'}`
    const badCookies = [
      '',
      `${AUTH_DEVICE_COOKIE}=garbage`,
      `${AUTH_DEVICE_COOKIE}=v2.${id}.${mac}`,
      `${AUTH_DEVICE_COOKIE}=${version}.not-hex.${mac}`,
      `${AUTH_DEVICE_COOKIE}=${version}.${id}.${tamperedMac}`,
      `${AUTH_DEVICE_COOKIE}=${version}.${'a'.repeat(32)}.${mac}`,
    ]

    for (const cookie of badCookies) {
      const req = new Request('http://localhost/api/auth/login', {
        headers: cookie ? { cookie } : {},
      })
      expect(resolveVerifiedDeviceId(req)).toBeNull()
      const created = resolveOrCreateLoginDevice(req)
      expect(created).not.toBeNull()
      expect(created!.isNew).toBe(true)
      expect(created!.deviceId).toMatch(/^[a-f0-9]{32}$/)
      expect(created!.deviceId).not.toBe(id)
    }
  })

  it('builds HttpOnly SameSite=Lax Path=/api 365-day cookie options', () => {
    const opts = buildAuthDeviceCookieOptions()
    expect(opts).toEqual({
      httpOnly: true,
      path: '/api',
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: AUTH_DEVICE_COOKIE_MAX_AGE_SECONDS,
    })
    expect(AUTH_DEVICE_COOKIE_MAX_AGE_SECONDS).toBe(60 * 60 * 24 * 365)
  })

  it('prefixes cookie paths with OM_BASE_PATH when configured', () => {
    const prevBase = process.env.OM_BASE_PATH
    const prevPublic = process.env.NEXT_PUBLIC_OM_BASE_PATH
    delete process.env.NEXT_PUBLIC_OM_BASE_PATH
    process.env.OM_BASE_PATH = '/app'
    try {
      expect(buildAuthDeviceCookieOptions().path).toBe('/app/api')
      const res = new Response(null)
      expireLegacyAuthDeviceCookie(res)
      expect(res.headers.get('set-cookie')).toContain('Path=/app/api/auth;')
    } finally {
      if (prevBase === undefined) delete process.env.OM_BASE_PATH
      else process.env.OM_BASE_PATH = prevBase
      if (prevPublic === undefined) delete process.env.NEXT_PUBLIC_OM_BASE_PATH
      else process.env.NEXT_PUBLIC_OM_BASE_PATH = prevPublic
    }
  })

  it('reports sanitized telemetry on operational minting and verification failures while preserving null fallback', () => {
    const reportSpy = jest.spyOn(telemetryRuntime, 'reportTelemetryError').mockImplementation(() => {})
    const valid = createAuthDeviceToken()!
    expect(reportSpy).not.toHaveBeenCalled()

    // Ordinary malformed / tampered cookies must not trigger operational failure telemetry
    const badReq = new Request('http://localhost/api/auth/login', {
      headers: { cookie: `${AUTH_DEVICE_COOKIE}=v1.${'0'.repeat(32)}.${'f'.repeat(64)}` },
    })
    expect(resolveVerifiedDeviceId(badReq)).toBeNull()
    expect(reportSpy).not.toHaveBeenCalled()

    const hashSpy = jest.spyOn(tokenHash, 'hashAuthToken').mockImplementation(() => {
      throw new Error('HMAC secret unavailable: raw=do-not-leak')
    })
    try {
      expect(createAuthDeviceToken()).toBeNull()
      expect(reportSpy).toHaveBeenCalledTimes(1)
      expect(reportSpy.mock.calls[0][0]).toBeInstanceOf(Error)
      expect((reportSpy.mock.calls[0][0] as Error).message).not.toContain('do-not-leak')
      expect(reportSpy.mock.calls[0][1]).toEqual({
        module: 'auth',
        code: 'auth.device_cookie.mint_failed',
      })

      reportSpy.mockClear()
      const validReq = new Request('http://localhost/api/auth/login', {
        headers: { cookie: `${AUTH_DEVICE_COOKIE}=${valid.token}` },
      })
      expect(resolveVerifiedDeviceId(validReq)).toBeNull()
      expect(reportSpy).toHaveBeenCalledTimes(1)
      expect(reportSpy.mock.calls[0][0]).toBeInstanceOf(Error)
      expect((reportSpy.mock.calls[0][0] as Error).message).not.toContain('do-not-leak')
      expect(reportSpy.mock.calls[0][1]).toEqual({
        module: 'auth',
        code: 'auth.device_cookie.verify_failed',
      })
    } finally {
      hashSpy.mockRestore()
      reportSpy.mockRestore()
    }
  })

  it('verifies a legacy-signed device cookie during transition and re-signs it with AUTH_TOKEN_SECRET', async () => {
    const { createHmac } = await import('node:crypto')
    const prevEnv = {
      AUTH_TOKEN_SECRET: process.env.AUTH_TOKEN_SECRET,
      AUTH_SECRET: process.env.AUTH_SECRET,
      AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT: process.env.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT,
    }
    process.env.AUTH_TOKEN_SECRET = 'n'.repeat(64)
    process.env.AUTH_SECRET = 'l'.repeat(64)
    process.env.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT = new Date(Date.now() + 60 * 60 * 1000).toISOString()

    try {
      const deviceId = 'a'.repeat(32)
      const legacyMac = createHmac('sha256', 'l'.repeat(64)).update(`om_device_id:v1:${deviceId}`).digest('hex')
      const primaryMac = createHmac('sha256', 'n'.repeat(64)).update(`om_device_id:v1:${deviceId}`).digest('hex')
      const req = new Request('http://localhost/api/auth/login', {
        headers: { cookie: `${AUTH_DEVICE_COOKIE}=v1.${deviceId}.${legacyMac}` },
      })

      expect(resolveVerifiedDeviceId(req)).toBe(deviceId)
      const refreshed = resolveOrCreateLoginDevice(req)
      expect(refreshed).toEqual({
        deviceId,
        cookieValue: `v1.${deviceId}.${primaryMac}`,
        isNew: false,
      })
    } finally {
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})
