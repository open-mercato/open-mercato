import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { emailVerifySchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
<<<<<<< HEAD
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
=======
import { requireCustomerPortalEnabled } from '@open-mercato/core/modules/customer_accounts/lib/portalAccess'
import type { CustomerSessionService } from '../../services/customerSessionService'
import type { CustomerUserService } from '../../services/customerUserService'
import { emitCustomerEmailVerified, verifyCustomerEmail } from '../../lib/verifyCustomerEmail'
>>>>>>> 36a74be52c (fix(portal): enforce organization slug ownership and tenant portal access (#13028))

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function POST(req: Request) {
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = emailVerifySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Invalid token' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const customerTokenService = container.resolve('customerTokenService') as CustomerTokenService
  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager

<<<<<<< HEAD
  const result = await customerTokenService.verifyEmailToken(parsed.data.token, 'email_verification')
  if (!result) {
    return NextResponse.json({ ok: false, error: 'Invalid or expired token' }, { status: 400 })
  }
=======
    const sessions = container.resolve<CustomerSessionService>('customerSessionService')
    const result = await em.transactional(async (tx) => {
      const identity = await customerTokenService.verifyEmailToken(
        token, 'email_verification', tenantId, tx,
        (resolvedTenantId) => requireCustomerPortalEnabled(container, resolvedTenantId),
      )
      if (!identity) return null
      const credentials = password === undefined
        ? undefined
        : { password, users: container.resolve<CustomerUserService>('customerUserService') }
      return verifyCustomerEmail(tx, identity, sessions, credentials)
    })
    if (!result) return null
>>>>>>> 36a74be52c (fix(portal): enforce organization slug ownership and tenant portal access (#13028))

  await em.nativeUpdate(CustomerUser, { id: result.userId, tenantId: result.tenantId }, { emailVerifiedAt: new Date() })

  void emitCustomerAccountsEvent('customer_accounts.email.verified', {
    userId: result.userId,
    recipientUserId: result.userId,
    tenantId: result.tenantId,
  }).catch(() => undefined)

  return NextResponse.json({ ok: true })
}

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Verify customer email address',
  description: 'Validates the email verification token and marks the email as verified.',
  tags: ['Customer Authentication'],
  requestBody: {
    schema: emailVerifySchema,
    description: 'Email verification token.',
  },
  responses: [
    { status: 200, description: 'Email verified', schema: successSchema },
  ],
  errors: [
    { status: 403, description: 'Customer portal is disabled', schema: errorSchema },
    { status: 400, description: 'Invalid or expired token', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Verify customer email',
  description: 'Handles email verification for customer accounts.',
  methods: { POST: methodDoc },
}
