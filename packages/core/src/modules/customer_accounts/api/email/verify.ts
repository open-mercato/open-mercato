import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { emailVerifySchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { runWithCustomerTokenTenant } from '../../lib/token-tenant'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { requireCustomerPortalEnabled } from '@open-mercato/core/modules/customer_accounts/lib/portalAccess'
import type { CustomerSessionService } from '../../services/customerSessionService'
import type { CustomerUserService } from '../../services/customerUserService'
import { emitCustomerEmailVerified, verifyCustomerEmail } from '../../lib/verifyCustomerEmail'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function POST(req: Request) {
  let body: unknown
  try {
    body = await readPublicRequestJson(req)
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ ok: false, error: 'payload_too_large' }, { status: 413 })
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = emailVerifySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Invalid token' }, { status: 400 })
  }

  const { token, password } = parsed.data
  const response = await runWithCustomerTokenTenant(token, 'email_verification', 'customer-email-verification', async (container, tenantId) => {
    const customerTokenService = container.resolve('customerTokenService') as CustomerTokenService
    const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager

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

    if (result.newlyVerified) await emitCustomerEmailVerified(result.user)

    return NextResponse.json({ ok: true, passwordSet: result.passwordSet })
  })
  return response ?? NextResponse.json({ ok: false, error: 'Invalid or expired token' }, { status: 400 })
}

const successSchema = z.object({
  ok: z.literal(true),
  passwordSet: z.boolean().optional().describe('Whether verification set the submitted password.'),
})
const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Verify customer email address',
  description: 'Verifies the email and reports whether it set the submitted password.',
  tags: ['Customer Authentication'],
  requestBody: {
    schema: emailVerifySchema,
    description: 'Email verification token.',
  },
  responses: [
    { status: 200, description: 'Email verified', schema: successSchema },
  ],
  errors: [
    { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeOkErrorSchema },
    { status: 403, description: 'Customer portal is disabled', schema: errorSchema },
    { status: 400, description: 'Invalid or expired token', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Verify customer email',
  description: 'Handles email verification for customer accounts.',
  methods: { POST: methodDoc },
}
