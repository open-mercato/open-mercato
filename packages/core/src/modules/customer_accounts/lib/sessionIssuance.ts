import { NextResponse } from 'next/server'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getRawClientIp } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  buildSessionCookieOptions,
  getCustomerAuthCookieName,
  getCustomerSessionCookieName,
} from '@open-mercato/shared/lib/auth/cookies'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import type { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import type { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import type { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import type { CustomerPasswordSessionProof } from '@open-mercato/core/modules/customer_accounts/lib/sessionEligibility'

export const CUSTOMER_AUTH_COOKIE_NAME = 'customer_auth_token'
export const CUSTOMER_SESSION_COOKIE_NAME = 'customer_session_token'
export const CUSTOMER_AUTH_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 8
export const CUSTOMER_SESSION_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30

export type CustomerSessionIssuanceServices = {
  customerSessionService: Pick<CustomerSessionService, 'createSession'>
  customerRbacService: Pick<CustomerRbacService, 'getEffectiveFeatures'>
}

export type IssuedCustomerSession = Awaited<ReturnType<CustomerSessionService['createSession']>> & {
  resolvedFeatures: string[]
}

export type SessionIssuanceUnavailableRetry = 'same-request' | 'fresh-sign-in'

export type IssueCustomerSessionResponseInput = {
  request: Request
  user: CustomerUser
  tenantId: string
  container?: Pick<AppContainer, 'resolve'>
  services?: CustomerSessionIssuanceServices
  status?: number
  emailVerified?: boolean
  fallbackEmail?: string
  emitLoginSuccess?: boolean
  onEventError?: (error: unknown) => void
  onSessionCreated?: (session: IssuedCustomerSession) => Promise<void>
  onSessionUnavailable?: () => Promise<void>
  sessionUnavailableRetry?: SessionIssuanceUnavailableRetry
  sessionProof?: CustomerPasswordSessionProof
  extraBody?: Record<string, unknown>
}

export async function sessionIssuanceUnavailableResponse(
  error: unknown,
  retry: SessionIssuanceUnavailableRetry,
): Promise<NextResponse> {
  if (!(error instanceof AdvisoryLockUnavailableError)
    || (error.reason !== 'deadline' && error.reason !== 'transient_db')) {
    throw error
  }

  const { translate } = await resolveTranslations()
  const headers = new Headers({ 'Cache-Control': 'no-store' })
  if (retry === 'same-request') headers.set('Retry-After', '1')

  const message = retry === 'same-request'
    ? translate(
      'customer_accounts.errors.secondFactorUnavailable',
      'Sign-in is temporarily unavailable. Please try again later.',
    )
    : translate(
      'customer_accounts.errors.busy',
      'Sign-in is temporarily unavailable. Go to the sign-in page and start again in a moment.',
    )

  return NextResponse.json({ ok: false, error: message }, { status: 503, headers })
}

function resolveServices(input: IssueCustomerSessionResponseInput): CustomerSessionIssuanceServices {
  if (input.services) return input.services
  if (!input.container) {
    throw new Error('[internal] issueCustomerSessionResponse requires either services or a container')
  }
  return {
    customerSessionService: input.container.resolve('customerSessionService') as CustomerSessionService,
    customerRbacService: input.container.resolve('customerRbacService') as CustomerRbacService,
  }
}

export async function issueCustomerSessionResponse(input: IssueCustomerSessionResponseInput): Promise<NextResponse> {
  const { request, user, tenantId } = input
  const { customerSessionService, customerRbacService } = resolveServices(input)

  const loginScope = { tenantId, organizationId: user.organizationId }
  const resolvedFeatures = await customerRbacService.getEffectiveFeatures(user.id, loginScope)

  const ip = getRawClientIp(request, 0)
  const userAgent = request.headers.get('user-agent') || null
  let session: Awaited<ReturnType<CustomerSessionService['createSession']>>
  try {
    session = input.sessionProof
      ? await customerSessionService.createSession(user, resolvedFeatures, ip, userAgent, input.sessionProof)
      : await customerSessionService.createSession(user, resolvedFeatures, ip, userAgent)
  } catch (error: unknown) {
    if (!input.sessionUnavailableRetry) throw error
    const unavailableResponse = await sessionIssuanceUnavailableResponse(
      error,
      input.sessionUnavailableRetry,
    )
    await input.onSessionUnavailable?.()
    return unavailableResponse
  }

  if (input.onSessionCreated) {
    await input.onSessionCreated({ ...session, resolvedFeatures })
  }

  const presentedEmail = isEncryptedPayloadShape(user.email)
    ? (input.fallbackEmail ?? user.email)
    : user.email
  const presentedDisplayName = isEncryptedPayloadShape(user.displayName) ? '' : user.displayName

  if (input.emitLoginSuccess !== false) {
    await emitCustomerAccountsEvent('customer_accounts.login.success', {
      id: user.id,
      email: presentedEmail,
      ...loginScope,
    }, loginScope).catch((error: unknown) => input.onEventError?.(error))
  }

  const response = NextResponse.json({
    ok: true,
    user: {
      id: user.id,
      email: presentedEmail,
      displayName: presentedDisplayName,
      emailVerified: input.emailVerified ?? !!user.emailVerifiedAt,
    },
    resolvedFeatures,
    ...(input.extraBody ?? {}),
  }, { status: input.status ?? 200 })

  response.cookies.set(
    getCustomerAuthCookieName(),
    session.jwt,
    buildSessionCookieOptions({ maxAge: CUSTOMER_AUTH_COOKIE_MAX_AGE_SECONDS }),
  )
  response.cookies.set(
    getCustomerSessionCookieName(),
    session.rawToken,
    buildSessionCookieOptions({ maxAge: CUSTOMER_SESSION_COOKIE_MAX_AGE_SECONDS }),
  )

  return response
}
