import { LockMode, type FilterQuery, type RequiredEntityData } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { assertOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { SsoConfig, SsoDomainProof } from '../data/entities'
import { emitSsoEvent } from '../events'
import type { SsoDomainTxtResolver } from '../lib/dns-resolver'
import { getDomainChallengeTtlMs } from '../lib/domain-ownership-policy'
import {
  buildDomainTxtRecordName,
  computeChallengeDigest,
  deriveDomainChallengeValue,
  matchesChallengeDigest,
  toDomainProofPublic,
  type SsoDomainCheckOutcome,
  type SsoDomainProofPublic,
} from '../lib/domain-proof'
import { normalizeDomain, validateDomain, type DomainValidationResult } from '../lib/domains'
import { isBrandedSsoHttpError, type SsoErrorTranslation, type SsoErrorTranslationParams } from '../lib/errors'
import type { SsoAuthorizationService } from './ssoAuthorizationService'
import type { SsoAdminScope } from './ssoConfigService'

const logger = createLogger('sso').child({ component: 'domain-proof' })

const SSO_DOMAIN_PROOF_ERROR_MARKER = Symbol.for('@open-mercato/sso/SsoDomainProofError')

export class SsoDomainProofError extends Error {
  readonly [SSO_DOMAIN_PROOF_ERROR_MARKER] = true
  readonly translationKey?: string
  readonly translationParams?: SsoErrorTranslationParams
  readonly code?: string

  constructor(
    message: string,
    public readonly statusCode: number,
    translation?: SsoErrorTranslation,
    code?: string,
  ) {
    super(message)
    this.name = 'SsoDomainProofError'
    this.translationKey = translation?.key
    this.translationParams = translation?.params
    this.code = code
  }
}

export function isSsoDomainProofError(error: unknown): error is SsoDomainProofError {
  return error instanceof SsoDomainProofError || isBrandedSsoHttpError(error, SSO_DOMAIN_PROOF_ERROR_MARKER, 'SsoDomainProofError')
}

function reportSsoDomainEventFailure(eventError: unknown): void {
  logger.error('SSO domain proof event emit failed', { err: eventError })
  try {
    getTelemetryRuntime()?.reportError(eventError, { module: 'sso', code: 'sso.domain_proof_event_emit_failed' })
  } catch (telemetryError) {
    logger.warn('SSO telemetry reporting failed', { err: telemetryError })
  }
}

function invalidDomainError(domain: string, result: DomainValidationResult): SsoDomainProofError {
  return new SsoDomainProofError(`Invalid domain "${domain}": ${result.error}`, 400, {
    key: result.errorKey ?? 'sso.errors.domain.invalidFormat',
    params: { domain },
  })
}

function isVerifiedDomainUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; constraint?: unknown; message?: unknown; cause?: unknown }
  const code = typeof candidate.code === 'string' ? candidate.code : ''
  const constraint = typeof candidate.constraint === 'string' ? candidate.constraint : ''
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  if (
    code === '23505' &&
    (constraint === 'sso_domain_proofs_verified_domain_unique' ||
      message.includes('sso_domain_proofs_verified_domain_unique'))
  ) {
    return true
  }
  if (candidate.cause && candidate.cause !== error) {
    return isVerifiedDomainUniqueViolation(candidate.cause)
  }
  return false
}

export interface SsoDomainProofMutationOptions {
  expectedUpdatedAt?: string | null
  now?: Date
}

export class SsoDomainProofService {
  private readonly inFlightChecks = new Set<string>()

  constructor(
    private readonly em: EntityManager,
    private readonly ssoDomainTxtResolver: SsoDomainTxtResolver,
    private readonly ssoAuthorizationService?: SsoAuthorizationService,
    private readonly rbacService?: RbacService,
  ) {}

