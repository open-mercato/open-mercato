import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import {
  CUSTOMER_SESSION_COOKIE_NAME,
  buildSessionCookieOptions,
  getCustomerAuthCookieName,
  readUniqueSessionCookieFromHeader,
} from '@open-mercato/shared/lib/auth/cookies'
import { requireCustomerPortalEnabled } from '@open-mercato/core/modules/customer_accounts/lib/portalAccess'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function POST(req: Request) {
  const cookieHeader = req.headers.get('cookie') || ''
  const sessionRead = readUniqueSessionCookieFromHeader(cookieHeader, CUSTOMER_SESSION_COOKIE_NAME)
  if (sessionRead.status !== 'present') {
    return NextResponse.json({ ok: false, error: 'No session token' }, { status: 401 })
  }
  const decodedToken = sessionRead.value

  const container = await createRequestContainer()
  const customerSessionService = container.resolve('customerSessionService') as CustomerSessionService
  const customerRbacService = container.resolve('customerRbacService') as CustomerRbacService

  const session = await customerSessionService.findByToken(decodedToken)
  if (!session) {
    return NextResponse.json({ ok: false, error: 'Invalid or expired session' }, { status: 401 })
  }

  const user = session.user as any
  if (!user || user.deletedAt || !user.isActive) {
    return NextResponse.json({ ok: false, error: 'Account not active' }, { status: 401 })
  }

  await requireCustomerPortalEnabled(container, user.tenantId)

  const resolvedFeatures = await customerRbacService.getEffectiveFeatures(user.id, {
    tenantId: user.tenantId,
    organizationId: user.organizationId,
  })

  const result = await customerSessionService.refreshSession(decodedToken, resolvedFeatures)
  if (!result) {
    return NextResponse.json({ ok: false, error: 'Session refresh failed' }, { status: 401 })
  }

  const res = NextResponse.json({ ok: true, resolvedFeatures })

  res.cookies.set(
    getCustomerAuthCookieName(),
    result.jwt,
    buildSessionCookieOptions({ maxAge: 60 * 60 * 8 }),
  )

  return res
}

const successSchema = z.object({ ok: z.literal(true), resolvedFeatures: z.array(z.string()) })
const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Refresh customer JWT from session token',
  description: 'Uses the session cookie to issue a fresh JWT access token.',
  tags: ['Customer Portal'],
  responses: [{ status: 200, description: 'Token refreshed', schema: successSchema }],
  errors: [
    { status: 401, description: 'Invalid session', schema: errorSchema },
    { status: 403, description: 'Customer portal is disabled', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Refresh customer session',
  methods: { POST: methodDoc },
}
