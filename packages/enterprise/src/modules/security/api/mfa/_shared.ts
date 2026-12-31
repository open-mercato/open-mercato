import { buildSessionCookieOptions, getStaffAuthCookieName } from '@open-mercato/shared/lib/auth/cookies'
import { NextResponse } from 'next/server'
import { isSudoRequiredError } from '../../lib/sudo-middleware'
import { z } from 'zod'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import '../../lib/mfaCompletionRoutes'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { MfaService, MfaServiceError } from '../../services/MfaService'
import type { MfaVerificationService, MfaVerificationServiceError } from '../../services/MfaVerificationService'
import { localizeSecurityApiBody, securityApiError } from '../i18n'
import { resolveProfileOrganizationScope } from '../profile/_shared'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportSignInMfaFailure } from '../../lib/sign-in-mfa-receipt'
import {
  AUTH_DEVICE_COOKIE,
  buildAuthDeviceCookieOptions,
  createAuthDeviceToken,
  expireLegacyAuthDeviceCookie,
  resolveOrCreateLoginDevice,
} from '@open-mercato/core/modules/auth/lib/deviceCookie'
import type { SignInActivityService } from '../../services/SignInActivityService'
import { issueStaffSessionToken } from '../../../../lib/staffSessionToken'

const logger = createLogger('security').child({ component: 'mfa' })
const MFA_MANAGE_FEATURE = 'security.mfa.manage'

const jsonRecordSchema = z.record(z.string(), z.unknown())

export type MfaRequestContext = {
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
  organizationId: string | null
  organizationScope: OrganizationScope | null
  container: Awaited<ReturnType<typeof createRequestContainer>>
  commandContext: CommandRuntimeContext
  mfaService: MfaService
  mfaVerificationService: MfaVerificationService
}

export type ResolveMfaRequestContextOptions = {
  pendingMfaCompletion?: boolean
}

type MfaEnrollmentRbacService = {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

type MfaEnrollmentEnforcementService = {
  checkUserCompliance: (userId: string) => Promise<{
    compliant: boolean
    enforced: boolean
  }>
}

export async function resolveMfaRequestContext(
  req: Request,
  options?: ResolveMfaRequestContextOptions,
): Promise<MfaRequestContext | NextResponse> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return securityApiError(401, 'Unauthorized')
  }

  const container = await createRequestContainer()
  if (options?.pendingMfaCompletion === true && auth.mfa_pending === true) {
    return {
      auth,
      organizationId: null,
      organizationScope: null,
      container,
      commandContext: {
        container,
        auth,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
        request: req,
      },
      mfaService: container.resolve<MfaService>('mfaService'),
      mfaVerificationService: container.resolve<MfaVerificationService>('mfaVerificationService'),
    }
  }

  let resolvedScope: Awaited<ReturnType<typeof resolveProfileOrganizationScope>>
  try {
    resolvedScope = await resolveProfileOrganizationScope(container, auth, req, {
      resolveOrganizationScope: resolveOrganizationScopeForRequest,
      resolveAuthorizedOrganizationId: resolveAuthorizedOrganizationIdForRequest,
    })
  } catch (error) {
    return await mapMfaError(error)
  }

  const organizationIds = resolvedScope.organizationId
    ? [resolvedScope.organizationId]
    : (resolvedScope.organizationScope.filterIds ?? null)

  return {
    auth: resolvedScope.scopedAuth,
    organizationId: resolvedScope.organizationId,
    organizationScope: resolvedScope.organizationScope,
    container,
    commandContext: {
      container,
      auth: resolvedScope.scopedAuth,
      organizationScope: resolvedScope.organizationScope,
      selectedOrganizationId: resolvedScope.organizationId,
      organizationIds,
      request: req,
    },
    mfaService: container.resolve<MfaService>('mfaService'),
    mfaVerificationService: container.resolve<MfaVerificationService>('mfaVerificationService'),
  }
}

export async function authorizeMfaEnrollmentMutation(
  context: Pick<MfaRequestContext, 'auth' | 'container' | 'organizationId'>,
): Promise<NextResponse | null> {
  const tenantId = typeof context.auth.tenantId === 'string' && context.auth.tenantId.trim().length > 0
    ? context.auth.tenantId.trim()
    : null
  const organizationId = typeof context.organizationId === 'string' && context.organizationId.trim().length > 0
    ? context.organizationId.trim()
    : null
  const rbacService = context.container.resolve<MfaEnrollmentRbacService>('rbacService')
  const canManageMfa = await rbacService.userHasAllFeatures(
    context.auth.sub,
    [MFA_MANAGE_FEATURE],
    { tenantId, organizationId },
  )
  if (canManageMfa) return null
  if (!tenantId) return securityApiError(403, 'Forbidden')

  try {
    const enforcementService = context.container.resolve<MfaEnrollmentEnforcementService>('mfaEnforcementService')
    const compliance = await enforcementService.checkUserCompliance(context.auth.sub)
    if (compliance.enforced && !compliance.compliant) return null
  } catch (error) {
    logger.error('Unable to verify compelled MFA enrollment authorization; allowing enrollment recovery path', {
      err: error,
    })
    return null
  }

  return securityApiError(403, 'Forbidden')
}

