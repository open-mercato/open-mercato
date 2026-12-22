import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { getCustomerAuthFromRequest, readCookieFromHeader } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

function decodeSessionToken(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export async function POST(req: Request) {
  const cookieHeader = req.headers.get('cookie') || ''
  const sessionToken = readCookieFromHeader(cookieHeader, 'customer_session_token')

  try {
    const container = await createRequestContainer()
    const customerSessionService = container.resolve('customerSessionService') as CustomerSessionService
    const decodedToken = sessionToken ? decodeSessionToken(sessionToken) : null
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

  res.cookies.set('customer_auth_token', '', {
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 0,
  })
  res.cookies.set('customer_session_token', '', {
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 0,
  })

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
