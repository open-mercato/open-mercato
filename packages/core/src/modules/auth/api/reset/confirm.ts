import { confirmPasswordResetSchema } from '@open-mercato/core/modules/auth/data/validators'
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { buildNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import notificationTypes from '@open-mercato/core/modules/auth/notifications'
import { z } from 'zod'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'
import { withTenantHintPath } from '@open-mercato/core/modules/auth/lib/tenantHint'
import { readBoundedRequestBytes, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks/body'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const logger = createLogger('auth').child({ component: 'reset-confirm' })

const resetConfirmRateLimitConfig = readEndpointRateLimitConfig('RESET_CONFIRM', {
  points: 5, duration: 300, keyPrefix: 'reset-confirm',
})
const RESET_FORM_MAX_BYTES = 16 * 1024
const RESET_TOKEN_MAX_LENGTH = 512

async function parseResetConfirmForm(req: Request): Promise<{ token: string; password: string }> {
  const rawContentType = req.headers.get('content-type') ?? ''
  const contentType = rawContentType.split(';')[0].trim().toLowerCase()
  try {
    const body = Buffer.from(await readBoundedRequestBytes(req, { maxBytes: RESET_FORM_MAX_BYTES }))
    if (contentType === 'application/x-www-form-urlencoded') {
      const params = new URLSearchParams(body.toString('utf8'))
      return {
        token: String(params.get('token') ?? ''),
        password: String(params.get('password') ?? ''),
      }
    }
    const form = await new Response(body, { headers: { 'content-type': rawContentType } }).formData()
    return {
      token: String(form.get('token') ?? ''),
      password: String(form.get('password') ?? ''),
    }
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) throw error
    return { token: '', password: '' }
  }
}

// validation via confirmPasswordResetSchema

export async function POST(req: Request) {
  let token: string
  let password: string
  try {
    ({ token, password } = await parseResetConfirmForm(req))
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ ok: false, error: translate('auth.login.errors.generic') }, { status: 413 })
    }
    throw error
  }
  const rateLimitToken = token.trim().length <= RESET_TOKEN_MAX_LENGTH ? token : ''
  // Rate limit by trusted client IP, or per hashed token when no trusted proxy IP is available
  // so invented-token floods cannot globally lock out genuine password resets (#14949).
  const { error: rateLimitError } = await checkAuthRateLimit({
    req,
    ipConfig: resetConfirmRateLimitConfig,
    compoundConfig: resetConfirmRateLimitConfig,
    compoundIdentifier: rateLimitToken,
    isolateByIdentifierWithoutTrustedIp: true,
    directModeFallbackMode: 'slowdown',
  })
  if (rateLimitError) return rateLimitError
  const parsed = confirmPasswordResetSchema.safeParse({ token, password })
  if (!parsed.success) return NextResponse.json({ ok: false, error: 'Invalid request' }, { status: 400 })
  const c = await createRequestContainer()
  const auth = c.resolve<AuthService>('authService')
  const user = await auth.confirmPasswordReset(parsed.data.token, parsed.data.password)
  if (!user) return NextResponse.json({ ok: false, error: 'Invalid or expired token' }, { status: 400 })
  const tenantId = user.tenantId ? String(user.tenantId) : null
  const organizationId = user.organizationId ? String(user.organizationId) : null
  void emitAuthEvent('auth.password.reset.completed', {
    id: String(user.id),
    tenantId,
    organizationId,
    at: new Date().toISOString(),
  }, { persistent: true, tenantId, organizationId }).catch(() => undefined)
  try {
    if (tenantId) {
      const notificationService = resolveNotificationService(c)
      const typeDef = notificationTypes.find((type) => type.type === 'auth.password_reset.completed')
      if (typeDef) {
        const notificationInput = buildNotificationFromType(typeDef, {
          recipientUserId: String(user.id),
          sourceEntityType: 'auth:user',
          sourceEntityId: String(user.id),
        })
        await notificationService.create(notificationInput, {
          tenantId,
          organizationId,
        })
      }
    }
  } catch (err) {
    logger.error('Failed to create notification', { err })
  }
  return NextResponse.json({ ok: true, redirect: withTenantHintPath('/login', user.tenantId) })
}

export const metadata = { requireAuth: false }

const passwordResetConfirmResponseSchema = z.object({
  ok: z.literal(true),
  redirect: z.string(),
})

const passwordResetErrorSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Confirm password reset',
  methods: {
    POST: {
      summary: 'Complete password reset',
      description: 'Validates the reset token and updates the user password. The returned `redirect` carries the resolved user\'s tenant as a navigation hint (`/login?tenant=...`) so a tenant-bound user lands on the tenant login entry; tenantless users get `/login`.',
      requestBody: {
        contentType: 'application/x-www-form-urlencoded',
        schema: confirmPasswordResetSchema,
      },
      responses: [
        { status: 200, description: 'Password reset succeeded', schema: passwordResetConfirmResponseSchema },
        { status: 400, description: 'Invalid token or payload', schema: passwordResetErrorSchema },
      ],
      errors: [
        { status: 413, description: 'Reset confirmation payload is too large', schema: passwordResetErrorSchema },
        { status: 429, description: 'Too many reset confirmation attempts', schema: rateLimitErrorSchema },
      ],
    },
  },
}