export async function readJsonRecord(req: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = jsonRecordSchema.safeParse(await req.json())
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}

export function readUuidParam(value: string | string[] | undefined): string | null {
  if (typeof value !== 'string') return null
  const parsed = z.string().uuid().safeParse(value)
  return parsed.success ? parsed.data : null
}

export function readString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export async function mapMfaError(error: unknown): Promise<NextResponse> {
  if (isSudoRequiredError(error)) {
    return NextResponse.json(error.body, { status: error.statusCode })
  }
  if (isCrudHttpError(error)) {
    return NextResponse.json(await localizeSecurityApiBody(error.body), { status: error.status, headers: error.headers })
  }
  const interceptorRejection = getCommandInterceptorHttpRejection(error)
  if (interceptorRejection) {
    return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
  }
  if (isMfaServiceError(error) || isMfaVerificationServiceError(error)) {
    return securityApiError(error.statusCode, error.message)
  }
  logger.error('MFA route failure', { err: error })
  return securityApiError(500, 'Failed to process MFA request.')
}

function isMfaServiceError(error: unknown): error is MfaServiceError {
  return error instanceof Error
    && error.name === 'MfaServiceError'
    && typeof (error as Partial<MfaServiceError>).statusCode === 'number'
}

function isMfaVerificationServiceError(error: unknown): error is MfaVerificationServiceError {
  return error instanceof Error
    && error.name === 'MfaVerificationServiceError'
    && typeof (error as Partial<MfaVerificationServiceError>).statusCode === 'number'
}

export function issueVerifiedMfaToken(auth: MfaRequestContext['auth'], methods: string[]): string {
  return issueStaffSessionToken({
    subject: auth.sub,
    sessionId: typeof auth.sid === 'string' ? auth.sid : undefined,
    tenantId: auth.tenantId ?? null,
    organizationId: auth.orgId ?? null,
    email: typeof auth.email === 'string' ? auth.email : null,
    roles: Array.isArray(auth.roles) ? auth.roles : [],
  }, {
    stage: 'verified',
    methods,
    actorTenantId: typeof auth.actorTenantId === 'string' ? auth.actorTenantId : undefined,
    actorOrgId: typeof auth.actorOrgId === 'string' ? auth.actorOrgId : undefined,
    isSuperAdmin: auth.isSuperAdmin === true ? true : undefined,
  })
}

export function setAuthCookie(response: NextResponse, token: string): void {
  response.cookies.set(
    getStaffAuthCookieName(),
    token,
    buildSessionCookieOptions({ maxAge: 60 * 60 * 8 }),
  )
}

export async function completeMfaDeviceRecognition(
  req: Request,
  response: NextResponse,
  context: Pick<MfaRequestContext, 'auth' | 'container'>,
): Promise<void> {
  const carriedDeviceId = context.auth.mfa_pending === true && typeof context.auth.mfa_existing_device === 'string'
    ? context.auth.mfa_existing_device
    : undefined
  const loginDevice = resolveOrCreateLoginDevice(req, carriedDeviceId)
  if (!loginDevice) return
  let cookieValue = loginDevice.cookieValue
  const tenantId = typeof context.auth.actorTenantId === 'string' ? context.auth.actorTenantId : context.auth.tenantId
  const organizationId = typeof context.auth.actorOrgId === 'string' || context.auth.actorOrgId === null
    ? context.auth.actorOrgId
    : context.auth.orgId
  if (tenantId && context.auth.mfa_login_attempt === true) {
    try {
      const activityService = context.container.resolve<SignInActivityService>('signInActivityService')
      if (activityService && typeof activityService.reconcileVerifiedMfaDevice === 'function') {
        const attemptId = typeof context.auth.sid === 'string' && z.string().uuid().safeParse(context.auth.sid).success
          ? context.auth.sid
          : null
        const reconciledDeviceId = await activityService.reconcileVerifiedMfaDevice({
          tenantId,
          organizationId: organizationId ?? null,
          userId: context.auth.sub,
          attemptId,
          userAgent: req.headers.get('user-agent'),
          deviceId: loginDevice.deviceId,
        })
        if (reconciledDeviceId && reconciledDeviceId !== loginDevice.deviceId) {
          cookieValue = createAuthDeviceToken(reconciledDeviceId)?.token ?? cookieValue
        }
      }
    } catch {
      reportSignInMfaFailure('security.mfa_device_reconcile_failed')
    }
  }
  response.cookies.set(AUTH_DEVICE_COOKIE, cookieValue, buildAuthDeviceCookieOptions())
  if (carriedDeviceId) expireLegacyAuthDeviceCookie(response)
}