  async listProofsForConfig(
    config: SsoConfig,
    em: EntityManager = this.em,
    now: Date = new Date(),
  ): Promise<SsoDomainProofPublic[]> {
    const normalizedDomains = config.allowedDomains.map(normalizeDomain).filter(Boolean)
    if (normalizedDomains.length === 0) return []

    const rows = await em.find(SsoDomainProof, {
      ssoConfigId: config.id,
      normalizedDomain: { $in: normalizedDomains },
    })
    const byDomain = new Map(rows.map((row) => [normalizeDomain(row.normalizedDomain), row]))
    return normalizedDomains.map((domain) => toDomainProofPublic(domain, byDomain.get(domain) ?? null, now))
  }

  async ensureCandidateProof(
    tx: EntityManager,
    config: SsoConfig,
    domain: string,
    resolvedTenantId: string,
    now: Date = new Date(),
  ): Promise<SsoDomainProof> {
    const normalized = normalizeDomain(domain)
    const existing = await tx.findOne(
      SsoDomainProof,
      { ssoConfigId: config.id, normalizedDomain: normalized },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    )
    if (existing) {
      return existing
    }

    const proof = tx.create(SsoDomainProof, {
      ssoConfigId: config.id,
      tenantId: resolvedTenantId,
      organizationId: config.organizationId,
      normalizedDomain: normalized,
      challengeDigest: null,
      challengeVersion: 0,
      expiresAt: null,
      verifiedAt: null,
      releasedAt: null,
      releasedByUserId: null,
      releaseReason: null,
      lastCheckAt: null,
      lastCheckStatus: null,
      createdAt: now,
      updatedAt: now,
    } as RequiredEntityData<SsoDomainProof>)
    tx.persist(proof)
    return proof
  }

  async releaseProofForConfigDomain(
    tx: EntityManager,
    config: SsoConfig,
    domain: string,
    actorUserId: string | null,
    reason: string,
    now: Date = new Date(),
  ): Promise<SsoDomainProof | null> {
    const normalized = normalizeDomain(domain)
    const proof = await tx.findOne(
      SsoDomainProof,
      { ssoConfigId: config.id, normalizedDomain: normalized },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    )
    if (!proof) return null

    proof.verifiedAt = null
    proof.releasedAt = now
    proof.releasedByUserId = actorUserId
    proof.releaseReason = reason
    proof.challengeDigest = null
    proof.expiresAt = null
    proof.challengeVersion += 1
    proof.updatedAt = now
    return proof
  }

  async releaseAllProofsForConfig(
    tx: EntityManager,
    config: SsoConfig,
    actorUserId: string | null,
    reason: string,
    now: Date = new Date(),
  ): Promise<void> {
    const proofs = await tx.find(
      SsoDomainProof,
      { ssoConfigId: config.id },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    )
    for (const proof of proofs) {
      if (proof.verifiedAt || proof.challengeDigest || !proof.releasedAt) {
        proof.verifiedAt = null
        proof.releasedAt = now
        proof.releasedByUserId = actorUserId
        proof.releaseReason = reason
        proof.challengeDigest = null
        proof.expiresAt = null
        proof.challengeVersion += 1
        proof.updatedAt = now
      }
    }
  }

