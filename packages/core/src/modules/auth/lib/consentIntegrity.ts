import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ConsentAction } from './consentTypes'

const logger = createLogger('auth').child({ component: 'consent-integrity' })

export type ConsentHashInput = {
  userId: string
  consentType: string
  isGranted: boolean
  grantedAt: Date | string | null | undefined
  withdrawnAt?: Date | string | null | undefined
  ipAddress: string | null | undefined
  source: string | null | undefined
}

export type ConsentStateHashInput = ConsentHashInput & {
  tenantId?: string | null
  documentId?: string | null
  documentKind?: string | null
  documentVersion?: number | null
  documentContentHash?: string | null
}

export type ConsentEventHashInput = {
  labelKey?: string | null
  labelHash?: string | null
  subjectRef: string
  tenantId?: string | null
  consentType: string
  action: ConsentAction
  occurredAt: Date | string
  source?: string | null
  documentId?: string | null
  documentKind?: string | null
  documentVersion?: number | null
  documentContentHash?: string | null
}

const DEV_ONLY_SECRET = 'om-consent-integrity-dev-only-secret'
const LEGACY_V1_HEX_RE = /^[0-9a-f]{64}$/i
const STATE_V2_PREFIX = 'v2:'
const EVENT_V1_PREFIX = 'cev1:'
let missingSecretWarned = false

function getSecret(): string {
  const secret = process.env.CONSENT_INTEGRITY_SECRET
    || process.env.AUTH_SECRET
    || process.env.NEXTAUTH_SECRET
    || process.env.JWT_SECRET
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        '[consentIntegrity] No CONSENT_INTEGRITY_SECRET/AUTH_SECRET/NEXTAUTH_SECRET/JWT_SECRET set. ' +
        'Refusing to compute or verify consent integrity hashes in production without a real secret.',
      )
    }
    if (!missingSecretWarned) {
      missingSecretWarned = true
      logger.warn('No CONSENT_INTEGRITY_SECRET/AUTH_SECRET/NEXTAUTH_SECRET/JWT_SECRET set — using insecure dev-only default. Set a secret before deploying to production.')
    }
    return DEV_ONLY_SECRET
  }
  return secret
}

function normalizeDate(date: Date | string | null | undefined): string {
  if (!date) return ''
  const d = typeof date === 'string' ? new Date(date) : date
  return d.toISOString()
}

function normalizeDateOrNull(date: Date | string | null | undefined): string | null {
  if (!date) return null
  const d = typeof date === 'string' ? new Date(date) : date
  return d.toISOString()
}

function safeCompare(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8')
  const actualBuf = Buffer.from(actual, 'utf8')
  if (expectedBuf.length !== actualBuf.length) return false
  return timingSafeEqual(expectedBuf, actualBuf)
}

/**
 * Legacy v1 consent projection seal builder — FROZEN byte-for-byte for verifying pre-existing rows.
 *
 * @deprecated Use `computeConsentStateIntegrityHash` (v2) for projection state rows
 * or `computeConsentEventIntegrityHash` (cev1) for append-only ledger rows. earliest-removal=0.13.0
 */
export function computeConsentIntegrityHash(input: ConsentHashInput): string {
  const payload = [
    input.userId,
    input.consentType,
    String(input.isGranted),
    normalizeDate(input.grantedAt),
    normalizeDate(input.withdrawnAt),
    input.ipAddress ?? '',
    input.source ?? '',
  ].join('|')

  return createHmac('sha256', getSecret()).update(payload).digest('hex')
}

export function buildConsentStateV2Payload(input: ConsentStateHashInput): string {
  return JSON.stringify([
    'om-consent-state.v2',
    input.userId,
    input.tenantId ?? null,
    input.consentType,
    String(input.isGranted),
    normalizeDateOrNull(input.grantedAt),
    normalizeDateOrNull(input.withdrawnAt),
    input.ipAddress ?? null,
    input.source ?? null,
    input.documentId ?? null,
    input.documentKind ?? null,
    input.documentVersion ?? null,
    input.documentContentHash ?? null,
  ])
}

export function computeConsentStateIntegrityHash(input: ConsentStateHashInput): string {
  const payload = buildConsentStateV2Payload(input)
  return `${STATE_V2_PREFIX}${createHmac('sha256', getSecret()).update(payload).digest('hex')}`
}

/**
 * Builds the canonical JSON payload for a `cev1` consent-event seal.
 * Deliberately excludes `userId`, `ipAddress`, and free-form text so Art. 17 erasure
 * can clear `ip_address` and destroy the `consent_subjects` salt without ever invalidating
 * or recomputing a seal.
 */
export function buildConsentEventV1Payload(input: ConsentEventHashInput): string {
  return JSON.stringify([
    'om-consent-event.v1',
    input.subjectRef,
    input.tenantId ?? null,
    input.consentType,
    input.action,
    normalizeDateOrNull(input.occurredAt),
    input.source ?? null,
    input.documentId ?? null,
    input.documentKind ?? null,
    input.documentVersion ?? null,
    input.documentContentHash ?? null,
  ])
}

export function computeConsentEventIntegrityHash(input: ConsentEventHashInput): string {
  const legacyPayload = buildConsentEventV1Payload(input)
  const hasLabel = input.labelKey != null || input.labelHash != null
  const payload = hasLabel
    ? JSON.stringify(['om-consent-event.v2', legacyPayload, input.labelKey ?? null, input.labelHash ?? null])
    : legacyPayload
  const prefix = hasLabel ? 'cev2:' : EVENT_V1_PREFIX
  return `${prefix}${createHmac('sha256', getSecret()).update(payload).digest('hex')}`
}

export function verifyConsentIntegrityHash(
  input: ConsentStateHashInput,
  hash: string | null | undefined,
): boolean {
  if (!hash) return false
  // Ensure secret presence is enforced in production before inspecting prefix.
  getSecret()
  if (hash.startsWith(STATE_V2_PREFIX)) {
    const expected = computeConsentStateIntegrityHash(input)
    return safeCompare(expected, hash)
  }
  if (LEGACY_V1_HEX_RE.test(hash)) {
    const expected = computeConsentIntegrityHash(input)
    return safeCompare(expected, hash)
  }
  return false
}

export function verifyConsentEventIntegrityHash(
  input: ConsentEventHashInput,
  hash: string | null | undefined,
): boolean {
  if (!hash) return false
  getSecret()
  const expected = computeConsentEventIntegrityHash(input)
  return safeCompare(expected, hash)
}

export function generateConsentSubjectSalt(): string {
  return randomBytes(32).toString('base64')
}

export function deriveConsentSubjectRef(saltBase64: string, userId: string): string {
  const saltBytes = Buffer.from(saltBase64, 'base64')
  if (saltBytes.length !== 32) {
    throw new Error('[consentIntegrity] Invalid consent subject salt: expected 32 decoded bytes')
  }
  return createHmac('sha256', saltBytes).update(userId.toLowerCase()).digest('hex')
}
