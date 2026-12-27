import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { magicLinkVerifySchema, mfaRequiredResponseSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { runWithCustomerTokenTenant } from '../../lib/token-tenant'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { emitCustomerEmailVerified, verifyCustomerEmail } from '../../lib/verifyCustomerEmail'
import { issueCustomerSessionResponse } from '../../lib/sessionIssuance'
import { consultCustomerSecondFactorGate } from '../../lib/secondFactorGateConsult'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { requireCustomerPortalEnabled } from '@open-mercato/core/modules/customer_accounts/lib/portalAccess'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function POST(req: Request) {
  if (isCrossSiteBrowserRequest(req)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ ok: false, error: translate('customer_accounts.errors.crossSiteRequest', 'This sign-in request did not come from this application. Open the sign-in page and try again.') }, { status: 403 })
  }
  let body: unknown
  try {
    body = await readPublicRequestJson(req)
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ ok: false, error: 'payload_too_large' }, { status: 413 })
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = magicLinkVerifySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Invalid token' }, { status: 400 })
  }

  const response = await runWithCustomerTokenTenant(parsed.data.token, 'magic_link', 'customer-magic-link', async (container, tenantId) => {
    const customerTokenService = container.resolve('customerTokenService') as CustomerTokenService
    const customerUserService = container.resolve('customerUserService') as CustomerUserService
    const customerSessionService = container.resolve('customerSessionService') as CustomerSessionService
    const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager

    const result = await em.transactional(async (tx) => {
      const identity = await customerTokenService.verifyEmailToken(
        parsed.data.token, 'magic_link', tenantId, tx,
        (resolvedTenantId) => requireCustomerPortalEnabled(container, resolvedTenantId),
      )
      if (!identity) return null
      return { account: await verifyCustomerEmail(tx, identity, customerSessionService) }
    })
    if (!result) return null

    if (!result.account) {
      return NextResponse.json({ ok: false, error: 'Account not found or deactivated' }, { status: 401 })
    }

    const { user, newlyVerified } = result.account
    if (newlyVerified) await emitCustomerEmailVerified(user)

    await customerUserService.resetFailedAttempts(user)
    await customerUserService.updateLastLoginAt(user)

    const gateResponse = await consultCustomerSecondFactorGate({
      container,
      user,
      tenantId: user.tenantId,
      flow: 'magic_link',
      request: req,
    })
    if (gateResponse) return gateResponse

    return issueCustomerSessionResponse({
      request: req,
      user,
      tenantId: user.tenantId,
      container,
      emailVerified: true,
      sessionUnavailableRetry: 'fresh-sign-in',
    })
  })
  return response ?? NextResponse.json({ ok: false, error: 'Invalid or expired token' }, { status: 400 })
}

const loginSuccessSchema = z.object({
  ok: z.literal(true),
  user: z.object({
    id: z.string().uuid(),
    email: z.string().email(),
    displayName: z.string(),
    emailVerified: z.boolean(),
  }),
  resolvedFeatures: z.array(z.string()),
})

const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Verify magic link token',
  description: 'Validates the magic link token, auto-verifies email, and creates a session.',
  tags: ['Customer Authentication'],
  requestBody: {
    schema: magicLinkVerifySchema,
    description: 'Magic link verification token.',
  },
  responses: [
    { status: 200, description: 'Login successful, or second factor required (enterprise security module enabled and user enrolled/enforced)', schema: z.union([loginSuccessSchema, mfaRequiredResponseSchema]) },
  ],
  errors: [
    { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeOkErrorSchema },
    { status: 400, description: 'Invalid or expired token', schema: errorSchema },
    { status: 401, description: 'Account not found', schema: errorSchema },
    { status: 403, description: 'Customer portal is disabled or request was submitted cross-site', schema: errorSchema },
    { status: 503, description: 'Second-factor check or session issuance is temporarily unavailable', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Verify customer magic link',
  description: 'Handles magic link verification and auto-login.',
  methods: { POST: methodDoc },
}
