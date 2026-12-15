import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SsoConfig, SsoDomainProof } from '../data/entities'
import { normalizeDomain } from './domains'

export type DomainProofStatus = 'unverified' | 'pending' | 'expired' | 'verified'

export function resolveDomainProofStatus(proof: SsoDomainProof | null | undefined, now = Date.now()): DomainProofStatus {
  if (!proof || proof.releasedAt) return 'unverified'
  if (proof.verifiedAt) return 'verified'
  if (!proof.challengeIssuedAt) return 'unverified'
  if (proof.challengeExpiresAt && proof.challengeExpiresAt.getTime() <= now) return 'expired'
  return 'pending'
}

export async function findActiveProof(em: EntityManager, ssoConfigId: string, domain: string): Promise<SsoDomainProof | null> {
  return em.findOne(SsoDomainProof, { ssoConfigId, domain: normalizeDomain(domain), releasedAt: null })
}

export async function findVerifiedClaim(em: EntityManager, domain: string): Promise<SsoDomainProof | null> {
  return em.findOne(SsoDomainProof, {
    domain: normalizeDomain(domain),
    verifiedAt: { $ne: null },
    releasedAt: null,
  })
}

export async function hasVerifiedOwnedDomain(em: EntityManager, config: Pick<SsoConfig, 'id' | 'allowedDomains'>): Promise<boolean> {
  const domains = config.allowedDomains.map(normalizeDomain)
  if (domains.length === 0) return false
  const count = await em.count(SsoDomainProof, {
    ssoConfigId: config.id,
    domain: { $in: domains },
    verifiedAt: { $ne: null },
    releasedAt: null,
  })
  return count > 0
}

export async function releaseDomainProofs(
  em: EntityManager,
  params: { ssoConfigId: string; domain?: string; actorUserId?: string | null; reason: string },
): Promise<number> {
  const where: Record<string, unknown> = { ssoConfigId: params.ssoConfigId, releasedAt: null }
  if (params.domain) where.domain = normalizeDomain(params.domain)
  const proofs = await em.find(SsoDomainProof, where)
  const now = new Date()
  for (const proof of proofs) {
    proof.releasedAt = now
    proof.releasedByUserId = params.actorUserId ?? null
    proof.releaseReason = params.reason
  }
  if (proofs.length > 0) await em.flush()
  return proofs.length
}

/**
 * The single routing eligibility rule shared by HRD, initiation and callback: the configuration
 * is active, still lists the exact domain, owns the unreleased verified claim for it, and (when a
 * tenant scope is bound) belongs to that tenant.
 */
export async function findEligibleConfigForDomain(
  em: EntityManager,
  params: { domain: string; tenantId?: string | null; configId?: string },
): Promise<SsoConfig | null> {
  const domain = normalizeDomain(params.domain)
  if (!domain) return null
  const claim = await findVerifiedClaim(em, domain)
  if (!claim) return null
  if (params.configId && claim.ssoConfigId !== params.configId) return null
  const config = await findOneWithDecryption(
    em,
    SsoConfig,
    { id: claim.ssoConfigId, isActive: true, deletedAt: null },
    {},
    { tenantId: null },
  )
  if (!config) return null
  if (config.organizationId !== claim.organizationId) return null
  if ((config.tenantId ?? null) !== (claim.tenantId ?? null)) return null
  if (!config.allowedDomains.some((entry) => normalizeDomain(entry) === domain)) return null
  if (params.tenantId && (config.tenantId ?? null) !== params.tenantId) return null
  return config
}
