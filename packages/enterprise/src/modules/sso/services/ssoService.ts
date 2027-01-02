import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import crypto from 'node:crypto'
import { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { User } from '@open-mercato/core/modules/auth/data/entities'
import type { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { SsoConfig } from '../data/entities'
import type { SsoProviderRegistry } from '../lib/registry'
import type { AccountLinkingService } from './accountLinkingService'
import type { SsoAuthService } from './ssoAuthService'
import { encryptStateCookie, decryptStateCookie, createFlowState } from '../lib/state-cookie'
import { emitSsoEvent } from '../events'
import { isSsoRolesRevokedError } from '../lib/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { issueStaffSessionToken, type StaffSessionIdentity } from '../../../lib/staffSessionToken'
import { isIdpMfaAssuranceSatisfied } from '../lib/mfa-assurance'
import { isDomainOwnershipEnforced } from '../lib/domain-ownership'
import { findEligibleConfigForDomain } from '../lib/domain-proofs'
import { normalizeDomain } from '../lib/domains'

const logger = createLogger('sso').child({ component: 'service' })
const millisecondsPerDay = 24 * 60 * 60 * 1000

function extractEmailDomain(email: unknown): string | null {
  if (typeof email !== 'string') return null
  const trimmed = email.trim()
  if (/\s/.test(trimmed)) return null
  const separatorIndex = trimmed.lastIndexOf('@')
  if (separatorIndex <= 0 || trimmed.indexOf('@') !== separatorIndex) return null
  const domain = normalizeDomain(trimmed.slice(separatorIndex + 1))
  return domain.length > 0 ? domain : null
}

export type SsoLoginMfaAdmission =
  | { status: 'not_required' }
  | { status: 'bypassed' }
  | { status: 'challenge'; challengeId: string; pendingToken: string }

export type SsoLoginMfaAdmissionPort = {
  admit: (identity: StaffSessionIdentity, options?: { source?: string }) => Promise<SsoLoginMfaAdmission>
}

export type SsoLoginBinding = {
  domain: string
  tenantId: string | null
}

export type SsoCallbackOptions = {
  mfaAdmission?: SsoLoginMfaAdmissionPort | null
}

export type SsoCallbackMfaChallenge = {
  challengeId: string
}

export class SsoService {
  constructor(
    private em: EntityManager,
    private ssoProviderRegistry: SsoProviderRegistry,
    private accountLinkingService: AccountLinkingService,
    private authService: AuthService & Pick<SsoAuthService, 'createSession'>,
    private rbacService: RbacService,
  ) {}

  async findConfigByEmail(email: string): Promise<SsoConfig | null> {
    const domain = email.split('@')[1]?.toLowerCase()
    if (!domain) return null

    const configs = await findWithDecryption(
      this.em,
      SsoConfig,
      { isActive: true, deletedAt: null },
      {},
      { tenantId: null },
    )
    const matches = configs.filter((c) => c.allowedDomains.some((d) => d.toLowerCase() === domain))
    return matches.length === 1 ? matches[0]! : null
  }

  async initiateLogin(
    configId: string,
    returnUrl: string,
    redirectUri: string,
    binding?: SsoLoginBinding | null,
  ): Promise<{ redirectUrl: string; stateCookie: string }> {
    const enforced = isDomainOwnershipEnforced()
    if (enforced && !binding) throw new Error('[internal] SSO initiation requires a verified discovery binding')
    const config = enforced && binding
      ? await findEligibleConfigForDomain(this.em, { domain: binding.domain, tenantId: binding.tenantId, configId })
      : await findOneWithDecryption(
        this.em,
        SsoConfig,
        { id: configId, isActive: true, deletedAt: null },
        {},
        { tenantId: null },
      )
    if (!config) throw new Error('[internal] SSO configuration not found, inactive or not eligible for this domain')

    const provider = this.ssoProviderRegistry.resolve(config.protocol)
    if (!provider) throw new Error(`[internal] No provider registered for protocol: ${config.protocol}`)

    const clientSecret = this.readClientSecret(config)

    const { state } = createFlowState({
      configId,
      returnUrl,
      ...(enforced && binding ? { domain: binding.domain, tenantId: binding.tenantId } : {}),
    })

    void emitSsoEvent('sso.login.initiated', {
      tenantId: config.tenantId,
      organizationId: config.organizationId,
    }, organizationEventScope(config)).catch((eventError) => logger.error('SSO event emit failed', { err: eventError }))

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
    options: SsoCallbackOptions = {},
  ): Promise<{
    token: string
    sessionToken: string
    sessionExpiresAt: Date
    redirectUrl: string
    tenantId: string | null
    organizationId: string
    mfaChallenge?: SsoCallbackMfaChallenge
  }> {
    const flowState = decryptStateCookie(stateCookie)
    if (!flowState) throw new Error('[internal] Invalid or expired SSO state')

    const receivedState = Buffer.from(callbackParams.state || '')
    const expectedState = Buffer.from(flowState.state)
    if (receivedState.length !== expectedState.length || !crypto.timingSafeEqual(receivedState, expectedState)) {
      throw new Error('[internal] State mismatch — possible CSRF attack')
    }

    const enforced = isDomainOwnershipEnforced()
    if (enforced && !flowState.domain) throw new Error('[internal] SSO flow state is not bound to a verified domain')
    const config = enforced && flowState.domain
      ? await findEligibleConfigForDomain(this.em, {
        domain: flowState.domain,
        tenantId: flowState.tenantId ?? null,
        configId: flowState.configId,
      })
      : await findOneWithDecryption(
        this.em,
        SsoConfig,
        { id: flowState.configId, isActive: true, deletedAt: null },
        {},
        { tenantId: null },
      )
    if (!config) throw new Error('[internal] SSO configuration no longer active or no longer eligible for this domain')

    const provider = this.ssoProviderRegistry.resolve(config.protocol)
    if (!provider) throw new Error(`[internal] No provider for protocol: ${config.protocol}`)

    const clientSecret = this.readClientSecret(config)

    const configUpdatedAt = config.updatedAt instanceof Date ? config.updatedAt.getTime() : Number.NaN
    const idpPayload = await provider.handleCallback(config, {
      callbackParams,
      redirectUri,
      expectedState: flowState.state,
      expectedNonce: flowState.nonce,
      codeVerifier: flowState.codeVerifier,
      clientSecret,
    })

    if (enforced) {
      const returnedDomain = extractEmailDomain(idpPayload.email)
      // Forked to bypass the request identity map so domain-proof revocations during the IdP roundtrip are read fresh.
      const freshEm = typeof this.em.fork === 'function' ? this.em.fork() : this.em
      const returnedConfig = returnedDomain
        ? await findEligibleConfigForDomain(freshEm, {
          domain: returnedDomain,
          tenantId: flowState.tenantId ?? null,
          configId: config.id,
        })
        : null
      if (!returnedConfig) {
        throw new Error('[internal] Returned email domain is not verified for this SSO configuration')
      }
    }

    let user: User
    try {
      ;({ user } = await this.accountLinkingService.resolveUser(config, idpPayload, config.tenantId ?? '', configUpdatedAt))
    } catch (err) {
      if (isSsoRolesRevokedError(err)) {
        await this.rbacService.invalidateUserCache(err.userId, config.tenantId ?? null)
      }
      throw err
    }

    const { token, sessionToken, sessionExpiresAt, tenantId, identity } =
      await this.issueLinkedAccountSession(user, config, configUpdatedAt)

    const mfaChallenge = await this.admitLocalMfa(config, idpPayload, identity, options.mfaAdmission ?? null)
    if (mfaChallenge) {
      return {
        token: mfaChallenge.pendingToken,
        sessionToken: '',
        sessionExpiresAt,
        redirectUrl: flowState.returnUrl || '/backend',
        tenantId,
        organizationId: config.organizationId,
        mfaChallenge: { challengeId: mfaChallenge.challengeId },
      }
    }

    void emitSsoEvent('sso.login.completed', {
      id: String(user.id),
      tenantId: config.tenantId,
      organizationId: config.organizationId,
    }, organizationEventScope(config)).catch((eventError) => logger.error('SSO event emit failed', { err: eventError }))

    return {
      token,
      sessionToken,
      sessionExpiresAt,
      redirectUrl: flowState.returnUrl || '/backend',
      tenantId,
      organizationId: config.organizationId,
    }
  }

  private async issueLinkedAccountSession(account: User, config: SsoConfig, configUpdatedAt: number) {
    const subject = String(account.id)
    const tenantId = account.tenantId ?? null
    await this.rbacService.invalidateUserCache(subject, tenantId ?? config.tenantId ?? null)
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
    const identity: StaffSessionIdentity = {
      subject,
      sessionId: String(session.id),
      tenantId: tenantId || null,
      organizationId: account.organizationId ? String(account.organizationId) : null,
      email: account.email,
      roles,
    }
    const token = issueStaffSessionToken(identity)
    return { token, sessionToken, sessionExpiresAt, tenantId, identity }
  }

  private async admitLocalMfa(
    config: SsoConfig,
    idpPayload: { acr?: string; amr?: string[] },
    identity: StaffSessionIdentity,
    mfaAdmission: SsoLoginMfaAdmissionPort | null,
  ): Promise<{ challengeId: string; pendingToken: string } | null> {
    if (!mfaAdmission) return null
    if (isIdpMfaAssuranceSatisfied(config, idpPayload)) {
      logger.info('SSO login accepted IdP MFA assurance', { ssoConfigId: config.id, userId: identity.subject })
      return null
    }
    let admission: SsoLoginMfaAdmission
    try {
      admission = await mfaAdmission.admit(identity, { source: 'sso/callback' })
    } catch (error) {
      await this.revokeProvisionalSession(identity.sessionId ?? null)
      throw error
    }
    if (admission.status !== 'challenge') return null
    return { challengeId: admission.challengeId, pendingToken: admission.pendingToken }
  }

  private async revokeProvisionalSession(sessionId: string | null): Promise<void> {
    if (!sessionId) return
    try {
      await this.authService.deleteSessionById(sessionId)
    } catch (error) {
      logger.error('Failed to revoke provisional SSO session after MFA admission failure', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'sso', code: 'sso.mfa_admission_revoke_failed' })
    }
  }

  private readClientSecret(config: SsoConfig): string | undefined {
    return config.clientSecretEnc ?? undefined
  }
}