  async issueChallenge(
    scope: SsoAdminScope,
    configId: string,
    domain: string,
    options: SsoDomainProofMutationOptions = {},
  ): Promise<{ proof: SsoDomainProofPublic; domainProofs: SsoDomainProofPublic[] }> {
    const normalized = normalizeDomain(domain)
    const validation = validateDomain(normalized)
    if (!validation.valid) throw invalidDomainError(normalized, validation)

    const now = options.now ?? new Date()

    const outcome = await this.em.transactional(async (txEm) => {
      const tx = txEm as EntityManager
      await this.lockKey(tx, `sso:sso_config:${configId}`)
      const config = await this.resolveConfig(scope, configId, tx, true)
      const resolvedTenantId = await this.authorizeConfiguration(tx, config, scope)

      if (!config.allowedDomains.some((entry) => normalizeDomain(entry) === normalized)) {
        throw new SsoDomainProofError(
          `Domain "${normalized}" is not configured for this SSO configuration`,
          404,
          { key: 'sso.errors.domainNotFound', params: { domain: normalized } },
        )
      }

      let proof = await tx.findOne(
        SsoDomainProof,
        { ssoConfigId: config.id, normalizedDomain: normalized },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )

      if (options.expectedUpdatedAt) {
        assertOptimisticLock({
          resourceKind: 'sso.domain_proof',
          resourceId: proof?.id ?? config.id,
          expected: options.expectedUpdatedAt,
          current: proof?.updatedAt ?? config.updatedAt,
        })
      }

      if (proof?.verifiedAt && !proof.releasedAt) {
        const domainProofs = await this.listProofsForConfig(config, tx, now)
        return {
          issued: false,
          tenantId: resolvedTenantId,
          organizationId: config.organizationId,
          proof: toDomainProofPublic(normalized, proof, now),
          domainProofs,
        }
      }

      const nextVersion = (proof?.challengeVersion ?? 0) + 1
      const expiresAt = new Date(now.getTime() + getDomainChallengeTtlMs())
      const recordValue = deriveDomainChallengeValue({
        ssoConfigId: config.id,
        tenantId: resolvedTenantId,
        organizationId: config.organizationId,
        normalizedDomain: normalized,
        challengeVersion: nextVersion,
        expiresAt,
      })
      const challengeDigest = computeChallengeDigest(recordValue)

      if (!proof) {
        proof = tx.create(SsoDomainProof, {
          ssoConfigId: config.id,
          tenantId: resolvedTenantId,
          organizationId: config.organizationId,
          normalizedDomain: normalized,
          challengeDigest,
          challengeVersion: nextVersion,
          expiresAt,
          verifiedAt: null,
          releasedAt: null,
          releasedByUserId: null,
          releaseReason: null,
          lastCheckAt: null,
          lastCheckStatus: null,
          createdAt: now,
          updatedAt: now,
        } as RequiredEntityData<SsoDomainProof>)
        tx.persist(proof)
      } else {
        proof.tenantId = resolvedTenantId
        proof.organizationId = config.organizationId
        proof.challengeDigest = challengeDigest
        proof.challengeVersion = nextVersion
        proof.expiresAt = expiresAt
        proof.verifiedAt = null
        proof.releasedAt = null
        proof.releasedByUserId = null
        proof.releaseReason = null
        proof.lastCheckAt = null
        proof.lastCheckStatus = null
        proof.updatedAt = now
      }

      await tx.flush()

      const domainProofs = await this.listProofsForConfig(config, tx, now)
      return {
        issued: true,
        proofId: proof.id,
        tenantId: resolvedTenantId,
        organizationId: config.organizationId,
        proof: toDomainProofPublic(normalized, proof, now),
        domainProofs,
      }
    })

    if (outcome.issued) {
      void emitSsoEvent('sso.domain.challenge_issued', {
        id: outcome.proofId ?? configId,
        configId,
        tenantId: outcome.tenantId,
        organizationId: outcome.organizationId,
        domain: normalized,
      }).catch(reportSsoDomainEventFailure)
    }

    return {
      proof: outcome.proof,
      domainProofs: outcome.domainProofs,
    }
  }

