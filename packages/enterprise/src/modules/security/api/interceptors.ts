import type { ApiInterceptor } from '@open-mercato/shared/lib/crud/api-interceptor'
import { verifyJwt } from '@open-mercato/shared/lib/auth/jwt'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitMfaEmergencyBypassActiveWarning, readSecurityModuleConfig, requestMfaEmergencyBypassNotification } from '../lib/security-config'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveMfaEnrollmentRedirect } from '../lib/enforcement-redirect'
import { readSignInActivityConfig } from '../lib/sign-in-activity-config'
import { persistSignInMfaReceipt, reportSignInMfaFailure, type SignInMfaIdentity } from '../lib/sign-in-mfa-receipt'
import { MFA_ENROLLMENT_REQUIRED_CODE, MFA_NO_METHODS_CONFIGURED_CODE } from '../lib/mfa-error-codes'
import { issueStaffSessionToken, type StaffSessionIdentity } from '../../../lib/staffSessionToken'

const logger = createLogger('security').child({ component: 'auth-login-mfa-interceptor' })

type MfaVerificationServiceLike = {
  createChallenge: (userId: string, signIn?: SignInMfaIdentity) => Promise<{
    challengeId: string
    availableMethods: Array<{ type: string; label: string; icon: string }>
  }>
}

function readStaffLoginIdentity(token: string): StaffSessionIdentity | null {
  const payload = verifyJwt(token)
  if (typeof payload?.sub !== 'string' || !payload.sub) return null

  const stringClaim = (claim: unknown) => typeof claim === 'string' ? claim : null
  return {
    subject: payload.sub,
    sessionId: stringClaim(payload.sid),
    tenantId: stringClaim(payload.tenantId),
    organizationId: stringClaim(payload.orgId),
    email: stringClaim(payload.email),
    roles: Array.isArray(payload.roles) ? payload.roles.filter((value: unknown): value is string => typeof value === 'string') : [],
  }
}

function resolveMfaVerificationService(container: { resolve: (name: string) => unknown }): MfaVerificationServiceLike | null {
  try {
    const resolved = container.resolve('mfaVerificationService')
    if (
      !resolved
      || typeof resolved !== 'object'
      || typeof (resolved as { createChallenge?: unknown }).createChallenge !== 'function'
    ) {
      return null
    }
    return resolved as MfaVerificationServiceLike
  } catch {
    return null
  }
}

const signInIdentitySchema = z.object({ tenantId: z.string().uuid(), userId: z.string().uuid(), attemptId: z.string().uuid() })

function readSignInIdentity(identity: StaffSessionIdentity): SignInMfaIdentity | undefined {
  if (!readSignInActivityConfig().enabled) return undefined
  const parsed = signInIdentitySchema.safeParse({
    tenantId: identity.tenantId, userId: identity.subject, attemptId: identity.sessionId,
  })
  if (parsed.success) return parsed.data
  reportSignInMfaFailure('security.sign_in_mfa_claims_invalid')
}

function classifyNoChallenge(error: unknown): 'not_required' | 'enrollment_required' | null {
  if (!(error instanceof Error) || error.name !== 'MfaVerificationServiceError' || !('code' in error)) return null
  if (error.code === MFA_NO_METHODS_CONFIGURED_CODE) return 'not_required'
  if (error.code === MFA_ENROLLMENT_REQUIRED_CODE) return 'enrollment_required'
  return null
}

async function recordNoChallenge(
  em: EntityManager,
  identity: SignInMfaIdentity | undefined,
  status: 'not_required' | 'enrollment_required' | 'bypassed',
) {
  if (!identity) return
  try {
    await em.transactional(async (transaction) => persistSignInMfaReceipt(transaction, identity, { status }))
  } catch {
    reportSignInMfaFailure('security.sign_in_mfa_receipt_failed')
  }
}

function reportMfaLoginFailure(
  error: unknown,
  code: 'security.mfa_service_unavailable' | 'security.mfa_challenge_creation_failed',
  message: string,
): void {
  try {
    logger.error(message, { err: error, code })
  } catch {
    // Never let a logger fault mask the fail-closed throw.
  }
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'security', code })
  } catch (telemetryError) {
    try {
      logger.warn('Failed to report MFA login error to telemetry', { err: telemetryError, code })
    } catch {
      // Never let a telemetry fault mask the fail-closed throw.
    }
  }
}

