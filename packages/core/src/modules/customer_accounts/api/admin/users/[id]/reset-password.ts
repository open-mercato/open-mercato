import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { adminResetPasswordSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import { findAdminScopedCustomerUser } from '@open-mercato/core/modules/customer_accounts/lib/adminOrganizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export const metadata = {}

export async function POST(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  if (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }
  if (organizationScope.selectionRejected) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        ok: false,
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      { status: 422 },
    )
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }
  const effectiveTenantId = organizationScope.tenantId ?? auth.tenantId ?? null
  if (!effectiveTenantId) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }
  const rbacOrganizationId = organizationScope.selectedId
    ?? (Array.isArray(organizationScope.filterIds) && organizationScope.filterIds.length === 1
      ? organizationScope.filterIds[0]
      : null)
  const rbacService = container.resolve('rbacService') as RbacService
  const hasAccess = await rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.manage'], {
    tenantId: effectiveTenantId,
    organizationId: rbacOrganizationId,
  })
  if (!hasAccess) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }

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
  const lookup = await findAdminScopedCustomerUser({
    container,
    auth,
    request: req,
    em,
    userId: params.id,
    requiredFeatures: ['customer_accounts.manage'],
    mutation: true,
  })
  if (!lookup.ok) return lookup.response
  const user = lookup.user
  if (user.organizationId !== rbacOrganizationId) {
    const hasTargetAccess = await rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.manage'], {
      tenantId: user.tenantId,
      organizationId: user.organizationId,
    })
    if (!hasTargetAccess) {
      return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
    }
  }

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
  }, organizationEventScope(user)).catch(() => undefined)

  const eventScope = { tenantId: user.tenantId, organizationId: user.organizationId }
  void emitCustomerAccountsEvent('customer_accounts.password.changed', {
    userId: user.id,
    ...eventScope,
    changedBy: 'admin',
    changedById: auth.sub,
    at: new Date().toISOString(),
  }, eventScope).catch(() => undefined)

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