  async verifyChallenge(
    scope: SsoAdminScope,
    configId: string,
    domain: string,
    options: SsoDomainProofMutationOptions = {},
  ): Promise<{
    verified: boolean
    checkOutcome: SsoDomainCheckOutcome
    proof: SsoDomainProofPublic
    domainProofs: SsoDomainProofPublic[]
  }> {
    const normalized = normalizeDomain(domain)
    const validation = validateDomain(normalized)
    if (!validation.valid) throw invalidDomainError(normalized, validation)

    const inFlightKey = `${configId}:${normalized}`
    if (this.inFlightChecks.has(inFlightKey)) {
      throw new SsoDomainProofError(
        'A verification check is already in progress for this domain',
        409,
        { key: 'sso.errors.domainCheckInFlight', params: { domain: normalized } },
        'check_in_flight',
      )
    }

    this.inFlightChecks.add(inFlightKey)
    try {
      const preflightNow = options.now ?? new Date()

      const preflight = await this.em.transactional(async (txEm) => {
        const tx = txEm as EntityManager
        const config = await this.resolveConfig(scope, configId, tx, false)
        const resolvedTenantId = await this.authorizeConfiguration(tx, config, scope)

        if (!config.allowedDomains.some((entry) => normalizeDomain(entry) === normalized)) {
          throw new SsoDomainProofError(
            `Domain "${normalized}" is not configured for this SSO configuration`,
            404,
            { key: 'sso.errors.domainNotFound', params: { domain: normalized } },
          )
        }

        const proof = await tx.findOne(SsoDomainProof, {
          ssoConfigId: config.id,
          normalizedDomain: normalized,
        })

        if (options.expectedUpdatedAt) {
          assertOptimisticLock({
            resourceKind: 'sso.domain_proof',
            resourceId: proof?.id ?? config.id,
            expected: options.expectedUpdatedAt,
            current: proof?.updatedAt ?? config.updatedAt,
          })
        }

        if (proof?.verifiedAt && !proof.releasedAt) {
          const domainProofs = await this.listProofsForConfig(config, tx, preflightNow)
          return {
            kind: 'already_verified' as const,
            proof: toDomainProofPublic(normalized, proof, preflightNow),
            domainProofs,
          }
        }

        if (!proof || proof.releasedAt || !proof.challengeDigest || !proof.expiresAt) {
          throw new SsoDomainProofError(
            'Generate a DNS TXT verification challenge before checking this domain',
            400,
            { key: 'sso.errors.domainChallengeRequired', params: { domain: normalized } },
            'challenge_required',
          )
        }

        if (proof.expiresAt.getTime() <= preflightNow.getTime()) {
          proof.lastCheckAt = preflightNow
          proof.lastCheckStatus = 'expired'
          proof.updatedAt = preflightNow
          await tx.flush()
          const domainProofs = await this.listProofsForConfig(config, tx, preflightNow)
          return {
            kind: 'expired' as const,
            proof: toDomainProofPublic(normalized, proof, preflightNow),
            domainProofs,
          }
        }

        return {
          kind: 'check' as const,
          snapshot: {
            proofId: proof.id,
            tenantId: resolvedTenantId,
            organizationId: config.organizationId,
            challengeVersion: proof.challengeVersion,
            challengeDigest: proof.challengeDigest,
            expiresAt: proof.expiresAt,
          },
        }
      })

      if (preflight.kind === 'already_verified') {
        return {
          verified: true,
          checkOutcome: 'verified',
          proof: preflight.proof,
          domainProofs: preflight.domainProofs,
        }
      }

      if (preflight.kind === 'expired') {
        return {
          verified: false,
          checkOutcome: 'expired',
          proof: preflight.proof,
          domainProofs: preflight.domainProofs,
        }
      }

      const { snapshot } = preflight
      const recordName = buildDomainTxtRecordName(normalized)
      // DNS lookup runs strictly outside the database commit transaction.
      const dnsResult = await this.ssoDomainTxtResolver.resolveTxt(recordName)
      const matched = dnsResult.ok && matchesChallengeDigest(dnsResult.records, snapshot.challengeDigest)

      const commitNow = options.now ?? new Date()
      const committed = await this.em.transactional(async (txEm) => {
        const tx = txEm as EntityManager
        await this.lockKey(tx, `sso:sso_config:${configId}`)
        await this.lockKey(tx, `sso:verified_domain:${normalized}`)

        const config = await this.resolveConfig(scope, configId, tx, true)
        const resolvedTenantId = await this.authorizeConfiguration(tx, config, scope)

        if (!config.allowedDomains.some((entry) => normalizeDomain(entry) === normalized)) {
          throw new SsoDomainProofError(
            'The verification challenge changed or the domain was removed. Reload and try again.',
            409,
            { key: 'sso.errors.domainProofStale', params: { domain: normalized } },
            'stale_proof',
          )
        }

        const proof = await tx.findOne(
          SsoDomainProof,
          { ssoConfigId: config.id, normalizedDomain: normalized },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        )

        if (proof?.verifiedAt && !proof.releasedAt) {
          const domainProofs = await this.listProofsForConfig(config, tx, commitNow)
          return {
            newlyVerified: false,
            verified: true,
            checkOutcome: 'verified' as SsoDomainCheckOutcome,
            tenantId: resolvedTenantId,
            organizationId: config.organizationId,
            proofId: proof.id,
            proof: toDomainProofPublic(normalized, proof, commitNow),
            domainProofs,
          }
        }

        if (
          !proof ||
          proof.id !== snapshot.proofId ||
          proof.tenantId !== resolvedTenantId ||
          proof.organizationId !== config.organizationId ||
          proof.releasedAt != null ||
          proof.challengeVersion !== snapshot.challengeVersion ||
          proof.challengeDigest !== snapshot.challengeDigest ||
          !proof.expiresAt ||
          proof.expiresAt.getTime() !== snapshot.expiresAt.getTime()
        ) {
          throw new SsoDomainProofError(
            'The verification challenge changed while the DNS check was running. Reload and retry.',
            409,
            { key: 'sso.errors.domainProofStale', params: { domain: normalized } },
            'stale_proof',
          )
        }

        if (proof.expiresAt.getTime() <= commitNow.getTime()) {
          proof.lastCheckAt = commitNow
          proof.lastCheckStatus = 'expired'
          proof.updatedAt = commitNow
          await tx.flush()
          const domainProofs = await this.listProofsForConfig(config, tx, commitNow)
          return {
            newlyVerified: false,
            verified: false,
            checkOutcome: 'expired' as SsoDomainCheckOutcome,
            tenantId: resolvedTenantId,
            organizationId: config.organizationId,
            proofId: proof.id,
            proof: toDomainProofPublic(normalized, proof, commitNow),
            domainProofs,
          }
        }

        if (!matched) {
          const failureOutcome: SsoDomainCheckOutcome = dnsResult.ok ? 'mismatch' : dnsResult.code
          proof.lastCheckAt = commitNow
          proof.lastCheckStatus = failureOutcome
          proof.updatedAt = commitNow
          await tx.flush()
          const domainProofs = await this.listProofsForConfig(config, tx, commitNow)
          return {
            newlyVerified: false,
            verified: false,
            checkOutcome: failureOutcome,
            tenantId: resolvedTenantId,
            organizationId: config.organizationId,
            proofId: proof.id,
            proof: toDomainProofPublic(normalized, proof, commitNow),
            domainProofs,
          }
        }

        const existingOwner = await tx.findOne(SsoDomainProof, {
          normalizedDomain: normalized,
          verifiedAt: { $ne: null },
          releasedAt: null,
        })
        if (existingOwner && existingOwner.ssoConfigId !== config.id) {
          throw new SsoDomainProofError(
            'This email domain is already verified by another configuration.',
            409,
            { key: 'sso.errors.domainVerificationConflict', params: { domain: normalized } },
            'domain_already_verified',
          )
        }

        proof.verifiedAt = commitNow
        proof.lastCheckAt = commitNow
        proof.lastCheckStatus = 'verified'
        proof.updatedAt = commitNow
        try {
          await tx.flush()
        } catch (error) {
          if (isVerifiedDomainUniqueViolation(error)) {
            throw new SsoDomainProofError(
              'This email domain is already verified by another configuration.',
              409,
              { key: 'sso.errors.domainVerificationConflict', params: { domain: normalized } },
              'domain_already_verified',
            )
          }
          throw error
        }

        const domainProofs = await this.listProofsForConfig(config, tx, commitNow)
        return {
          newlyVerified: true,
          verified: true,
          checkOutcome: 'verified' as SsoDomainCheckOutcome,
          tenantId: resolvedTenantId,
          organizationId: config.organizationId,
          proofId: proof.id,
          proof: toDomainProofPublic(normalized, proof, commitNow),
          domainProofs,
        }
      })

      if (committed.newlyVerified) {
        void emitSsoEvent('sso.domain.verified', {
          id: committed.proofId,
          configId,
          tenantId: committed.tenantId,
          organizationId: committed.organizationId,
          domain: normalized,
        }).catch(reportSsoDomainEventFailure)
      }

      return {
        verified: committed.verified,
        checkOutcome: committed.checkOutcome,
        proof: committed.proof,
        domainProofs: committed.domainProofs,
      }
    } finally {
      this.inFlightChecks.delete(inFlightKey)
    }
  }

