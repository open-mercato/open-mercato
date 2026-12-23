import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { magicLinkRequestSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import {
  resolveTenantContext,
  TenantResolutionError,
} from '@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  checkAuthRateLimit,
  customerMagicLinkRateLimitConfig,
  customerMagicLinkIpRateLimitConfig,
  customerMagicLinkRecipientRateLimitConfig,
} from '@open-mercato/core/modules/customer_accounts/lib/rateLimiter'
import { normalizeEmailFromBody } from '@open-mercato/core/modules/customer_accounts/lib/rateLimitIdentifier'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { requireCustomerPortalEnabled } from '@open-mercato/core/modules/customer_accounts/lib/portalAccess'
import { getMagicLinkDeliveryQueue } from '@open-mercato/core/modules/customer_accounts/lib/authLinkQueue'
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
    ipConfig: customerMagicLinkIpRateLimitConfig,
    compoundConfig: customerMagicLinkRateLimitConfig,
    accountConfig: customerMagicLinkRecipientRateLimitConfig,
    compoundIdentifier: rateLimitEmail,
    isolateByIdentifierWithoutTrustedIp: true,
  })
  if (rateLimitError) return rateLimitError

  if (body === undefined) {
    return NextResponse.json({ ok: true })
  }

  const parsed = magicLinkRequestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: true })
  }

  const { email } = parsed.data
  let tenantId: string
  try {
    const context = await resolveTenantContext(req, parsed.data.tenantId)
    tenantId = context.tenantId
  } catch (err) {
    if (err instanceof TenantResolutionError) {
      return NextResponse.json({ ok: true })
    }
    throw err
  }

  const container = await createRequestContainer()
  await requireCustomerPortalEnabled(container, tenantId)

  // Lookup, token minting and email delivery all happen inside a queue worker
  // (see workers/magicLinkDelivery.ts) so the response never depends on
  // whether the account exists — known and unknown emails return identically,
  // without waiting on a DB write or outbound email transport latency (#8889).
  // `detectLocale()` only reads the request's cookie/Accept-Language — it runs
  // identically regardless of whether the account exists, so capturing it here
  // preserves the recovery-email language once delivery moves to the worker.
  const locale = await detectLocale()
  await getMagicLinkDeliveryQueue().enqueue({ email, tenantId, locale })

  return NextResponse.json({ ok: true })
}

const successSchema = z.object({ ok: z.literal(true) })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Request magic link login',
  description: 'Sends a magic link to the customer email. When the customer portal is enabled, the response is independent of account existence.',
  tags: ['Customer Authentication'],
  requestBody: {
    schema: magicLinkRequestSchema,
    description: 'Magic link request with email.',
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
  summary: 'Request customer magic link',
  description: 'Handles magic link login requests for customer accounts.',
  methods: { POST: methodDoc },
}
