import crypto from 'node:crypto'
import { normalizeDomain } from './domains'

export const HRD_HANDOFF_TTL_MS = 5 * 60 * 1000
export const HRD_HANDOFF_COOKIE = 'sso_hrd_binding'

export type HrdHandoff = {
  configId: string
  domain: string
  tenantId: string | null
  expiresAt: number
}

type EnvLike = Record<string, string | undefined>

function deriveHandoffKey(env: EnvLike = process.env): Buffer {
  const secret = env.SSO_STATE_SECRET || env.JWT_SECRET
  if (!secret) throw new Error('[internal] SSO_STATE_SECRET or JWT_SECRET must be set')
  return Buffer.from(crypto.hkdfSync(
    'sha256',
    secret,
    Buffer.from('open-mercato-sso-hrd-handoff-v1'),
    Buffer.from('sso-hrd-handoff'),
    32,
  ))
}

function sign(payload: string, env?: EnvLike): string {
  return crypto.createHmac('sha256', deriveHandoffKey(env)).update(payload).digest('base64url')
}

export function issueHrdHandoff(
  binding: { configId: string; domain: string; tenantId: string | null },
  now = Date.now(),
  env?: EnvLike,
): string {
  const payload = Buffer.from(JSON.stringify({
    c: binding.configId,
    d: normalizeDomain(binding.domain),
    t: binding.tenantId,
    e: now + HRD_HANDOFF_TTL_MS,
  })).toString('base64url')
  return `${payload}.${sign(payload, env)}`
}

export function verifyHrdHandoff(token: string | null | undefined, now = Date.now(), env?: EnvLike): HrdHandoff | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return null
  const separator = token.indexOf('.')
  if (separator <= 0 || separator !== token.lastIndexOf('.')) return null
  const payload = token.slice(0, separator)
  const signature = Buffer.from(token.slice(separator + 1))
  let expected: Buffer
  try {
    expected = Buffer.from(sign(payload, env))
  } catch {
    return null
  }
  if (signature.length !== expected.length || !crypto.timingSafeEqual(signature, expected)) return null
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>
    if (typeof decoded.c !== 'string' || typeof decoded.d !== 'string' || typeof decoded.e !== 'number') return null
    if (decoded.t !== null && typeof decoded.t !== 'string') return null
    if (decoded.e <= now) return null
    return { configId: decoded.c, domain: decoded.d, tenantId: (decoded.t as string | null) ?? null, expiresAt: decoded.e }
  } catch {
    return null
  }
}
