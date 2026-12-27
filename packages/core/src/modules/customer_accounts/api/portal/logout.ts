import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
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

  try {
    const container = await createRequestContainer()
    const customerSessionService = container.resolve('customerSessionService') as CustomerSessionService
    if (decodedToken) {
      const session = await customerSessionService.findByToken(decodedToken)
      if (session) {
        await customerSessionService.revokeSession(session.id)
      }
    }
    const auth = await getCustomerAuthFromRequest(req)
    if (auth?.sid) {
      await customerSessionService.revokeSession(auth.sid)
    }
  } catch {
    // Best effort — clear cookies regardless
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
