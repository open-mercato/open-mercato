import { validatePasswordResetTokenSchema } from '@open-mercato/core/modules/auth/data/validators'
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { z } from 'zod'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { readBoundedRequestBytes, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks/body'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const resetValidateRateLimitConfig = readEndpointRateLimitConfig('RESET_VALIDATE', {
  points: 10, duration: 300, keyPrefix: 'reset-validate',
})
const RESET_FORM_MAX_BYTES = 16 * 1024
const RESET_TOKEN_MAX_LENGTH = 512

async function parseResetValidateToken(req: Request): Promise<string> {
  const rawContentType = req.headers.get('content-type') ?? ''
  const contentType = rawContentType.split(';')[0].trim().toLowerCase()
  try {
    const body = Buffer.from(await readBoundedRequestBytes(req, { maxBytes: RESET_FORM_MAX_BYTES }))
    if (contentType === 'application/x-www-form-urlencoded') {
      return String(new URLSearchParams(body.toString('utf8')).get('token') ?? '')
    }
    const form = await new Response(body, { headers: { 'content-type': rawContentType } }).formData()
    return String(form.get('token') ?? '')
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) throw error
    return ''
  }
}

export async function POST(req: Request) {
  let token: string
  try {
    token = await parseResetValidateToken(req)
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ ok: false, error: translate('auth.login.errors.generic') }, { status: 413 })
    }
    throw error
  }
  const rateLimitToken = token.trim().length <= RESET_TOKEN_MAX_LENGTH ? token : ''
  // Rate limit by trusted client IP, or per hashed token when no trusted proxy IP is available
  // so invented-token floods cannot globally lock out genuine password-reset links (#14949).
  const { error: rateLimitError } = await checkAuthRateLimit({
    req,
    ipConfig: resetValidateRateLimitConfig,
    compoundConfig: resetValidateRateLimitConfig,
    compoundIdentifier: rateLimitToken,
    isolateByIdentifierWithoutTrustedIp: true,
    directModeFallbackMode: 'slowdown',
  })
  if (rateLimitError) return rateLimitError
  const parsed = validatePasswordResetTokenSchema.safeParse({ token })
  // A malformed token is reported as simply not valid: the caller learns nothing
  // it could not learn by posting the same token to /api/auth/reset/confirm.
  if (!parsed.success) return NextResponse.json({ ok: true, valid: false })
  const container = await createRequestContainer()
  const auth = container.resolve<AuthService>('authService')
  const valid = await auth.isPasswordResetTokenValid(parsed.data.token)
  return NextResponse.json({ ok: true, valid })
}

export const metadata = { requireAuth: false }

const passwordResetValidateResponseSchema = z.object({
  ok: z.literal(true),
  valid: z.boolean(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Check a password reset token',
  methods: {
    POST: {
      summary: 'Check whether a password reset token is still usable',
      description: 'Reports whether a reset token exists, is unused, and has not expired, so the reset page can render a terminal state instead of a form the token can never submit. The token is never consumed and the response never distinguishes unknown, used, and expired tokens.',
      requestBody: {
        contentType: 'application/x-www-form-urlencoded',
        schema: validatePasswordResetTokenSchema,
      },
      responses: [
        { status: 200, description: 'Token state resolved', schema: passwordResetValidateResponseSchema },
      ],
      errors: [
        { status: 413, description: 'Reset validation payload is too large', schema: z.object({ ok: z.literal(false), error: z.string() }) },
        { status: 429, description: 'Too many token validation attempts', schema: rateLimitErrorSchema },
      ],
    },
  },
}
