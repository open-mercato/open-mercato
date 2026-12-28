import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { LockMode, type FilterQuery, type RequiredEntityData } from '@mikro-orm/core'
import { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { SsoConfig, ScimToken, SsoDomainProof } from '../data/entities'
import type { SsoConfigAdminCreateInput, SsoConfigAdminUpdateInput, SsoConfigListQuery } from '../data/validators'
import { emitSsoEvent } from '../events'
import { validateDomain, normalizeDomain, uniqueDomains, checkDomainLimit, MAX_DOMAINS_PER_CONFIG, type DomainValidationResult } from '../lib/domains'
import {
  normalizeClientIdForComparison,
  normalizeIssuerForComparison,
  requiresClientSecretReentry,
} from '../lib/config-identity'
import type { SsoProviderRegistry } from '../lib/registry'
import { isBrandedSsoHttpError, type SsoErrorTranslation, type SsoErrorTranslationParams } from '../lib/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { SsoAuthorizationService } from './ssoAuthorizationService'
import { normalizeAssuranceValues } from '../lib/mfa-assurance'
import {
  DOMAIN_CHALLENGE_TTL_MS,
  challengeRecordName,
  createDefaultDnsTxtResolver,
  deriveChallengeValue,
  isDomainOwnershipEnforced,
  lookupTxtRecords,
  txtRecordsContain,
  type DnsTxtResolver,
} from '../lib/domain-ownership'
import {
  findActiveProof,
  findVerifiedClaim,
  hasVerifiedOwnedDomain,
  releaseDomainProofs,
  resolveDomainProofStatus,
  type DomainProofStatus,
} from '../lib/domain-proofs'

const logger = createLogger('sso').child({ component: 'config' })

type SsoConfigWriteContext = {
  container: AwilixContainer
  request: Request
}

async function enforceConfigVersion(config: SsoConfig, context?: SsoConfigWriteContext): Promise<void> {
  if (!context) return

  await enforceCommandOptimisticLockWithGuards(context.container, {
    resourceKind: 'sso.sso_config',
    resourceId: config.id,
    current: config.updatedAt,
    request: context.request,
  })
}

function reportSsoEventFailure(eventError: unknown): void {
  logger.error('SSO event emit failed', { err: eventError })
  try {
    getTelemetryRuntime()?.reportError(eventError, { module: 'sso', code: 'sso.event_emit_failed' })
  } catch (telemetryError) {
    logger.warn('SSO telemetry reporting failed', { err: telemetryError })
  }
}

export interface SsoAdminScope {
  actorUserId?: string | null
  isSuperAdmin: boolean
  organizationId: string | null
  tenantId: string | null
}

export interface SsoConfigPublic {
  id: string
  name: string | null
  tenantId: string | null
  organizationId: string
  protocol: string
  issuer: string | null
  clientId: string | null
  hasClientSecret: boolean
  allowedDomains: string[]
  jitEnabled: boolean
  autoLinkByEmail: boolean
  isActive: boolean
  ssoRequired: boolean
  appRoleMappings: Record<string, string>
  mfaAssuranceAcrValues: string[]
  mfaAssuranceAmrValues: string[]
  createdAt: Date
  updatedAt: Date
}

export type DomainCheckResult = 'verified' | 'not_found' | 'mismatch' | 'unavailable' | 'expired'

export interface SsoDomainVerificationView {
  domain: string
  status: DomainProofStatus
  recordName: string
  recordValue: string | null
  challengeVersion: string | null
  challengeExpiresAt: Date | null
  verifiedAt: Date | null
  lastCheckedAt: Date | null
  lastCheckResult: string | null
  updatedAt: Date | null
}

export interface SsoDomainVerificationState {
  ownershipEnforced: boolean
  domains: string[]
  verification: SsoDomainVerificationView[]
}

const inFlightDomainChecks = new Set<string>()

export class SsoConfigService {
  constructor(
    private em: EntityManager,
    private ssoProviderRegistry: SsoProviderRegistry,
    private ssoAuthorizationService?: SsoAuthorizationService,
    private ssoDnsTxtResolver?: DnsTxtResolver,
  ) {}

  async list(scope: SsoAdminScope, query: SsoConfigListQuery): Promise<{
    items: SsoConfigPublic[]
    total: number
    totalPages: number
  }> {
    const where: FilterQuery<SsoConfig> = { deletedAt: null }

    if (!scope.isSuperAdmin) {
      if (!scope.organizationId) {
        throw new SsoConfigError('Organization context is required', 403, { key: 'sso.errors.organizationRequired' })
      }
      where.organizationId = scope.organizationId
    } else {
      if (query.organizationId) where.organizationId = query.organizationId
      if (query.tenantId) where.tenantId = query.tenantId
    }

    if (query.search) {
      const pattern = `%${escapeLikePattern(query.search)}%`
      where.$or = [
        { name: { $ilike: pattern } },
        { issuer: { $ilike: pattern } },
        { clientId: { $ilike: pattern } },
      ]
    }

    const [configs, total] = await this.em.findAndCount(SsoConfig, where, {
      orderBy: { createdAt: 'desc' },
      limit: query.pageSize,
      offset: (query.page - 1) * query.pageSize,
    })

    return {
      items: configs.map((c) => this.toPublic(c)),
      total,
      totalPages: Math.ceil(total / query.pageSize) || 1,
    }
  }

  async getById(scope: SsoAdminScope, id: string): Promise<SsoConfigPublic | null> {
    const where: FilterQuery<SsoConfig> = { id, deletedAt: null }
    if (!scope.isSuperAdmin) {
      if (!scope.organizationId) throw new SsoConfigError('Organization context is required', 403, { key: 'sso.errors.organizationRequired' })
      where.organizationId = scope.organizationId
    }

    const config = await this.em.findOne(SsoConfig, where)
    return config ? this.toPublic(config) : null
  }

  async create(scope: SsoAdminScope, input: SsoConfigAdminCreateInput): Promise<SsoConfigPublic> {
    if (!scope.isSuperAdmin && !scope.organizationId) {
      throw new SsoConfigError('Organization context is required', 403, { key: 'sso.errors.organizationRequired' })
    }
    const result = await this.em.transactional(async (tx) => {
      const orgId = scope.isSuperAdmin ? input.organizationId : scope.organizationId!
      const tenId = scope.isSuperAdmin ? (input.tenantId ?? null) : scope.tenantId

      const existing = await tx.findOne(SsoConfig, {
        organizationId: orgId,
        deletedAt: null,
      })
      if (existing) {
        const { translate } = await resolveTranslations()
        throw new SsoConfigError(
          translate('sso.admin.error.alreadyExists', 'An SSO configuration already exists for this organization'),
          409,
          { key: 'sso.admin.error.alreadyExists' },
        )
      }

      const domains = uniqueDomains(input.allowedDomains)
      for (const domain of domains) {
        const result = validateDomain(domain)
        if (!result.valid) throw invalidDomainError(domain, result)
      }

      await this.authorizeConfiguration(tx, {
        tenantId: tenId,
        organizationId: orgId,
        appRoleMappings: input.appRoleMappings ?? {},
      } as SsoConfig, scope)

      const config = tx.create(SsoConfig, {
        name: input.name,
        tenantId: tenId,
        organizationId: orgId,
        protocol: input.protocol,
        issuer: input.issuer,
        clientId: input.clientId,
        clientSecretEnc: input.clientSecret,
        allowedDomains: domains,
        jitEnabled: input.jitEnabled,
        autoLinkByEmail: input.autoLinkByEmail,
        isActive: false,
        ssoRequired: false,
        appRoleMappings: input.appRoleMappings ?? {},
        mfaAssuranceAcrValues: normalizeAssuranceValues(input.mfaAssuranceAcrValues),
        mfaAssuranceAmrValues: normalizeAssuranceValues(input.mfaAssuranceAmrValues),
        authorizationUserId: scope.actorUserId,
      } as RequiredEntityData<SsoConfig>)

      await tx.persist(config).flush()

      return this.toPublic(config)
    })

    void emitSsoEvent('sso.config.created', {
      id: result.id,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
    }, organizationEventScope(result)).catch(reportSsoEventFailure)

    return result
  }

  async update(scope: SsoAdminScope, id: string, input: SsoConfigAdminUpdateInput, context?: SsoConfigWriteContext): Promise<SsoConfigPublic> {
    const result = await this.em.transactional(async (tx) => {
      const config = await this.resolveConfig(scope, id, tx, true)
      await this.authorizeConfiguration(tx, {
        ...config,
        appRoleMappings: input.appRoleMappings ?? config.appRoleMappings,
      } as SsoConfig, scope)
      await enforceConfigVersion(config, context)

      if (input.jitEnabled === true && await tx.count(ScimToken, { ssoConfigId: id, isActive: true }) > 0) {
        throw new SsoConfigError('Cannot enable JIT provisioning while SCIM directory sync is active. Revoke all SCIM tokens first.', 409, { key: 'sso.errors.jitBlockedByScim' })
      }

      const hasStoredSecret = typeof config.clientSecretEnc === 'string' && config.clientSecretEnc.length > 0
      const hasNewClientSecret = typeof input.clientSecret === 'string' && input.clientSecret.trim().length > 0

      if (requiresClientSecretReentry({
        hasStoredSecret,
        currentIssuer: config.issuer,
        currentClientId: config.clientId,
        nextIssuer: input.issuer,
        nextClientId: input.clientId,
      }) && !hasNewClientSecret) {
        throw new SsoConfigError(
          'Re-enter the client secret when changing the issuer URL or client ID.',
          422,
          { key: 'sso.errors.clientSecretRequiredOnIdentityChange' },
        )
      }

      if (input.clientSecret !== undefined && !hasNewClientSecret) {
        throw new SsoConfigError(
          'Client secret cannot be blank.',
          422,
          { key: 'sso.errors.clientSecretEmpty' },
        )
      }

      const issuerChanged = input.issuer !== undefined
        && normalizeIssuerForComparison(input.issuer) !== normalizeIssuerForComparison(config.issuer)
      const clientIdChanged = input.clientId !== undefined
        && normalizeClientIdForComparison(input.clientId) !== normalizeClientIdForComparison(config.clientId)

      config.authorizationUserId = scope.actorUserId
      if (input.name !== undefined) config.name = input.name
      if (input.protocol !== undefined) config.protocol = input.protocol
      if (input.issuer !== undefined && issuerChanged) config.issuer = input.issuer.trim()
      if (input.clientId !== undefined && clientIdChanged) config.clientId = input.clientId
      if (input.jitEnabled !== undefined) config.jitEnabled = input.jitEnabled
      if (input.autoLinkByEmail !== undefined) config.autoLinkByEmail = input.autoLinkByEmail
      if (input.appRoleMappings !== undefined) config.appRoleMappings = input.appRoleMappings
      if (input.mfaAssuranceAcrValues !== undefined) config.mfaAssuranceAcrValues = normalizeAssuranceValues(input.mfaAssuranceAcrValues)
      if (input.mfaAssuranceAmrValues !== undefined) config.mfaAssuranceAmrValues = normalizeAssuranceValues(input.mfaAssuranceAmrValues)

      if (input.clientSecret !== undefined) {
        config.clientSecretEnc = input.clientSecret
      }

      await tx.flush()

      return this.toPublic(config)
    })

    void emitSsoEvent('sso.config.updated', {
      id: result.id,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
    }, organizationEventScope(result)).catch(reportSsoEventFailure)

    return result
  }

  async delete(scope: SsoAdminScope, id: string, context?: SsoConfigWriteContext): Promise<void> {
    const config = await this.em.transactional(async (txEm) => {
      const tx = txEm as EntityManager
      await this.lockActiveDomainMutation(tx, id)
      const target = await this.resolveConfig(scope, id, tx, true)
      await this.authorizeFeature(tx, target, scope, 'sso.config.manage')
      await enforceConfigVersion(target, context)

      if (target.isActive) {
        throw new SsoConfigError('Cannot delete an active SSO configuration — deactivate it first', 400, { key: 'sso.admin.error.deleteActive' })
      }

      await this.lockActiveDomains(tx, target.allowedDomains)
      target.deletedAt = new Date()
      await tx.flush()
      await releaseDomainProofs(tx, { ssoConfigId: target.id, actorUserId: scope.actorUserId, reason: 'config_deleted' })
      return target
    })

    void emitSsoEvent('sso.config.deleted', {
      id: config.id,
      tenantId: config.tenantId,
      organizationId: config.organizationId,
    }, organizationEventScope(config)).catch(reportSsoEventFailure)
  }

  async activate(scope: SsoAdminScope, id: string, active: boolean, context?: SsoConfigWriteContext): Promise<SsoConfigPublic> {
    return this.em.transactional(async (txEm) => {
      const tx = txEm as EntityManager
      await this.lockActiveDomainMutation(tx, id)
      const config = await this.resolveConfig(scope, id, tx, true)

      if (active) await this.authorizeConfiguration(tx, config, scope)
      else await this.authorizeFeature(tx, config, scope, 'sso.config.manage')
      await enforceConfigVersion(config, context)

      if (active) {
        if (config.allowedDomains.length === 0) {
          throw new SsoConfigError('Cannot activate SSO configuration with no allowed domains', 400, { key: 'sso.admin.error.noDomainsForActivation' })
        }

        await this.lockActiveDomains(tx, config.allowedDomains)
        if (isDomainOwnershipEnforced()) {
          if (!await hasVerifiedOwnedDomain(tx, config)) {
            throw new SsoConfigError('Cannot activate SSO configuration without a verified domain', 400, { key: 'sso.errors.noVerifiedDomainForActivation' })
          }
        } else {
          await this.assertActiveDomainAvailability(tx, config.allowedDomains, config.id)
        }

        const testResult = await this.testConnectionInternal(config)
        if (!testResult.ok) {
          throw new SsoConfigError(`Cannot activate — discovery failed: ${testResult.error}`, 400, {
            key: 'sso.errors.activationDiscoveryFailed',
            params: { error: testResult.error ?? '' },
          })
        }
      }

      if (active) config.authorizationUserId = scope.actorUserId
      const wasActive = config.isActive
      config.isActive = active
      await tx.flush()

      if (active && !wasActive) {
        void emitSsoEvent('sso.config.activated', {
          id: config.id,
          tenantId: config.tenantId,
          organizationId: config.organizationId,
        }, organizationEventScope(config)).catch(reportSsoEventFailure)
      } else if (!active && wasActive) {
        void emitSsoEvent('sso.config.deactivated', {
          id: config.id,
          tenantId: config.tenantId,
          organizationId: config.organizationId,
        }, organizationEventScope(config)).catch(reportSsoEventFailure)
      }

      return this.toPublic(config)
    })
  }

  async testConnection(scope: SsoAdminScope, id: string): Promise<{ ok: boolean; error?: string }> {
    const config = await this.resolveConfig(scope, id)
    return this.testConnectionInternal(config)
  }

  async addDomain(scope: SsoAdminScope, id: string, domain: string, context?: SsoConfigWriteContext): Promise<SsoConfigPublic> {
    const normalized = normalizeDomain(domain)
    const validation = validateDomain(normalized)
    if (!validation.valid) throw invalidDomainError(normalized, validation)

    return this.em.transactional(async (txEm) => {
      const tx = txEm as EntityManager
      await this.lockActiveDomainMutation(tx, id, [normalized])
      const config = await this.resolveConfig(scope, id, tx, true)

      await this.authorizeConfiguration(tx, config, scope)
      await enforceConfigVersion(config, context)

      if (config.allowedDomains.some((d) => normalizeDomain(d) === normalized)) {
        return this.toPublic(config)
      }

      const limitCheck = checkDomainLimit(config.allowedDomains.length, 1)
      if (!limitCheck.ok) {
        throw new SsoConfigError(limitCheck.error!, 400, {
          key: 'sso.admin.wizard.domain.limit',
          params: { max: MAX_DOMAINS_PER_CONFIG },
        })
      }

      if (config.isActive && !isDomainOwnershipEnforced()) {
        await this.assertActiveDomainAvailability(tx, [...config.allowedDomains, normalized], config.id)
      }

      config.authorizationUserId = scope.actorUserId
      config.allowedDomains = [...config.allowedDomains, normalized]
      await tx.flush()

      void emitSsoEvent('sso.domain.added', {
        id: config.id,
        tenantId: config.tenantId,
        organizationId: config.organizationId,
        domain: normalized,
      }, organizationEventScope(config)).catch(reportSsoEventFailure)

      return this.toPublic(config)
    })
  }

  async removeDomain(scope: SsoAdminScope, id: string, domain: string, context?: SsoConfigWriteContext): Promise<SsoConfigPublic> {
    const normalized = normalizeDomain(domain)
    const result = await this.em.transactional(async (tx) => {
      const config = await this.resolveConfig(scope, id, tx, true)
      await this.authorizeConfiguration(tx, config, scope)
      await enforceConfigVersion(config, context)
      config.authorizationUserId = scope.actorUserId

      config.allowedDomains = config.allowedDomains.filter((d) => normalizeDomain(d) !== normalized)
      await tx.flush()
      await releaseDomainProofs(tx as EntityManager, {
        ssoConfigId: config.id,
        domain: normalized,
        actorUserId: scope.actorUserId,
        reason: 'domain_removed',
      })

      return this.toPublic(config)
    })

    void emitSsoEvent('sso.domain.removed', {
      id: result.id,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      domain: normalized,
    }, organizationEventScope(result)).catch(reportSsoEventFailure)

    return result
  }

  async getDomainVerification(scope: SsoAdminScope, id: string): Promise<SsoDomainVerificationState> {
    const config = await this.resolveConfig(scope, id)
    const domains = uniqueDomains(config.allowedDomains)
    const proofs = domains.length > 0
      ? await this.em.find(SsoDomainProof, { ssoConfigId: config.id, domain: { $in: domains }, releasedAt: null })
      : []
    const byDomain = new Map(proofs.map((proof) => [proof.domain, proof]))
    return {
      ownershipEnforced: isDomainOwnershipEnforced(),
      domains: config.allowedDomains,
      verification: domains.map((domain) => this.toVerificationView(config, domain, byDomain.get(domain) ?? null)),
    }
  }

  async issueDomainChallenge(scope: SsoAdminScope, id: string, domain: string): Promise<SsoDomainVerificationView> {
    const normalized = normalizeDomain(domain)
    return this.em.transactional(async (txEm) => {
      const tx = txEm as EntityManager
      await this.lockActiveDomainMutation(tx, id, [normalized])
      const config = await this.resolveConfig(scope, id, tx, true)
      await this.authorizeConfiguration(tx, config, scope)
      this.assertConfiguredDomain(config, normalized)

      let proof = await findActiveProof(tx, config.id, normalized)
      if (proof?.verifiedAt) return this.toVerificationView(config, normalized, proof)

      const now = new Date()
      if (!proof) {
        proof = tx.create(SsoDomainProof, {
          ssoConfigId: config.id,
          tenantId: config.tenantId ?? null,
          organizationId: config.organizationId,
          domain: normalized,
          createdAt: now,
          updatedAt: now,
        } as RequiredEntityData<SsoDomainProof>)
        tx.persist(proof)
      }
      proof.challengeIssuedAt = now
      proof.challengeExpiresAt = new Date(now.getTime() + DOMAIN_CHALLENGE_TTL_MS)
      proof.lastCheckedAt = null
      proof.lastCheckResult = null
      await tx.flush()

      void emitSsoEvent('sso.domain.challenge_issued', {
        id: config.id,
        tenantId: config.tenantId,
        organizationId: config.organizationId,
        domain: normalized,
      }).catch(reportSsoEventFailure)

      return this.toVerificationView(config, normalized, proof)
    })
  }

  async verifyDomain(
    scope: SsoAdminScope,
    id: string,
    domain: string,
    expectedChallengeVersion?: string | null,
  ): Promise<{ result: DomainCheckResult; verification: SsoDomainVerificationView }> {
    const normalized = normalizeDomain(domain)
    const { config, proof } = await this.em.transactional(async (txEm) => {
      const tx = txEm as EntityManager
      const target = await this.resolveConfig(scope, id, tx)
      await this.authorizeConfiguration(tx, target, scope)
      this.assertConfiguredDomain(target, normalized)
      return { config: target, proof: await findActiveProof(tx, target.id, normalized) }
    })
    if (proof?.verifiedAt) return { result: 'verified', verification: this.toVerificationView(config, normalized, proof) }
    if (!proof?.challengeIssuedAt) {
      throw new SsoConfigError('Request a verification record before checking DNS', 400, { key: 'sso.errors.domainChallengeMissing' })
    }
    const challengeVersion = proof.challengeIssuedAt.toISOString()
    if (expectedChallengeVersion && expectedChallengeVersion !== challengeVersion) {
      throw new SsoConfigError('The verification record changed. Reload and try again.', 409, { key: 'sso.errors.domainProofStale' })
    }
    if (inFlightDomainChecks.has(proof.id)) {
      throw new SsoConfigError('A verification check for this domain is already running', 409, { key: 'sso.errors.domainVerificationInProgress' })
    }

    inFlightDomainChecks.add(proof.id)
    let result: DomainCheckResult
    try {
      if (proof.challengeExpiresAt && proof.challengeExpiresAt.getTime() <= Date.now()) {
        result = 'expired'
      } else {
        const expected = deriveChallengeValue({
          proofId: proof.id,
          ssoConfigId: config.id,
          tenantId: config.tenantId ?? null,
          organizationId: config.organizationId,
          domain: normalized,
          challengeIssuedAt: proof.challengeIssuedAt,
        })
        const lookup = await lookupTxtRecords(this.dnsResolver(), challengeRecordName(normalized))
        if (lookup.status === 'found') result = txtRecordsContain(lookup.records, expected) ? 'verified' : 'mismatch'
        else result = lookup.status
      }
    } finally {
      inFlightDomainChecks.delete(proof.id)
    }

    const verification = await this.commitDomainCheck(scope, config.id, normalized, challengeVersion, result)
    return { result, verification }
  }

  async releaseDomainClaim(
    scope: SsoAdminScope,
    domain: string,
    reason: string,
  ): Promise<{ released: number }> {
    if (!scope.isSuperAdmin) {
      throw new SsoConfigError('Only a platform operator can release a verified domain claim', 403, { key: 'sso.errors.domainReleaseForbidden' })
    }
    const trimmedReason = reason.trim()
    if (!trimmedReason) {
      throw new SsoConfigError('A release reason is required', 400, { key: 'sso.errors.domainReleaseReasonRequired' })
    }
    const normalized = normalizeDomain(domain)
    return this.em.transactional(async (txEm) => {
      const tx = txEm as EntityManager
      await this.lockActiveDomains(tx, [normalized])
      const claim = await findVerifiedClaim(tx, normalized)
      if (!claim) {
        throw new SsoConfigError('No verified claim exists for this domain', 404, { key: 'sso.errors.domainClaimNotFound' })
      }
      const released = await releaseDomainProofs(tx, {
        ssoConfigId: claim.ssoConfigId,
        domain: normalized,
        actorUserId: scope.actorUserId,
        reason: `operator_release: ${trimmedReason}`.slice(0, 1000),
      })
      logger.warn('SSO domain claim released by platform operator', {
        domain: normalized,
        ssoConfigId: claim.ssoConfigId,
        actorUserId: scope.actorUserId ?? null,
      })
      void emitSsoEvent('sso.domain.released', {
        id: claim.ssoConfigId,
        tenantId: claim.tenantId ?? null,
        organizationId: claim.organizationId,
        domain: normalized,
        actorUserId: scope.actorUserId ?? null,
        reason: trimmedReason,
      }).catch(reportSsoEventFailure)
      return { released }
    })
  }

  private async commitDomainCheck(
    scope: SsoAdminScope,
    id: string,
    domain: string,
    challengeVersion: string,
    result: DomainCheckResult,
  ): Promise<SsoDomainVerificationView> {
    try {
      return await this.em.transactional(async (txEm) => {
        const tx = txEm as EntityManager
        await this.lockActiveDomainMutation(tx, id, [domain])
        const config = await this.resolveConfig(scope, id, tx, true)
        await this.authorizeConfiguration(tx, config, scope)
        this.assertConfiguredDomain(config, domain)
        const proof = await tx.findOne(
          SsoDomainProof,
          { ssoConfigId: config.id, domain, releasedAt: null },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        )
        if (!proof?.challengeIssuedAt || proof.challengeIssuedAt.toISOString() !== challengeVersion) {
          throw new SsoConfigError('The verification record changed. Reload and try again.', 409, { key: 'sso.errors.domainProofStale' })
        }
        if (proof.verifiedAt) return this.toVerificationView(config, domain, proof)

        const now = new Date()
        proof.lastCheckedAt = now
        proof.lastCheckResult = result
        if (result === 'verified') {
          const existing = await findVerifiedClaim(tx, domain)
          if (existing && existing.id !== proof.id) throw domainVerificationConflict()
          proof.verifiedAt = now
          proof.verifiedByUserId = scope.actorUserId ?? null
        }
        await tx.flush()

        if (result === 'verified') {
          void emitSsoEvent('sso.domain.verified', {
            id: config.id,
            tenantId: config.tenantId,
            organizationId: config.organizationId,
            domain,
          }).catch(reportSsoEventFailure)
        }
        return this.toVerificationView(config, domain, proof)
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw domainVerificationConflict()
      throw error
    }
  }

  private assertConfiguredDomain(config: SsoConfig, domain: string): void {
    if (!config.allowedDomains.some((entry) => normalizeDomain(entry) === domain)) {
      throw new SsoConfigError('Domain is not configured for this SSO configuration', 404, { key: 'sso.errors.domainNotConfigured' })
    }
  }

  private dnsResolver(): DnsTxtResolver {
    return this.ssoDnsTxtResolver ?? createDefaultDnsTxtResolver()
  }

  private toVerificationView(config: SsoConfig, domain: string, proof: SsoDomainProof | null): SsoDomainVerificationView {
    const status = resolveDomainProofStatus(proof)
    const showChallenge = proof?.challengeIssuedAt && status !== 'verified'
    return {
      domain,
      status,
      recordName: challengeRecordName(domain),
      recordValue: showChallenge && proof?.challengeIssuedAt
        ? deriveChallengeValue({
          proofId: proof.id,
          ssoConfigId: config.id,
          tenantId: config.tenantId ?? null,
          organizationId: config.organizationId,
          domain,
          challengeIssuedAt: proof.challengeIssuedAt,
        })
        : null,
      challengeVersion: proof?.challengeIssuedAt ? proof.challengeIssuedAt.toISOString() : null,
      challengeExpiresAt: proof?.challengeExpiresAt ?? null,
      verifiedAt: proof?.verifiedAt ?? null,
      lastCheckedAt: proof?.lastCheckedAt ?? null,
      lastCheckResult: proof?.lastCheckResult ?? null,
      updatedAt: proof?.updatedAt ?? null,
    }
  }

  toPublic(config: SsoConfig): SsoConfigPublic {
    return {
      id: config.id,
      name: config.name ?? null,
      tenantId: config.tenantId ?? null,
      organizationId: config.organizationId,
      protocol: config.protocol,
      issuer: config.issuer ?? null,
      clientId: config.clientId ?? null,
      hasClientSecret: !!config.clientSecretEnc,
      allowedDomains: config.allowedDomains,
      jitEnabled: config.jitEnabled,
      autoLinkByEmail: config.autoLinkByEmail,
      isActive: config.isActive,
      ssoRequired: config.ssoRequired,
      appRoleMappings: config.appRoleMappings ?? {},
      mfaAssuranceAcrValues: normalizeAssuranceValues(config.mfaAssuranceAcrValues),
      mfaAssuranceAmrValues: normalizeAssuranceValues(config.mfaAssuranceAmrValues),
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
    }
  }

  private async resolveConfig(scope: SsoAdminScope, id: string, em: EntityManager = this.em, lock = false): Promise<SsoConfig> {
    const where: FilterQuery<SsoConfig> = { id, deletedAt: null }
    if (!scope.isSuperAdmin) {
      if (!scope.organizationId) throw new SsoConfigError('Organization context is required', 403, { key: 'sso.errors.organizationRequired' })
      where.organizationId = scope.organizationId
    }

    const config = await em.findOne(SsoConfig, where, lock ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : {})
    if (!config) {
      const { translate } = await resolveTranslations()
      throw new SsoConfigError(translate('sso.admin.error.notFound', 'SSO configuration not found'), 404, { key: 'sso.admin.error.notFound' })
    }

    return config
  }

  private async authorizeConfiguration(em: EntityManager, config: SsoConfig, scope: SsoAdminScope): Promise<void> {
    if (!this.ssoAuthorizationService) {
      const { translate } = await resolveTranslations()
      throw forbidden(translate('sso.errors.authorizationDenied', 'SSO authorization is unavailable.'))
    }
    await this.ssoAuthorizationService.assertConfiguration(em, config, scope.actorUserId ?? null)
  }

  private async authorizeFeature(
    em: EntityManager,
    config: SsoConfig,
    scope: SsoAdminScope,
    feature: 'sso.config.manage' | 'sso.scim.manage',
  ): Promise<void> {
    if (!this.ssoAuthorizationService) {
      const { translate } = await resolveTranslations()
      throw forbidden(translate('sso.errors.authorizationDenied', 'SSO authorization is unavailable.'))
    }
    await this.ssoAuthorizationService.assertFeature(em, config, scope.actorUserId ?? null, feature)
  }

  private async testConnectionInternal(config: SsoConfig): Promise<{ ok: boolean; error?: string }> {
    const provider = this.ssoProviderRegistry.resolve(config.protocol)
    if (!provider) {
      const { translate } = await resolveTranslations()
      return {
        ok: false,
        error: translate('sso.errors.providerUnavailable', `No provider for protocol: ${config.protocol}`, { protocol: config.protocol }),
      }
    }

    return provider.validateConfig(config)
  }

  private async lockActiveDomainMutation(em: EntityManager, configId: string, domains: string[] = []): Promise<void> {
    const lockKeys = [
      `sso:sso_config:${configId}`,
      ...uniqueDomains(domains)
        .sort((a, b) => a.localeCompare(b))
        .map((domain) => `sso:allowed_domain:${domain}`),
    ]

    await this.lockKeys(em, lockKeys)
  }

  private async lockActiveDomains(em: EntityManager, domains: string[]): Promise<void> {
    const lockKeys = uniqueDomains(domains)
      .sort((a, b) => a.localeCompare(b))
      .map((domain) => `sso:allowed_domain:${domain}`)
    await this.lockKeys(em, lockKeys)
  }

  private async lockKeys(em: EntityManager, lockKeys: string[]): Promise<void> {
    for (const lockKey of lockKeys) {
      await em.execute('select pg_advisory_xact_lock(hashtext(?::text))', [lockKey])
    }
  }

  private async assertActiveDomainAvailability(
    em: EntityManager,
    domains: string[],
    currentConfigId: string,
  ): Promise<void> {
    const requestedDomains = new Set(uniqueDomains(domains))
    if (requestedDomains.size === 0) return

    const activeConfigs = await findWithDecryption(
      em,
      SsoConfig,
      { isActive: true, deletedAt: null },
      {},
      { tenantId: null },
    )
    const conflictDomain = activeConfigs
      .filter((config) => config.id !== currentConfigId)
      .flatMap((config) => config.allowedDomains.map(normalizeDomain))
      .find((domain) => requestedDomains.has(domain))

    if (conflictDomain) {
      throw new SsoConfigError(
        `SSO domain "${conflictDomain}" is already claimed by another active SSO configuration`,
        409,
        { key: 'sso.errors.domainClaimed', params: { domain: conflictDomain } },
      )
    }
  }
}

const SSO_CONFIG_ERROR_MARKER = Symbol.for('@open-mercato/sso/SsoConfigError')

export class SsoConfigError extends Error {
  readonly [SSO_CONFIG_ERROR_MARKER] = true

  readonly translationKey?: string
  readonly translationParams?: SsoErrorTranslationParams

  constructor(
    message: string,
    public readonly statusCode: number,
    translation?: SsoErrorTranslation,
  ) {
    super(message)
    this.name = 'SsoConfigError'
    this.translationKey = translation?.key
    this.translationParams = translation?.params
  }
}

function domainVerificationConflict(): SsoConfigError {
  return new SsoConfigError('This domain cannot be verified for this configuration', 409, { key: 'sso.errors.domainVerificationConflict' })
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; name?: unknown }
  return candidate.code === '23505' || candidate.name === 'UniqueConstraintViolationException'
}

function invalidDomainError(domain: string, result: DomainValidationResult): SsoConfigError {
  return new SsoConfigError(`Invalid domain "${domain}": ${result.error}`, 400, {
    key: result.errorKey ?? 'sso.errors.domain.invalidFormat',
    params: { domain },
  })
}

export function isSsoConfigError(error: unknown): error is SsoConfigError {
  return error instanceof SsoConfigError || isBrandedSsoHttpError(error, SSO_CONFIG_ERROR_MARKER, 'SsoConfigError')
}
