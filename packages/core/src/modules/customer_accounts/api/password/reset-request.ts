import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { passwordResetRequestSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import {
  resolveTenantContext,
  TenantResolutionError,
} from '@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  checkAuthRateLimit,
  customerPasswordResetRateLimitConfig,
  customerPasswordResetIpRateLimitConfig,
  customerPasswordResetRecipientRateLimitConfig,
} from '@open-mercato/core/modules/customer_accounts/lib/rateLimiter'
import { normalizeEmailFromBody } from '@open-mercato/core/modules/customer_accounts/lib/rateLimitIdentifier'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { requireCustomerPortalEnabled } from '@open-mercato/core/modules/customer_accounts/lib/portalAccess'
import { getPasswordResetDeliveryQueue } from '@open-mercato/core/modules/customer_accounts/lib/authLinkQueue'
import { detectLocale } from '@open-mercato/shared/lib/i18n/server'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function POST(req: Request) {
  let body: unknown
  try {
    body = await readPublicRequestJson(req)
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ ok: false, error: 'payload_too_large' }, { status: 413 })
    body = undefined
  }

  const rateLimitEmail = normalizeEmailFromBody(body)
  const { error: rateLimitError } = await checkAuthRateLimit({
    req,
    ipConfig: customerPasswordResetIpRateLimitConfig,
    compoundConfig: customerPasswordResetRateLimitConfig,
    accountConfig: customerPasswordResetRecipientRateLimitConfig,
    compoundIdentifier: rateLimitEmail,
    isolateByIdentifierWithoutTrustedIp: true,
  })
  if (rateLimitError) return rateLimitError

  if (body === undefined) {
    return NextResponse.json({ ok: true }) // Always 200
  }

  const parsed = passwordResetRequestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: true }) // Always 200 to prevent enumeration
  }

  const { email } = parsed.data
  let tenantId: string
  try {
    const context = await resolveTenantContext(req, parsed.data.tenantId)
    tenantId = context.tenantId
  } catch (err) {
    if (err instanceof TenantResolutionError) {
      // Always return 200 to avoid leaking whether a tenant exists for this host.
      return NextResponse.json({ ok: true })
    }
    throw err
  }

  const container = await createRequestContainer()
  await requireCustomerPortalEnabled(container, tenantId)

  // Lookup, token minting and email delivery all happen inside a queue worker
  // (see workers/passwordResetDelivery.ts) so the response never depends on
  // whether the account exists — known and unknown emails return identically,
  // without waiting on a DB write or outbound email transport latency (#8889).
  // `detectLocale()` only reads the request's cookie/Accept-Language — it runs
  // identically regardless of whether the account exists, so capturing it here
  // preserves the recovery-email language once delivery moves to the worker.
  const locale = await detectLocale()
  await getPasswordResetDeliveryQueue().enqueue({ email, tenantId, locale })

  // Always return 200 to prevent email enumeration
  return NextResponse.json({ ok: true })
}

const successSchema = z.object({ ok: z.literal(true) })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Request customer password reset',
  description: 'Initiates a password reset flow. Always returns 200 to prevent email enumeration.',
  tags: ['Customer Authentication'],
  requestBody: {
    schema: passwordResetRequestSchema,
    description: 'Password reset request with email.',
  },
  responses: [
    { status: 200, description: 'Request accepted', schema: successSchema },
  ],
  errors: [
    { status: 403, description: 'Customer portal is disabled', schema: z.object({ ok: z.literal(false), error: z.string() }) },
    { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeOkErrorSchema },
    { status: 429, description: 'Too many requests', schema: rateLimitErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Customer password reset request',
  description: 'Handles password reset initiation for customer accounts.',
  methods: { POST: methodDoc },
}
