import crypto from 'node:crypto'
import { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { User } from '@open-mercato/core/modules/auth/data/entities'
import type { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { SsoConfig, SsoDomainProof } from '../data/entities'
import type { SsoProviderRegistry } from '../lib/registry'
import type { AccountLinkingService } from './accountLinkingService'
import type { SsoAuthService } from './ssoAuthService'
import type { SsoDomainProofService } from './ssoDomainProofService'
import { isDomainOwnershipVerificationDisabled } from '../lib/domain-ownership-policy'
import { normalizeDomain } from '../lib/domains'
import { encryptStateCookie, decryptStateCookie, createFlowState } from '../lib/state-cookie'
import { emitSsoEvent } from '../events'
import { isSsoRolesRevokedError } from '../lib/errors'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { issueStaffSessionToken } from '../../../lib/staffSessionToken'

const logger = createLogger('sso').child({ component: 'service' })
const millisecondsPerDay = 24 * 60 * 60 * 1000

export interface SsoInitiateOptions {
  verifiedDomain?: string | null
  expectedTenantId?: string | null
  ownershipEnforced?: boolean
}

export class SsoService {
  constructor(
    private em: EntityManager,
    private ssoProviderRegistry: SsoProviderRegistry,
    private accountLinkingService: AccountLinkingService,
    private tenantEncryptionService: TenantDataEncryptionService,
    private authService: AuthService & Pick<SsoAuthService, 'createSession'>,
    private rbacService: RbacService,
    private ssoDomainProofService?: SsoDomainProofService,
  ) {}

  async findConfigByEmail(
    email: string,
    options: { tenantId?: string | null; disableOwnershipVerification?: boolean } = {},
  ): Promise<SsoConfig | null> {
    const rawDomain = email.split('@')[1]
    const domain = rawDomain ? normalizeDomain(rawDomain) : ''
    if (!domain) return null

    const where: Record<string, unknown> = { isActive: true, deletedAt: null }
    if (options.tenantId) {
      where.tenantId = options.tenantId
    }

    const configs = await findWithDecryption(
      this.em,
      SsoConfig,
      where,
      {},
      { tenantId: options.tenantId ?? null },
    )
    const domainMatches = configs.filter((c) =>
      c.allowedDomains.some((d) => normalizeDomain(d) === domain),
    )

    const compatibilityMode =
      options.disableOwnershipVerification ?? isDomainOwnershipVerificationDisabled()
    if (compatibilityMode) {
      return domainMatches.length === 1 ? domainMatches[0]! : null
    }

    const eligible: SsoConfig[] = []
    for (const candidate of domainMatches) {
      const verified = await this.isDomainVerified(candidate, domain, options.tenantId ?? candidate.tenantId ?? null)
      if (verified) eligible.push(candidate)
    }
    return eligible.length === 1 ? eligible[0]! : null
  }

  async initiateLogin(
    configId: string,
    returnUrl: string,
    redirectUri: string,
    options: SsoInitiateOptions = {},
  ): Promise<{ redirectUrl: string; stateCookie: string }> {
    const config = await findOneWithDecryption(
      this.em,
      SsoConfig,
      { id: configId, isActive: true, deletedAt: null },
      {},
      { tenantId: null },
    )
    if (!config) throw new Error('[internal] SSO configuration not found or inactive')

    const expectedTenantId = options.expectedTenantId ?? null
    if (expectedTenantId && config.tenantId && config.tenantId !== expectedTenantId) {
      throw new Error('[internal] SSO configuration tenant scope mismatch')
    }

    const effectiveTenantId = config.tenantId ?? expectedTenantId
    if (effectiveTenantId && !(await this.checkTenantActive(effectiveTenantId))) {
      throw new Error('[internal] SSO tenant is not active')
    }

    const enforceOwnership =
      options.ownershipEnforced ?? !isDomainOwnershipVerificationDisabled()
    let boundDomain: string | null = null

    if (enforceOwnership) {
      const candidateDomain = options.verifiedDomain ? normalizeDomain(options.verifiedDomain) : ''
      if (
        !candidateDomain ||
        !config.allowedDomains.some((entry) => normalizeDomain(entry) === candidateDomain)
      ) {
        throw new Error('[internal] SSO initiation requires an eligible verified email domain')
      }
      const verified = await this.isDomainVerified(config, candidateDomain, effectiveTenantId)
      if (!verified) {
        throw new Error('[internal] SSO domain ownership is not verified')
      }
      boundDomain = candidateDomain
    }

    const provider = this.ssoProviderRegistry.resolve(config.protocol)
    if (!provider) throw new Error(`[internal] No provider registered for protocol: ${config.protocol}`)

    const clientSecret = await this.decryptClientSecret(config)

    const { state } = createFlowState({
      configId,
      returnUrl,
      verifiedDomain: boundDomain,
      expectedTenantId: effectiveTenantId,
      ownershipEnforced: enforceOwnership,
    })

    void emitSsoEvent('sso.login.initiated', {
      tenantId: config.tenantId,
      organizationId: config.organizationId,
    }).catch((eventError) => logger.error('SSO event emit failed', { err: eventError }))

    const authUrl = await provider.buildAuthUrl(config, {
      state: state.state,
      nonce: state.nonce,
      redirectUri,
      codeVerifier: state.codeVerifier,
      clientSecret,
    })

    const stateCookie = encryptStateCookie(state)
    return { redirectUrl: authUrl, stateCookie }
  }

  async handleOidcCallback(
    callbackParams: Record<string, string>,
    stateCookie: string,
    redirectUri: string,
  ): Promise<{
    token: string
    sessionToken: string
    sessionExpiresAt: Date
    redirectUrl: string
    tenantId: string | null
    organizationId: string
  }> {
    const flowState = decryptStateCookie(stateCookie)
    if (!flowState) throw new Error('[internal] Invalid or expired SSO state')

    const receivedState = Buffer.from(callbackParams.state || '')
    const expectedState = Buffer.from(flowState.state)
    if (receivedState.length !== expectedState.length || !crypto.timingSafeEqual(receivedState, expectedState)) {
      throw new Error('[internal] State mismatch — possible CSRF attack')
    }

    const config = await findOneWithDecryption(
      this.em,
      SsoConfig,
      { id: flowState.configId, isActive: true, deletedAt: null },
      {},
      { tenantId: null },
    )
    if (!config) throw new Error('[internal] SSO configuration no longer active')

    const expectedTenantId = flowState.expectedTenantId ?? null
    if (expectedTenantId && config.tenantId && config.tenantId !== expectedTenantId) {
      throw new Error('[internal] SSO callback tenant scope mismatch')
    }

    const effectiveTenantId = config.tenantId ?? expectedTenantId
    if (effectiveTenantId && !(await this.checkTenantActive(effectiveTenantId))) {
      throw new Error('[internal] SSO tenant is no longer active')
    }

    const enforceOwnership = !isDomainOwnershipVerificationDisabled()
    if (enforceOwnership) {
      const boundDomain = flowState.verifiedDomain ? normalizeDomain(flowState.verifiedDomain) : ''
      if (
        !boundDomain ||
        !config.allowedDomains?.some((entry) => normalizeDomain(entry) === boundDomain)
      ) {
        throw new Error('[internal] SSO callback missing bound verified domain')
      }
      const verified = await this.isDomainVerified(config, boundDomain, effectiveTenantId)
      if (!verified) {
        throw new Error('[internal] SSO domain ownership is no longer verified')
      }
    }

    const provider = this.ssoProviderRegistry.resolve(config.protocol)
    if (!provider) throw new Error(`[internal] No provider for protocol: ${config.protocol}`)

    const clientSecret = await this.decryptClientSecret(config)

    const configUpdatedAt = config.updatedAt instanceof Date ? config.updatedAt.getTime() : Number.NaN
    const idpPayload = await provider.handleCallback(config, {
      callbackParams,
      redirectUri,
      expectedState: flowState.state,
      expectedNonce: flowState.nonce,
      codeVerifier: flowState.codeVerifier,
      clientSecret,
    })

    let user: User
    try {
      ;({ user } = await this.accountLinkingService.resolveUser(config, idpPayload, config.tenantId ?? '', configUpdatedAt))
    } catch (err) {
      if (isSsoRolesRevokedError(err)) await this.rbacService.invalidateUserCache(err.userId)
      throw err
    }

    const { token, sessionToken, sessionExpiresAt, tenantId } =
      await this.issueLinkedAccountSession(user, config, configUpdatedAt)

    void emitSsoEvent('sso.login.completed', {
      id: String(user.id),
      tenantId: config.tenantId,
      organizationId: config.organizationId,
    }).catch((eventError) => logger.error('SSO event emit failed', { err: eventError }))

    return {
      token,
      sessionToken,
      sessionExpiresAt,
      redirectUrl: flowState.returnUrl || '/backend',
      tenantId,
      organizationId: config.organizationId,
    }
  }

  private async isDomainVerified(
    config: SsoConfig,
    normalizedDomain: string,
    expectedTenantId: string | null,
  ): Promise<boolean> {
    if (this.ssoDomainProofService) {
      return this.ssoDomainProofService.isDomainVerifiedForConfig(
        config.id,
        normalizedDomain,
        this.em,
        { tenantId: expectedTenantId, organizationId: config.organizationId },
      )
    }
    if (typeof (this.em as { findOne?: unknown })?.findOne === 'function') {
      const proof = await this.em.findOne(SsoDomainProof, {
        ssoConfigId: config.id,
        organizationId: config.organizationId,
        normalizedDomain,
        verifiedAt: { $ne: null },
        releasedAt: null,
        ...(expectedTenantId ? { tenantId: expectedTenantId } : {}),
      })
      return proof !== null
    }
    return false
  }

  private async checkTenantActive(tenantId: string): Promise<boolean> {
    if (typeof (this.em as { findOne?: unknown })?.findOne !== 'function') {
      return true
    }
    return isStaffTenantActive(this.em, tenantId)
  }

  private async issueLinkedAccountSession(account: User, config: SsoConfig, configUpdatedAt: number) {
    const subject = String(account.id)
    await this.rbacService.invalidateUserCache(subject)
    const tenantId = account.tenantId ?? null
    const roles = await this.authService.getUserRoles(account, tenantId || null)
    await this.authService.updateLastLoginAt(account)

    const sessionLifetime = Number(process.env.REMEMBER_ME_DAYS || '30') * millisecondsPerDay
    const sessionExpiresAt = new Date(Date.now() + sessionLifetime)
    // Persist the session through the locked auth service before signing its access token.
    const { session, token: sessionToken } = await this.authService.createSession(account, sessionExpiresAt, {
      tenantId,
      organizationId: config.organizationId,
      ssoConfigId: config.id,
      configUpdatedAt,
    })
    const token = issueStaffSessionToken({
      subject,
      sessionId: String(session.id),
      tenantId: tenantId || null,
      organizationId: account.organizationId ? String(account.organizationId) : null,
      email: account.email,
      roles,
    })
    return { token, sessionToken, sessionExpiresAt, tenantId }
  }

  private async decryptClientSecret(config: SsoConfig): Promise<string | undefined> {
    if (!config.clientSecretEnc) return undefined

    const decrypted = await this.tenantEncryptionService.decryptEntityPayload(
      config.id,
      { clientSecretEnc: config.clientSecretEnc },
      config.tenantId,
      config.organizationId,
    )
    return (decrypted.clientSecretEnc as string) ?? undefined
  }
}
