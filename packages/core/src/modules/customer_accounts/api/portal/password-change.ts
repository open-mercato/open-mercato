import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { passwordChangeSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { currentPasswordRateLimit } from '@open-mercato/shared/lib/auth/currentPasswordRateLimit'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function POST(req: Request) {
  const auth = await getCustomerAuthFromRequest(req, { throwOnPortalUnavailable: true })
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = passwordChangeSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Validation failed' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const customerUserService = container.resolve('customerUserService') as CustomerUserService
  const customerSessionService = container.resolve('customerSessionService') as CustomerSessionService
  const em = container.resolve('em') as EntityManager

  const user = await customerUserService.findById(auth.sub, auth.tenantId)
  if (!user) {
    return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
  }

  const { translate } = await resolveTranslations()
  const passwordLimit = currentPasswordRateLimit(getCachedRateLimiterService, 'customer', auth, translate)
  const blocked = await passwordLimit.check()
  if (blocked) return blocked

  const currentValid = await customerUserService.verifyPassword(user, parsed.data.currentPassword)
  if (!currentValid) {
    return NextResponse.json({ ok: false, error: 'Current password is incorrect' }, { status: 400 })
  }

  await em.transactional(async (trx) => {
    await customerUserService.updatePassword(user, parsed.data.newPassword, trx)
    await customerSessionService.revokeAllUserSessions(user.id, trx)
  })
  await passwordLimit.reset()

  const eventScope = { tenantId: auth.tenantId, organizationId: auth.orgId ?? null }
  void emitCustomerAccountsEvent('customer_accounts.password.changed', {
    userId: user.id,
    ...eventScope,
    changedBy: 'self',
    changedById: null,
    at: new Date().toISOString(),
  }, eventScope).catch(() => undefined)

  return NextResponse.json({ ok: true })
}

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Change customer password',
  description: 'Changes the authenticated customer user password after verifying the current password. Revokes all existing sessions.',
  tags: ['Customer Portal'],
  requestBody: { schema: passwordChangeSchema },
  responses: [{ status: 200, description: 'Password changed', schema: successSchema }],
  errors: [
    { status: 400, description: 'Current password incorrect or validation failed', schema: errorSchema },
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 429, description: 'Current password verification rate limit exceeded', schema: rateLimitErrorSchema },
    { status: 503, description: 'Rate limiter unavailable', schema: errorSchema.pick({ error: true }) },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Change customer password',
  methods: { POST: methodDoc },
}
