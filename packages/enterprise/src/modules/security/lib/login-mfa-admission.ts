import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitMfaEmergencyBypassActiveWarning, readSecurityModuleConfig, requestMfaEmergencyBypassNotification } from './security-config'
import type { SignInMfaIdentity } from './sign-in-mfa-receipt'
import { MFA_ENROLLMENT_REQUIRED_CODE, MFA_NO_METHODS_CONFIGURED_CODE } from './mfa-error-codes'
import { issueStaffSessionToken, type StaffSessionIdentity } from '../../../lib/staffSessionToken'

const logger = createLogger('security').child({ component: 'login-mfa-admission' })

export type LoginMfaChallengeMethod = { type: string; label: string; icon: string; components?: Record<string, string | undefined> }

export type LoginMfaAdmission =
  | { status: 'not_required' }
  | { status: 'enrollment_required' }
  | { status: 'bypassed' }
  | {
      status: 'challenge'
      challengeId: string
      availableMethods: LoginMfaChallengeMethod[]
      pendingToken: string
    }

export type LoginMfaAdmissionService = {
  admit: (identity: StaffSessionIdentity, options?: { source?: string }) => Promise<LoginMfaAdmission>
}

type MfaVerificationServiceLike = {
  createChallenge: (userId: string, signIn?: SignInMfaIdentity) => Promise<{
    challengeId: string
    availableMethods: LoginMfaChallengeMethod[]
  }>
}

type ResolverLike = { resolve: (name: string) => unknown }

function resolveMfaVerificationService(container: ResolverLike): MfaVerificationServiceLike | null {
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

function isNoMfaMethodsConfiguredError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const candidate = error as Error & { code?: unknown }
  return candidate.name === 'MfaVerificationServiceError' && candidate.code === MFA_NO_METHODS_CONFIGURED_CODE
}

function reportMfaLoginFailure(
  error: unknown,
  code: 'security.mfa_service_unavailable' | 'security.mfa_challenge_creation_failed',
  message: string,
  source: string,
): void {
  try {
    logger.error(message, { err: error, code, source })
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

/**
 * Single MFA admission decision shared by every staff login path (password login interceptor,
 * SSO callback). Returns `challenge` with a provisional pending token when the account has an
 * enrolled local factor, and throws (fail closed) when the decision cannot be made.
 */
export async function resolveLoginMfaAdmission(
  container: ResolverLike,
  identity: StaffSessionIdentity,
  options: { source?: string; signIn?: SignInMfaIdentity; existingDeviceId?: string } = {},
): Promise<LoginMfaAdmission> {
  const source = options.source ?? 'auth/login'
  if (readSecurityModuleConfig().mfa.emergencyBypass) {
    emitMfaEmergencyBypassActiveWarning('login MFA challenge bypassed', { userId: identity.subject })
    await requestMfaEmergencyBypassNotification({ tenantId: identity.tenantId, organizationId: identity.organizationId })
    return { status: 'bypassed' }
  }

  const mfaVerificationService = resolveMfaVerificationService(container)
  if (!mfaVerificationService) {
    const unavailableError = new Error(`[internal] MFA verification service unavailable for ${source}`)
    reportMfaLoginFailure(
      unavailableError,
      'security.mfa_service_unavailable',
      `MFA verification service unavailable during ${source}; denying login`,
      source,
    )
    throw unavailableError
  }

  try {
    const challenge = options.signIn
      ? await mfaVerificationService.createChallenge(identity.subject, options.signIn)
      : await mfaVerificationService.createChallenge(identity.subject)
    return {
      status: 'challenge',
      challengeId: challenge.challengeId,
      availableMethods: challenge.availableMethods,
      pendingToken: issueStaffSessionToken(identity, {
        stage: 'pending',
        challengeId: challenge.challengeId,
        existingDeviceId: options.existingDeviceId,
        recordsPasswordAttempt: Boolean(options.signIn),
      }),
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'MfaVerificationServiceError'
      && 'code' in error && error.code === MFA_ENROLLMENT_REQUIRED_CODE) {
      return { status: 'enrollment_required' }
    }
    if (isNoMfaMethodsConfiguredError(error)) return { status: 'not_required' }
    reportMfaLoginFailure(
      error,
      'security.mfa_challenge_creation_failed',
      `MFA challenge creation failed during ${source}; denying login`,
      source,
    )
    throw error
  }
}

export function createLoginMfaAdmissionService(container: ResolverLike): LoginMfaAdmissionService {
  return {
    admit: (identity, options) => resolveLoginMfaAdmission(container, identity, options),
  }
}
