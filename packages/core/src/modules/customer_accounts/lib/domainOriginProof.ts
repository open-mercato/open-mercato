import { createHmac, randomBytes } from 'node:crypto'
import { secretEqual } from './secretCompare'

export const DEFAULT_ORIGIN_HEADER_NAME = 'X-Open-Mercato-Origin'
export const DOMAIN_CHECK_NONCE_HEADER = 'x-domain-check-nonce'
const DOMAIN_ORIGIN_PROOF_SUFFIX = '-Proof'
const DOMAIN_ORIGIN_PROOF_DOMAIN = 'om-origin-proof:v1'
const DOMAIN_CHECK_NONCE_PATTERN = /^[0-9a-f]{32,128}$/

export function resolveOriginHeaderName(): string {
  const configured = process.env.CUSTOMER_DOMAIN_ORIGIN_HEADER?.trim()
  return configured ? configured : DEFAULT_ORIGIN_HEADER_NAME
}

export function resolveOriginProofHeaderName(originHeaderName = resolveOriginHeaderName()): string {
  return `${originHeaderName.trim()}${DOMAIN_ORIGIN_PROOF_SUFFIX}`
}

export function createDomainCheckNonce(): string {
  return randomBytes(32).toString('hex')
}

export function isValidDomainCheckNonce(nonce: string | null | undefined): nonce is string {
  return typeof nonce === 'string' && DOMAIN_CHECK_NONCE_PATTERN.test(nonce)
}

export function computeDomainOriginProof(secret: string, hostname: string, nonce: string): string {
  return createHmac('sha256', secret)
    .update(`${DOMAIN_ORIGIN_PROOF_DOMAIN}:${hostname}:${nonce}`)
    .digest('hex')
}

export function verifyDomainOriginProof(
  secret: string,
  hostname: string,
  nonce: string,
  suppliedProof: string | null | undefined,
): boolean {
  if (!secret || !hostname || !isValidDomainCheckNonce(nonce) || typeof suppliedProof !== 'string') {
    return false
  }
  return secretEqual(suppliedProof, computeDomainOriginProof(secret, hostname, nonce))
}
