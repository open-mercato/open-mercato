import crypto from 'node:crypto'
import { normalizeDomain } from './domains'

export const SSO_HRD_BINDING_COOKIE = 'sso_hrd_binding'

const ALGORITHM = 'aes-256-gcm'
const IV_LENGTH = 12
const TAG_LENGTH = 16
const DEFAULT_TTL_MS = 5 * 60 * 1000
const HKDF_SALT = Buffer.from('open-mercato-sso-hrd-binding-v1')
const HKDF_INFO = Buffer.from('sso-hrd-initiation-binding')

export interface SsoInitiationBinding {
  configId: string
  domain: string
  tenantId: string | null
  requestedTenantId: string | null
  issuedAt: number
  expiresAt: number
  nonce: string
}

function getBindingSecret(): string {
  const secret = process.env.SSO_STATE_SECRET || process.env.JWT_SECRET
  if (!secret) throw new Error('[internal] SSO_STATE_SECRET or JWT_SECRET must be set')
  return secret
}

function deriveKey(secret: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', secret, HKDF_SALT, HKDF_INFO, 32))
}

export function createInitiationBinding(params: {
  configId: string
  domain: string
  tenantId: string | null
  requestedTenantId?: string | null
  nowMs?: number
  ttlMs?: number
}): SsoInitiationBinding {
  const issuedAt = params.nowMs ?? Date.now()
  const ttlMs = params.ttlMs ?? DEFAULT_TTL_MS
  return {
    configId: params.configId,
    domain: normalizeDomain(params.domain),
    tenantId: params.tenantId ?? null,
    requestedTenantId: params.requestedTenantId ?? null,
    issuedAt,
    expiresAt: issuedAt + ttlMs,
    nonce: crypto.randomBytes(16).toString('base64url'),
  }
}

export function encryptInitiationBinding(payload: SsoInitiationBinding): string {
  const key = deriveKey(getBindingSecret())
  const iv = crypto.randomBytes(IV_LENGTH)
  const json = JSON.stringify(payload)

  const cipher = crypto.createCipheriv(ALGORITHM, key, iv)
  const ciphertext = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()

  return Buffer.concat([iv, tag, ciphertext]).toString('base64url')
}

export function decryptInitiationBinding(
  token: string,
  nowMs: number = Date.now(),
): SsoInitiationBinding | null {
  try {
    if (!token || typeof token !== 'string') return null
    const key = deriveKey(getBindingSecret())
    const combined = Buffer.from(token, 'base64url')
    if (combined.length < IV_LENGTH + TAG_LENGTH) return null

    const iv = combined.subarray(0, IV_LENGTH)
    const tag = combined.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH)
    const ciphertext = combined.subarray(IV_LENGTH + TAG_LENGTH)

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv)
    decipher.setAuthTag(tag)
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')

    const parsed = JSON.parse(decrypted) as Partial<SsoInitiationBinding>
    if (
      typeof parsed.configId !== 'string' ||
      !parsed.configId ||
      typeof parsed.domain !== 'string' ||
      !parsed.domain ||
      typeof parsed.expiresAt !== 'number' ||
      typeof parsed.issuedAt !== 'number' ||
      typeof parsed.nonce !== 'string' ||
      !parsed.nonce
    ) {
      return null
    }
    if (parsed.expiresAt < nowMs) return null

    return {
      configId: parsed.configId,
      domain: normalizeDomain(parsed.domain),
      tenantId: typeof parsed.tenantId === 'string' && parsed.tenantId ? parsed.tenantId : null,
      requestedTenantId:
        typeof parsed.requestedTenantId === 'string' && parsed.requestedTenantId
          ? parsed.requestedTenantId
          : null,
      issuedAt: parsed.issuedAt,
      expiresAt: parsed.expiresAt,
      nonce: parsed.nonce,
    }
  } catch {
    return null
  }
}
