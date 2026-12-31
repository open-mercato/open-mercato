import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
<<<<<<< HEAD
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
=======
import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import { resolveAuthorizedAdminCustomerUser } from '@open-mercato/core/modules/customer_accounts/lib/adminUserRequestScope'
>>>>>>> ff8ed438d8 (fix(customer_accounts): enforce authorized organization scope in admin domain-mappings and user routes (#14876) (#14880))
import { resolveCustomerPortalRoot } from '@open-mercato/core/modules/customer_accounts/lib/customerUrl'

export const metadata = {}

export async function POST(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
<<<<<<< HEAD
  const rbacService = container.resolve('rbacService') as RbacService
  const hasAccess = await rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.manage'], { tenantId: auth.tenantId, organizationId: auth.orgId })
  if (!hasAccess) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }

  const customerUserService = container.resolve('customerUserService') as CustomerUserService
  const user = await customerUserService.findById(params.id, auth.tenantId!, auth.orgId)
  if (!user) {
    return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
  }
=======
  const em = container.resolve('em') as EntityManager
  const lookup = await resolveAuthorizedAdminCustomerUser({
    container,
    auth,
    request: req,
    em,
    userId: params.id,
    requiredFeatures: ['customer_accounts.manage'],
  })
  if (!lookup.ok) return lookup.response
  const user = lookup.user
>>>>>>> ff8ed438d8 (fix(customer_accounts): enforce authorized organization scope in admin domain-mappings and user routes (#14876) (#14880))

  const portalRoot = await resolveCustomerPortalRoot(user.organizationId, { container, allowRelative: true })
  const customerTokenService = container.resolve('customerTokenService') as CustomerTokenService
  const rawToken = await customerTokenService.createPasswordReset(user.id, user.tenantId)

  const resetLink = `/portal/reset-password?token=${rawToken}`
  const resolvedResetLink = portalRoot
    ? `${portalRoot}/reset-password?token=${encodeURIComponent(rawToken)}`
    : undefined

  void emitCustomerAccountsEvent('customer_accounts.password.reset', {
    id: user.id,
    recipientUserId: user.id,
    email: user.email,
    tenantId: user.tenantId,
    organizationId: user.organizationId,
    resetBy: auth.sub,
  }).catch(() => undefined)

  return NextResponse.json({ ok: true, resetLink, resolvedResetLink })
}

const successSchema = z.object({ ok: z.literal(true), resetLink: z.string(), resolvedResetLink: z.string().optional() })
const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Send password reset link for customer user (admin)',
  description: 'Creates a password reset token and returns the legacy relative resetLink. When the organization portal address is available, resolvedResetLink provides the complete portal path or an absolute URL.',
  tags: ['Customer Accounts Admin'],
  responses: [{ status: 200, description: 'Reset link generated', schema: successSchema }],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'User not found', schema: errorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Send password reset link for customer user (admin)',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: { POST: methodDoc },
}
