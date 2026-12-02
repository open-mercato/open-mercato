import crypto from 'node:crypto'
import type { SsoDomainProof } from '../data/entities'
import { normalizeDomain } from './domains'

export const SSO_DOMAIN_TXT_PREFIX = '_open-mercato-sso'
export const SSO_DOMAIN_CHALLENGE_VALUE_PREFIX = 'open-mercato-sso-verify='

const HKDF_SALT = Buffer.from('open-mercato-sso-domain-proof-v1')
const HKDF_INFO = Buffer.from('sso-domain-txt-challenge')
const CHALLENGE_HEX_LENGTH = 40

export type SsoDomainProofStatus = 'unverified' | 'pending' | 'expired' | 'verified'

export type SsoDomainCheckOutcome =
  | 'verified'
  | 'not_found'
  | 'mismatch'
  | 'dns_error'
  | 'timeout'
  | 'response_too_large'
  | 'expired'
  | 'conflict'

export interface DomainChallengeIdentity {
  ssoConfigId: string
  tenantId: string
  organizationId: string
  normalizedDomain: string
  challengeVersion: number
  expiresAt: Date
}

export interface SsoDomainProofPublic {
  id: string | null
  domain: string
  status: SsoDomainProofStatus
  recordType: 'TXT'
  recordName: string
  recordValue: string | null
  challengeVersion: number
  expiresAt: string | null
  verifiedAt: string | null
  releasedAt: string | null
  lastCheckAt: string | null
  lastCheckStatus: string | null
  updatedAt: string | null
}

function getDomainProofSecret(): string {
  const secret =
    process.env.SSO_DOMAIN_PROOF_SECRET ||
    process.env.SSO_STATE_SECRET ||
    process.env.JWT_SECRET
  if (!secret) {
    throw new Error('[internal] SSO_DOMAIN_PROOF_SECRET, SSO_STATE_SECRET, or JWT_SECRET must be set')
  }
  return secret
}

function deriveChallengeKey(secret: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', secret, HKDF_SALT, HKDF_INFO, 32))
}

export function buildDomainTxtRecordName(domain: string): string {
  return `${SSO_DOMAIN_TXT_PREFIX}.${normalizeDomain(domain)}`
}

export function deriveDomainChallengeValue(
  identity: DomainChallengeIdentity,
  secretOverride?: string,
): string {
  const secret = secretOverride ?? getDomainProofSecret()
  const key = deriveChallengeKey(secret)
  const payload = JSON.stringify([
    'v1',
    identity.ssoConfigId,
    identity.tenantId,
    identity.organizationId,
    normalizeDomain(identity.normalizedDomain),
    identity.challengeVersion,
    identity.expiresAt.toISOString(),
  ])
  const mac = crypto.createHmac('sha256', key).update(payload, 'utf8').digest('hex')
  return `${SSO_DOMAIN_CHALLENGE_VALUE_PREFIX}${mac.slice(0, CHALLENGE_HEX_LENGTH)}`
}

export function computeChallengeDigest(recordValue: string): string {
  return crypto.createHash('sha256').update(recordValue, 'utf8').digest('hex')
}

export function matchesChallengeDigest(
  records: readonly string[],
  expectedDigest: string,
): boolean {
  if (!expectedDigest) return false
  const expectedBuf = Buffer.from(expectedDigest, 'utf8')
  for (const record of records) {
    const candidateDigest = computeChallengeDigest(record)
    const candidateBuf = Buffer.from(candidateDigest, 'utf8')
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return true
    }
  }
  return false
}

export function resolveDomainProofStatus(
  proof: Pick<SsoDomainProof, 'verifiedAt' | 'releasedAt' | 'challengeDigest' | 'expiresAt'> | null | undefined,
  now: Date = new Date(),
): SsoDomainProofStatus {
  if (!proof) return 'unverified'
  if (proof.verifiedAt && !proof.releasedAt) return 'verified'
  if (proof.releasedAt || !proof.challengeDigest || !proof.expiresAt) return 'unverified'
  if (proof.expiresAt.getTime() <= now.getTime()) return 'expired'
  return 'pending'
}

export function toDomainProofPublic(
  domain: string,
  proof: SsoDomainProof | null | undefined,
  now: Date = new Date(),
  options?: { includeRecordValue?: boolean },
): SsoDomainProofPublic {
  const normalized = normalizeDomain(domain)
  const status = resolveDomainProofStatus(proof, now)
  const includeRecordValue = options?.includeRecordValue ?? true

  let recordValue: string | null = null
  if (
    includeRecordValue &&
    status === 'pending' &&
    proof &&
    proof.challengeDigest &&
    proof.expiresAt
  ) {
    try {
      const derived = deriveDomainChallengeValue({
        ssoConfigId: proof.ssoConfigId,
        tenantId: proof.tenantId,
        organizationId: proof.organizationId,
        normalizedDomain: normalized,
        challengeVersion: proof.challengeVersion,
        expiresAt: proof.expiresAt,
      })
      if (matchesChallengeDigest([derived], proof.challengeDigest)) {
        recordValue = derived
      }
    } catch {
      recordValue = null
    }
  }

  return {
    id: proof?.id ?? null,
    domain: normalized,
    status,
    recordType: 'TXT',
    recordName: buildDomainTxtRecordName(normalized),
    recordValue,
    challengeVersion: proof?.challengeVersion ?? 0,
    expiresAt: proof?.expiresAt ? proof.expiresAt.toISOString() : null,
    verifiedAt: proof?.verifiedAt ? proof.verifiedAt.toISOString() : null,
    releasedAt: proof?.releasedAt ? proof.releasedAt.toISOString() : null,
    lastCheckAt: proof?.lastCheckAt ? proof.lastCheckAt.toISOString() : null,
    lastCheckStatus: proof?.lastCheckStatus ?? null,
    updatedAt: proof?.updatedAt ? proof.updatedAt.toISOString() : null,
  }
}
