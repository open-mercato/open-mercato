import { NextResponse } from 'next/server'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { getClientIp } from '@open-mercato/shared/lib/ratelimit/helpers'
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
<<<<<<< HEAD
=======
  onSessionUnavailable?: () => Promise<void>
  sessionUnavailableRetry?: SessionIssuanceUnavailableRetry
  sessionProof?: CustomerPasswordSessionProof
>>>>>>> 1fd1fd7464 (fix(customer_accounts): re-verify password session proof under row lock on portal login (#14644) (#14712))
  extraBody?: Record<string, unknown>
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

  const resolvedFeatures = await customerRbacService.getEffectiveFeatures(user.id, {
    tenantId,
    organizationId: user.organizationId,
  })

  const ip = getClientIp(request, 0)
  const userAgent = request.headers.get('user-agent') || null
<<<<<<< HEAD
  const session = await customerSessionService.createSession(user, resolvedFeatures, ip, userAgent)
=======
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
>>>>>>> 1fd1fd7464 (fix(customer_accounts): re-verify password session proof under row lock on portal login (#14644) (#14712))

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
      tenantId,
      organizationId: user.organizationId,
    }).catch((error: unknown) => input.onEventError?.(error))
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

  const secure = process.env.NODE_ENV === 'production'
  response.cookies.set(CUSTOMER_AUTH_COOKIE_NAME, session.jwt, {
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure,
    maxAge: CUSTOMER_AUTH_COOKIE_MAX_AGE_SECONDS,
  })
  response.cookies.set(CUSTOMER_SESSION_COOKIE_NAME, session.rawToken, {
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure,
    maxAge: CUSTOMER_SESSION_COOKIE_MAX_AGE_SECONDS,
  })

  return response
}
