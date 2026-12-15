/** @jest-environment node */
import {
  AUTH_DEVICE_COOKIE,
  AUTH_DEVICE_COOKIE_MAX_AGE_SECONDS,
  buildAuthDeviceCookieOptions,
  createAuthDeviceToken,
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

  it('builds HttpOnly SameSite=Lax Path=/api/auth 365-day cookie options', () => {
    const opts = buildAuthDeviceCookieOptions()
    expect(opts).toEqual({
      httpOnly: true,
      path: '/api/auth',
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: AUTH_DEVICE_COOKIE_MAX_AGE_SECONDS,
    })
    expect(AUTH_DEVICE_COOKIE_MAX_AGE_SECONDS).toBe(60 * 60 * 24 * 365)
  })
})
