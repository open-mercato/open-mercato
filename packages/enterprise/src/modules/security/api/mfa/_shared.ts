import { buildSessionCookieOptions, getStaffAuthCookieName } from '@open-mercato/shared/lib/auth/cookies'
import { NextResponse } from 'next/server'
import { isSudoRequiredError } from '../../lib/sudo-middleware'
import { z } from 'zod'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import '../../lib/mfaCompletionRoutes'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isAllOrganizationsSelection,
  SELECTED_ORGANIZATION_COOKIE,
} from '@open-mercato/core/modules/directory/constants'
import {
  getSelectedOrganizationFromRequest,
  resolveAuthorizedOrganizationIdForRequest,
  resolveFeatureCheckContext,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { MfaService, MfaServiceError } from '../../services/MfaService'
import type { MfaVerificationService, MfaVerificationServiceError } from '../../services/MfaVerificationService'
import { localizeSecurityApiBody, securityApiError } from '../i18n'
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

async function createInvalidOrganizationSelectionError(req: Request): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const headers = (req.method ?? 'GET').toUpperCase() === 'GET'
    ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
    : undefined
  return new CrudHttpError(
    422,
    {
      error: translate(
        'directory.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    },
    headers ? { headers } : undefined,
  )
}

async function resolveMfaAuthorizedOrganizationScope(
  container: MfaRequestContext['container'],
  auth: MfaRequestContext['auth'],
  req: Request,
): Promise<{
  organizationId: string | null
  organizationScope: OrganizationScope
  tenantId: string | null
}> {
  if (isSuperAdminAuth(auth)) {
    const selectedFromCookie = getSelectedOrganizationFromRequest(req)
    const tenantId = auth.tenantId ?? null
    if (selectedFromCookie && isAllOrganizationsSelection(selectedFromCookie)) {
      return {
        organizationId: null,
        organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId },
        tenantId,
      }
    }
    if (selectedFromCookie) {
      const scope = await resolveOrganizationScopeForRequest({
        container,
        auth,
        request: req,
        tenantId,
      })
      if (scope.selectionRejected) {
        throw await createInvalidOrganizationSelectionError(req)
      }
      return {
        organizationId: scope.selectedId,
        organizationScope: scope,
        tenantId: scope.tenantId ?? tenantId,
      }
    }
    const hasSwitchedTenantWithoutOrgOverride = 'actorTenantId' in auth
      && (auth.actorTenantId ?? null) !== tenantId
      && !('actorOrgId' in auth)
    const organizationId = hasSwitchedTenantWithoutOrgOverride
      ? null
      : await resolveAuthorizedOrganizationIdForRequest({
        container,
        auth,
        request: req,
        allowAllOrganizations: true,
      })
    return {
      organizationId,
      organizationScope: {
        selectedId: organizationId,
        filterIds: organizationId ? [organizationId] : null,
        allowedIds: null,
        tenantId,
      },
      tenantId,
    }
  }

  const featureContext = await resolveFeatureCheckContext({
    container,
    auth,
    request: req,
  })
  if (featureContext.outsideScope) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(403, {
      error: translate('api.errors.organizationOutsideScope', 'The selected organization is outside your access scope.'),
      code: 'organization_outside_scope',
    })
  }
  const method = (req.method ?? 'GET').toUpperCase()
  if (featureContext.adjusted && method !== 'GET' && method !== 'HEAD') {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(409, {
      error: translate(
        'api.errors.organizationSelectionAdjusted',
        'Your organization selection was adjusted. Review the page and try again.',
      ),
      code: 'organization_selection_adjusted',
    })
  }
  const organizationScope = featureContext.scope
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw forbidden()
  }
  if (organizationScope.selectionRejected) {
    throw await createInvalidOrganizationSelectionError(req)
  }
  return {
    organizationId: featureContext.organizationId,
    organizationScope,
    tenantId: organizationScope.tenantId ?? auth.tenantId ?? null,
  }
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

  let resolvedScope: Awaited<ReturnType<typeof resolveMfaAuthorizedOrganizationScope>>
  try {
    resolvedScope = await resolveMfaAuthorizedOrganizationScope(container, auth, req)
  } catch (error) {
    return await mapMfaError(error)
  }

  const scopedAuth: MfaRequestContext['auth'] = {
    ...auth,
    tenantId: resolvedScope.tenantId,
    orgId: resolvedScope.organizationId,
  }
  const organizationIds = resolvedScope.organizationId
    ? [resolvedScope.organizationId]
    : (resolvedScope.organizationScope.filterIds ?? null)

  return {
    auth: scopedAuth,
    organizationId: resolvedScope.organizationId,
    organizationScope: resolvedScope.organizationScope,
    container,
    commandContext: {
      container,
      auth: scopedAuth,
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
