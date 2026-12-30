import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { adminResetPasswordSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
<<<<<<< HEAD
=======
import {
  authorizeAdminUserRequest,
  findAuthorizedAdminCustomerUser,
} from '@open-mercato/core/modules/customer_accounts/lib/adminUserRequestScope'
>>>>>>> ff8ed438d8 (fix(customer_accounts): enforce authorized organization scope in admin domain-mappings and user routes (#14876) (#14880))
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export const metadata = {}

export async function POST(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const authorization = await authorizeAdminUserRequest({
    container,
    auth,
    request: req,
    requiredFeatures: ['customer_accounts.manage'],
  })
  if (!authorization.ok) return authorization.response

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = adminResetPasswordSchema.safeParse(body)
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ ok: false, error: translate('customer_accounts.admin.detail.resetPassword.error.validation'), details: parsed.error.flatten().fieldErrors }, { status: 400 })
  }

  const customerUserService = container.resolve('customerUserService') as CustomerUserService
  const customerSessionService = container.resolve('customerSessionService') as CustomerSessionService
  const em = container.resolve('em') as EntityManager
<<<<<<< HEAD
  const user = await customerUserService.findById(params.id, auth.tenantId!, auth.orgId)
  if (!user) {
    return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
  }
=======
  const lookup = await findAuthorizedAdminCustomerUser({
    authorized: authorization.authorized,
    auth,
    em,
    userId: params.id,
    requiredFeatures: ['customer_accounts.manage'],
  })
  if (!lookup.ok) return lookup.response
  const user = lookup.user
>>>>>>> ff8ed438d8 (fix(customer_accounts): enforce authorized organization scope in admin domain-mappings and user routes (#14876) (#14880))

  await em.transactional(async (trx) => {
    await customerUserService.updatePassword(user, parsed.data.newPassword, trx)
    await customerSessionService.revokeAllUserSessions(user.id, trx)
  })

  void emitCustomerAccountsEvent('customer_accounts.password.reset', {
    id: user.id,
    recipientUserId: user.id,
    email: user.email,
    tenantId: user.tenantId,
    organizationId: user.organizationId,
    resetBy: auth.sub,
  }).catch(() => undefined)

  void emitCustomerAccountsEvent('customer_accounts.password.changed', {
    userId: user.id,
    tenantId: user.tenantId,
    organizationId: user.organizationId,
    changedBy: 'admin',
    changedById: auth.sub,
    at: new Date().toISOString(),
  }).catch(() => undefined)

  return NextResponse.json({ ok: true })
}

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Reset customer user password (admin)',
  description: 'Allows staff to set a new password for a customer user.',
  tags: ['Customer Accounts Admin'],
  requestBody: { schema: adminResetPasswordSchema },
  responses: [{ status: 200, description: 'Password reset', schema: successSchema }],
  errors: [
    { status: 400, description: 'Validation failed', schema: errorSchema },
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'User not found', schema: errorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Reset customer user password (admin)',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: { POST: methodDoc },
}