  async releaseClaimBySuperAdmin(
    scope: SsoAdminScope,
    configId: string,
    domain: string,
    reason: string,
    options: SsoDomainProofMutationOptions = {},
  ): Promise<{ released: boolean; proof: SsoDomainProofPublic; domainProofs: SsoDomainProofPublic[] }> {
    const normalized = normalizeDomain(domain)
    const validation = validateDomain(normalized)
    if (!validation.valid) throw invalidDomainError(normalized, validation)

    const trimmedReason = reason.trim()
    if (!trimmedReason) {
      throw new SsoDomainProofError(
        'A release reason is required to release a domain ownership claim.',
        400,
        { key: 'sso.errors.domainReleaseReasonRequired' },
      )
    }

    const now = options.now ?? new Date()

    const outcome = await this.em.transactional(async (txEm) => {
      const tx = txEm as EntityManager
      const actorId = await this.assertAuthoritativeSuperAdmin(tx, scope)

      await this.lockKey(tx, `sso:sso_config:${configId}`)
      await this.lockKey(tx, `sso:verified_domain:${normalized}`)

      const config = await tx.findOne(
        SsoConfig,
        { id: configId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      if (!config) {
        const { translate } = await resolveTranslations()
        throw new SsoDomainProofError(
          translate('sso.admin.error.notFound', 'SSO configuration not found'),
          404,
          { key: 'sso.admin.error.notFound' },
        )
      }

      const proof = await tx.findOne(
        SsoDomainProof,
        { ssoConfigId: config.id, normalizedDomain: normalized },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      if (!proof || (proof.releasedAt && !proof.verifiedAt && !proof.challengeDigest)) {
        throw new SsoDomainProofError(
          `No active domain ownership proof exists for "${normalized}".`,
          404,
          { key: 'sso.errors.domainProofNotFound', params: { domain: normalized } },
        )
      }

      if (options.expectedUpdatedAt) {
        assertOptimisticLock({
          resourceKind: 'sso.domain_proof',
          resourceId: proof.id,
          expected: options.expectedUpdatedAt,
          current: proof.updatedAt,
        })
      }

      proof.verifiedAt = null
      proof.releasedAt = now
      proof.releasedByUserId = actorId
      proof.releaseReason = trimmedReason
      proof.challengeDigest = null
      proof.expiresAt = null
      proof.challengeVersion += 1
      proof.updatedAt = now
      await tx.flush()

      const domainProofs = await this.listProofsForConfig(config, tx, now)
      return {
        proofId: proof.id,
        tenantId: proof.tenantId,
        organizationId: proof.organizationId,
        actorId,
        proof: toDomainProofPublic(normalized, proof, now),
        domainProofs,
      }
    })

    void emitSsoEvent('sso.domain.released', {
      id: outcome.proofId,
      configId,
      tenantId: outcome.tenantId,
      organizationId: outcome.organizationId,
      domain: normalized,
      releasedByUserId: outcome.actorId,
      reason: trimmedReason,
    }).catch(reportSsoDomainEventFailure)

    return {
      released: true,
      proof: outcome.proof,
      domainProofs: outcome.domainProofs,
    }
  }

  async isDomainVerifiedForConfig(
    configId: string,
    domain: string,
    em: EntityManager = this.em,
    expectedScope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<boolean> {
    const normalized = normalizeDomain(domain)
    if (!normalized) return false

    const where: FilterQuery<SsoDomainProof> = {
      ssoConfigId: configId,
      normalizedDomain: normalized,
      verifiedAt: { $ne: null },
      releasedAt: null,
    }
    if (expectedScope?.tenantId) where.tenantId = expectedScope.tenantId
    if (expectedScope?.organizationId) where.organizationId = expectedScope.organizationId

    const count = await em.count(SsoDomainProof, where)
    return count > 0
  }

  async hasAnyVerifiedDomain(config: SsoConfig, em: EntityManager = this.em): Promise<boolean> {
    const normalizedDomains = config.allowedDomains.map(normalizeDomain).filter(Boolean)
    if (normalizedDomains.length === 0) return false

    const where: FilterQuery<SsoDomainProof> = {
      ssoConfigId: config.id,
      organizationId: config.organizationId,
      normalizedDomain: { $in: normalizedDomains },
      verifiedAt: { $ne: null },
      releasedAt: null,
    }
    if (config.tenantId) {
      where.tenantId = config.tenantId
    }

    const count = await em.count(SsoDomainProof, where)
    return count > 0
  }

  private async resolveConfig(
    scope: SsoAdminScope,
    id: string,
    em: EntityManager,
    lock: boolean,
  ): Promise<SsoConfig> {
    const where: FilterQuery<SsoConfig> = { id, deletedAt: null }
    if (!scope.isSuperAdmin) {
      if (!scope.organizationId) {
        throw new SsoDomainProofError('Organization context is required', 403, {
          key: 'sso.errors.organizationRequired',
        })
      }
      where.organizationId = scope.organizationId
    }

    const config = await em.findOne(
      SsoConfig,
      where,
      lock ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : {},
    )
    if (!config) {
      const { translate } = await resolveTranslations()
      throw new SsoDomainProofError(
        translate('sso.admin.error.notFound', 'SSO configuration not found'),
        404,
        { key: 'sso.admin.error.notFound' },
      )
    }

    return config
  }

  private async authorizeConfiguration(
    em: EntityManager,
    config: SsoConfig,
    scope: SsoAdminScope,
  ): Promise<string> {
    if (!this.ssoAuthorizationService) {
      const { translate } = await resolveTranslations()
      throw forbidden(translate('sso.errors.authorizationDenied', 'SSO authorization is unavailable.'))
    }
    return this.ssoAuthorizationService.assertConfiguration(em, config, scope.actorUserId ?? null)
  }

  private async assertAuthoritativeSuperAdmin(
    em: EntityManager,
    scope: SsoAdminScope,
  ): Promise<string> {
    const actorUserId = typeof scope.actorUserId === 'string' ? scope.actorUserId.trim() : ''
    if (
      !actorUserId ||
      actorUserId.startsWith('api_key:') ||
      !this.rbacService ||
      typeof this.rbacService.loadAclWithEntityManager !== 'function'
    ) {
      throw new SsoDomainProofError(
        'Platform super-admin authority is required to release a domain ownership claim.',
        403,
        { key: 'sso.errors.superAdminRequired' },
      )
    }

    const actor = await findOneWithDecryption(
      em,
      User,
      { id: actorUserId, deletedAt: null, kind: 'human', isConfirmed: true },
      { refresh: true },
      { tenantId: null, organizationId: null },
    )
    if (!actor) {
      throw new SsoDomainProofError(
        'Platform super-admin authority is required to release a domain ownership claim.',
        403,
        { key: 'sso.errors.superAdminRequired' },
      )
    }

    const acl = await this.rbacService.loadAclWithEntityManager(em, actor.id, {
      tenantId: actor.tenantId ?? null,
      organizationId: actor.organizationId ?? null,
    })
    if (!acl.isSuperAdmin) {
      throw new SsoDomainProofError(
        'Platform super-admin authority is required to release a domain ownership claim.',
        403,
        { key: 'sso.errors.superAdminRequired' },
      )
    }

    return actor.id
  }

  private async lockKey(em: EntityManager, lockKey: string): Promise<void> {
    await em.getConnection().execute('select pg_advisory_xact_lock(hashtext(?::text))', [lockKey])
  }
}
