import { randomBytes, timingSafeEqual } from 'node:crypto'
import { hashAuthToken, hashAuthTokenLegacyCandidates } from '@open-mercato/core/modules/auth/lib/tokenHash'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { withBasePath } from '@open-mercato/shared/lib/url/basePath'

export const AUTH_DEVICE_COOKIE = 'om_device_id'
export const AUTH_DEVICE_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365 // 365 days

const TOKEN_VERSION = 'v1'
const DEVICE_ID_PATTERN = /^[a-f0-9]{32}$/
const MAC_PATTERN = /^[a-f0-9]{64}$/

function computeDeviceTokenMac(deviceId: string): string {
  return hashAuthToken(`om_device_id:${TOKEN_VERSION}:${deviceId}`)
}

function computeDeviceTokenMacCandidates(deviceId: string): string[] {
  const payload = `om_device_id:${TOKEN_VERSION}:${deviceId}`
  const primary = hashAuthToken(payload)
  const legacy = hashAuthTokenLegacyCandidates(payload)
  return legacy.length === 0 ? [primary] : [primary, ...legacy]
}

function readCookieHeaderValues(req: Pick<Request, 'headers'>, cookieName: string): string[] {
  const rawHeader = req.headers.get('cookie')
  if (!rawHeader) return []
  const values: string[] = []
  for (const part of rawHeader.split(';')) {
    const eqIndex = part.indexOf('=')
    if (eqIndex <= 0) continue
    const name = part.slice(0, eqIndex).trim()
    if (name !== cookieName) continue
    const rawValue = part.slice(eqIndex + 1).trim()
    if (!rawValue) continue
    try {
      values.push(decodeURIComponent(rawValue))
    } catch {
      values.push(rawValue)
    }
  }
  return values
}

export function buildAuthDeviceCookieOptions() {
  return {
    httpOnly: true,
    path: withBasePath('/api'),
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
    maxAge: AUTH_DEVICE_COOKIE_MAX_AGE_SECONDS,
  }
}

/**
 * Mint a server-signed device identity token (`v1.<32-hex>.<64-hex-hmac>`).
 * Carries no authentication authority; binds browser device recognition for
 * sign-in activity / new-device alerting to a non-spoofable HttpOnly cookie.
 */
export function createAuthDeviceToken(
  deviceId: string = randomBytes(16).toString('hex'),
): { deviceId: string; token: string } | null {
  if (!DEVICE_ID_PATTERN.test(deviceId)) return null
  try {
    const mac = computeDeviceTokenMac(deviceId)
    if (!MAC_PATTERN.test(mac)) return null
    return { deviceId, token: `${TOKEN_VERSION}.${deviceId}.${mac}` }
  } catch {
    reportTelemetryError(new Error('[internal] Failed to mint auth device token'), {
      module: 'auth',
      code: 'auth.device_cookie.mint_failed',
    })
    return null
  }
}

/**
 * Verify the `om_device_id` cookie using a constant-time HMAC check.
 * Returns the 32-hex deviceId when valid, or `null` if absent, malformed, or tampered.
 */
export function resolveVerifiedDeviceId(req: Pick<Request, 'headers'>): string | null {
  const candidates = readCookieHeaderValues(req, AUTH_DEVICE_COOKIE)
  if (candidates.length === 0) return null
  for (const token of candidates) {
    const parts = token.split('.')
    if (parts.length !== 3) continue
    const [version, deviceId, providedMac] = parts
    if (
      version !== TOKEN_VERSION ||
      !DEVICE_ID_PATTERN.test(deviceId) ||
      !MAC_PATTERN.test(providedMac)
    ) {
      continue
    }
    try {
      const providedBuf = Buffer.from(providedMac, 'hex')
      for (const expectedMac of computeDeviceTokenMacCandidates(deviceId)) {
        if (!MAC_PATTERN.test(expectedMac)) continue
        const expectedBuf = Buffer.from(expectedMac, 'hex')
        if (providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf)) {
          return deviceId
        }
      }
    } catch {
      reportTelemetryError(new Error('[internal] Failed to verify auth device token'), {
        module: 'auth',
        code: 'auth.device_cookie.verify_failed',
      })
      return null
    }
  }
  return null
}

/**
 * Resolve the verified device identity from `req`, or mint a fresh one when absent
 * or invalid. Returns `null` only if token signing fails.
 */
export function resolveOrCreateLoginDevice(
  req: Request,
  carriedDeviceId?: string,
): { deviceId: string; cookieValue: string; isNew: boolean } | null {
  const existingId = resolveVerifiedDeviceId(req) ?? carriedDeviceId
  if (existingId) {
    const refreshed = createAuthDeviceToken(existingId)
    if (!refreshed) return null
    return { deviceId: refreshed.deviceId, cookieValue: refreshed.token, isNew: false }
  }
  const minted = createAuthDeviceToken()
  if (!minted) return null
  return { deviceId: minted.deviceId, cookieValue: minted.token, isNew: true }
}

export function expireLegacyAuthDeviceCookie(response: Response): void {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
  response.headers.append(
    'Set-Cookie',
    `${AUTH_DEVICE_COOKIE}=; Path=${withBasePath('/api/auth')}; Max-Age=0; HttpOnly; SameSite=Lax${secure}`,
  )
}