export const interceptors: ApiInterceptor[] = [
  {
    id: 'security.auth.login.mfa-challenge',
    targetRoute: 'auth/login',
    methods: ['POST'],
    priority: 50,
    async after(_request, response, context) {
      if (response.statusCode !== 200) return {}
      if (response.body.ok !== true || response.body.mfa_required === true) return {}
      if (typeof response.body.token !== 'string' || response.body.token.length === 0) return {}

      const identity = readStaffLoginIdentity(response.body.token)
      if (!identity) {
        if (readSignInActivityConfig().enabled) reportSignInMfaFailure('security.sign_in_mfa_claims_invalid')
        return {}
      }
      const signIn = readSignInIdentity(identity)

      // The emergency bypass is an explicit operator override and must keep working even
      // when the MFA service is degraded, so it is evaluated before service resolution.
      if (readSecurityModuleConfig().mfa.emergencyBypass) {
        emitMfaEmergencyBypassActiveWarning('login MFA challenge bypassed', { userId: identity.subject })
        await recordNoChallenge(context.em, signIn, 'bypassed')
        await requestMfaEmergencyBypassNotification({ tenantId: identity.tenantId, organizationId: identity.organizationId })
        return {}
      }

      const mfaVerificationService = resolveMfaVerificationService(context.container as { resolve: (name: string) => unknown })
      if (!mfaVerificationService) {
        // Fail closed: without the MFA service we cannot know whether this account needs a
        // second factor, so the already-issued full staff token must not reach the caller.
        if (signIn) reportSignInMfaFailure('security.sign_in_mfa_service_unavailable')
        const unavailableError = new Error('[internal] MFA verification service unavailable for auth/login')
        reportMfaLoginFailure(
          unavailableError,
          'security.mfa_service_unavailable',
          'MFA verification service unavailable during auth/login; denying login',
        )
        throw unavailableError
      }

      try {
        const challenge = signIn
          ? await mfaVerificationService.createChallenge(identity.subject, signIn)
          : await mfaVerificationService.createChallenge(identity.subject)
        const pendingToken = issueStaffSessionToken(identity, { stage: 'pending' })
        return {
          replace: {
            ok: true,
            mfa_required: true,
            challenge_id: challenge.challengeId,
            available_methods: challenge.availableMethods,
            token: pendingToken,
          },
        }
      } catch (error) {
        // Only a verified no-MFA account may proceed with the pre-issued token. Any other
        // failure (reading methods, persisting the challenge, provider resolution) must
        // abort the login instead of returning the full JWT and refresh token.
        const noChallenge = classifyNoChallenge(error)
        if (noChallenge) {
          await recordNoChallenge(context.em, signIn, noChallenge)
          return {}
        }
        if (signIn) reportSignInMfaFailure('security.sign_in_mfa_challenge_failed')
        reportMfaLoginFailure(
          error,
          'security.mfa_challenge_creation_failed',
          'MFA challenge creation failed during auth/login; denying login',
        )
        throw error
      }
    },
  },
  {
    id: 'security.mfa.enrollment.api',
    targetRoute: '*',
    scope: 'request',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    priority: 100,
    async before(_request, context) {
      const auth = context.auth
      if (!auth || auth.isApiKey || auth.mfa_pending) return { ok: true }
      const routePattern = context.routePattern?.replace(/^\/+|\/+$/g, '').replace(/^api\//, '') ?? ''
      if (
        routePattern === 'auth/login'
        || routePattern === 'auth/logout'
        || routePattern === 'auth/profile'
        || routePattern === 'auth/session/refresh'
        || routePattern === 'security/profile'
        || routePattern === 'security/profile/password'
        || routePattern === 'security/mfa'
        || routePattern.startsWith('security/mfa/')
      ) return { ok: true }

      const enrollmentRedirect = await resolveMfaEnrollmentRedirect({
        auth,
        pathname: `/api/${routePattern}`,
        container: context.container,
        failClosed: true,
      })
      if (!enrollmentRedirect) return { ok: true }
      const { t } = await resolveTranslations()
      return { ok: false, statusCode: 403, message: t('security.profile.mfa.enforcement.notice.text') }
    },
  },
]
