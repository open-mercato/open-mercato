import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { resolveCustomerAuthFromRequestDetailed } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import {
  CUSTOMER_SESSION_COOKIE_NAME,
  buildClearSessionCookieOptions,
  getCustomerAuthCookieName,
  getCustomerSessionCookieName,
  readUniqueSessionCookieFromHeader,
} from '@open-mercato/shared/lib/auth/cookies'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function POST(req: Request) {
  const cookieHeader = req.headers.get('cookie') || ''
  const sessionRead = readUniqueSessionCookieFromHeader(cookieHeader, CUSTOMER_SESSION_COOKIE_NAME)
  const decodedToken = sessionRead.status === 'present' ? sessionRead.value : null

  let customerSessionService: CustomerSessionService | null = null
  try {
    const container = await createRequestContainer()
    customerSessionService = container.resolve('customerSessionService') as CustomerSessionService
  } catch (error) {
    reportTelemetryError(error, {
      module: 'customer_accounts',
      code: 'customer_accounts.portal_logout_container_failed',
    })
  }

  if (customerSessionService) {
    let revokedCookieSessionId: string | null = null
    if (decodedToken) {
      try {
        const session = await customerSessionService.findByToken(decodedToken)
        if (session) {
          await customerSessionService.revokeSession(session.id)
          revokedCookieSessionId = session.id
        }
      } catch (error) {
        reportTelemetryError(error, {
          module: 'customer_accounts',
          code: 'customer_accounts.portal_logout_cookie_revoke_failed',
        })
      }
    }

    try {
      const authResolution = await resolveCustomerAuthFromRequestDetailed(req)
      if (authResolution.status === 'error') {
        reportTelemetryError(new Error('[internal] Customer portal logout JWT auth resolution failed'), {
          module: 'customer_accounts',
          code: 'customer_accounts.portal_logout_jwt_revoke_failed',
        })
      } else if (authResolution.auth?.sid && authResolution.auth.sid !== revokedCookieSessionId) {
        await customerSessionService.revokeSession(authResolution.auth.sid)
      }
    } catch (error) {
      reportTelemetryError(error, {
        module: 'customer_accounts',
        code: 'customer_accounts.portal_logout_jwt_revoke_failed',
      })
    }
  }

  const res = NextResponse.json({ ok: true })
  const clearOptions = buildClearSessionCookieOptions()

  res.cookies.set(getCustomerAuthCookieName(), '', clearOptions)
  res.cookies.set(getCustomerSessionCookieName(), '', clearOptions)

  return res
}

const successSchema = z.object({ ok: z.literal(true) })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Customer logout',
  description: 'Revokes the current session and clears authentication cookies.',
  tags: ['Customer Portal'],
  responses: [{ status: 200, description: 'Logged out', schema: successSchema }],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Customer logout',
  methods: { POST: methodDoc },
}
