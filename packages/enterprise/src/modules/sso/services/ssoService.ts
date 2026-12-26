import crypto from 'node:crypto'
import { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { signJwt } from '@open-mercato/shared/lib/auth/jwt'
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

const logger = createLogger('sso').child({ component: 'service' })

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
  ): Promise<{ redirectUrl: string; stateCookie: string }> {
    const config = await findOneWithDecryption(
      this.em,
      SsoConfig,
      { id: configId, isActive: true, deletedAt: null },
      {},
      { tenantId: null },
    )
    if (!config) throw new Error('SSO configuration not found or inactive')

    const provider = this.ssoProviderRegistry.resolve(config.protocol)
    if (!provider) throw new Error(`No provider registered for protocol: ${config.protocol}`)

    const clientSecret = this.readClientSecret(config)

    const { state } = createFlowState({ configId, returnUrl })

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
    if (!flowState) throw new Error('Invalid or expired SSO state')

    const receivedState = Buffer.from(callbackParams.state || '')
    const expectedState = Buffer.from(flowState.state)
    if (receivedState.length !== expectedState.length || !crypto.timingSafeEqual(receivedState, expectedState)) {
      throw new Error('State mismatch — possible CSRF attack')
    }

    const config = await findOneWithDecryption(
      this.em,
      SsoConfig,
      { id: flowState.configId, isActive: true, deletedAt: null },
      {},
      { tenantId: null },
    )
    if (!config) throw new Error('SSO configuration no longer active')

    const provider = this.ssoProviderRegistry.resolve(config.protocol)
    if (!provider) throw new Error(`No provider for protocol: ${config.protocol}`)

    const clientSecret = this.readClientSecret(config)

    const idpPayload = await provider.handleCallback(config, {
      callbackParams,
      redirectUri,
      expectedState: flowState.state,
      expectedNonce: flowState.nonce,
      codeVerifier: flowState.codeVerifier,
      clientSecret,
    })

    const tenantId = config.tenantId ?? ''
    let user: Awaited<ReturnType<AccountLinkingService['resolveUser']>>['user']
    try {
      ;({ user } = await this.accountLinkingService.resolveUser(config, idpPayload, tenantId))
    } catch (err) {
      if (isSsoRolesRevokedError(err)) await this.rbacService.invalidateUserCache(err.userId)
      throw err
    }

    await this.rbacService.invalidateUserCache(String(user.id))

    const roles = await this.authService.getUserRoles(user, tenantId || null)

    await this.authService.updateLastLoginAt(user)

    const days = Number(process.env.REMEMBER_ME_DAYS || '30')
    const sessionExpiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000)
    const { session, token: sessionRefreshToken } = await this.authService.createSession(user, sessionExpiresAt, {
      tenantId: config.tenantId ?? null,
      organizationId: config.organizationId,
      ssoConfigId: config.id,
    })

    const token = signJwt({
      sub: String(user.id),
      sid: String(session.id),
      tenantId: tenantId || null,
      orgId: user.organizationId ? String(user.organizationId) : null,
      email: user.email,
      roles,
    })

    void emitSsoEvent('sso.login.completed', {
      id: String(user.id),
      tenantId: config.tenantId,
      organizationId: config.organizationId,
    }).catch((eventError) => logger.error('SSO event emit failed', { err: eventError }))

    return {
      token,
      sessionToken: sessionRefreshToken,
      sessionExpiresAt,
      redirectUrl: flowState.returnUrl || '/backend',
      tenantId: config.tenantId ?? null,
      organizationId: config.organizationId,
    }
  }

<<<<<<< HEAD
  private async decryptClientSecret(config: SsoConfig): Promise<string | undefined> {
    if (!config.clientSecretEnc) return undefined

    const decrypted = await this.tenantEncryptionService.decryptEntityPayload(
      config.id,
      { clientSecretEnc: config.clientSecretEnc },
      config.tenantId,
      config.organizationId,
    )
    return (decrypted.clientSecretEnc as string) ?? undefined
=======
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
>>>>>>> d9737973f9 (fix(sso): encrypt OIDC client secrets at rest (#13932) (#14300))
  }
}
