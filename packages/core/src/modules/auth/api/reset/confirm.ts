import { confirmPasswordResetSchema } from '@open-mercato/core/modules/auth/data/validators'
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { ApiKeyRevocationLog } from '@open-mercato/core/modules/api_keys/lib/userBoundKeys'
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

const logger = createLogger('auth').child({ component: 'reset-confirm' })

const resetConfirmRateLimitConfig = readEndpointRateLimitConfig('RESET_CONFIRM', {
  points: 5, duration: 300, keyPrefix: 'reset-confirm',
})

// validation via confirmPasswordResetSchema

export async function POST(req: Request) {
  const form = await req.formData()
  const token = String(form.get('token') ?? '')
  const password = String(form.get('password') ?? '')
  // Rate limit by IP — checked before validation and DB work
  const { error: rateLimitError } = await checkAuthRateLimit({ req, ipConfig: resetConfirmRateLimitConfig })
  if (rateLimitError) return rateLimitError
  const parsed = confirmPasswordResetSchema.safeParse({ token, password })
  if (!parsed.success) return NextResponse.json({ ok: false, error: 'Invalid request' }, { status: 400 })
  const c = await createRequestContainer()
  const auth = c.resolve<AuthService>('authService')
  const user = await auth.confirmPasswordReset(parsed.data.token, parsed.data.password, {
    actionLog: tryResolve<ApiKeyRevocationLog>(c, 'actionLogService'),
  })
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
      description: 'Validates the reset token and updates the user password. The user is signed out everywhere and the API keys that act as the user (personal AI/MCP keys and session keys) are revoked; organization API keys keep working. The returned `redirect` carries the resolved user\'s tenant as a navigation hint (`/login?tenant=...`) so a tenant-bound user lands on the tenant login entry; tenantless users get `/login`.',
      requestBody: {
        contentType: 'application/x-www-form-urlencoded',
        schema: confirmPasswordResetSchema,
      },
      responses: [
        { status: 200, description: 'Password reset succeeded', schema: passwordResetConfirmResponseSchema },
        { status: 400, description: 'Invalid token or payload', schema: passwordResetErrorSchema },
      ],
      errors: [
        { status: 429, description: 'Too many reset confirmation attempts', schema: rateLimitErrorSchema },
      ],
    },
  },
}
