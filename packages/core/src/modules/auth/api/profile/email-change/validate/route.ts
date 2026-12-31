import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { validateEmailChangeTokenSchema } from '@open-mercato/core/modules/auth/data/validators'
import {
  doesSessionMatchEmailChange,
  findUsableEmailChangeRequestByToken,
} from '@open-mercato/core/modules/auth/lib/profileEmailChange'

const emailChangeValidateRateLimitConfig = readEndpointRateLimitConfig('EMAIL_CHANGE_VALIDATE', {
  points: 10,
  duration: 300,
  keyPrefix: 'email-change-validate',
})

async function readTokenFromRequest(req: Request): Promise<string> {
  const contentType = req.headers.get('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
    const form = await req.formData().catch(() => null)
    const raw = form?.get('token')
    return typeof raw === 'string' ? raw : ''
  }
  const body = await readJsonSafe<{ token?: unknown }>(req, {})
  return typeof body?.token === 'string' ? body.token : ''
}

export async function POST(req: Request) {
  if (isCrossSiteBrowserRequest(req)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { ok: false, error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }

  const { error: rateLimitError } = await checkAuthRateLimit({
    req,
    ipConfig: emailChangeValidateRateLimitConfig,
  })
  if (rateLimitError) return rateLimitError

  const rawToken = await readTokenFromRequest(req)
  const parsed = validateEmailChangeTokenSchema.safeParse({ token: rawToken })
  if (!parsed.success) {
    return NextResponse.json({ ok: true, valid: false })
  }

  const auth = await getAuthFromRequest(req)
  if (auth?.isApiKey) {
    return NextResponse.json({ ok: true, valid: false })
  }

  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em')
  const resolved = await findUsableEmailChangeRequestByToken(em, parsed.data.token)
  if (!resolved) {
    return NextResponse.json({ ok: true, valid: false })
  }

  if (!doesSessionMatchEmailChange(auth, resolved)) {
    return NextResponse.json({ ok: true, valid: false })
  }

  return NextResponse.json({ ok: true, valid: true })
}

export const metadata = {
  POST: { requireAuth: false },
}

const validateResponseSchema = z.object({
  ok: z.literal(true),
  valid: z.boolean(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Check an email-change confirmation token',
  methods: {
    POST: {
      summary: 'Check whether an email-change confirmation token is still usable',
      description: 'Non-mutating check reporting whether a pending email-change token exists, is unused, has not expired, and belongs to an eligible account. Does not consume the token or disclose account data.',
      requestBody: {
        contentType: 'application/json',
        schema: validateEmailChangeTokenSchema,
      },
      responses: [
        { status: 200, description: 'Token validity resolved', schema: validateResponseSchema },
        { status: 403, description: 'Cross-site browser request rejected', schema: z.object({ ok: z.literal(false), error: z.string() }) },
      ],
      errors: [
        { status: 429, description: 'Too many validation attempts', schema: rateLimitErrorSchema },
      ],
    },
  },
}
