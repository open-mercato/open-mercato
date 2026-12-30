import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
<<<<<<< HEAD
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
=======
import { resolveAuthorizedAdminCustomerUser } from '@open-mercato/core/modules/customer_accounts/lib/adminUserRequestScope'
>>>>>>> ff8ed438d8 (fix(customer_accounts): enforce authorized organization scope in admin domain-mappings and user routes (#14876) (#14880))
import type { CustomerSessionService } from '../../../../services/customerSessionService'
import { emitCustomerEmailVerified, verifyCustomerEmail } from '../../../../lib/verifyCustomerEmail'

export const metadata = {}

export async function POST(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager

<<<<<<< HEAD
  if (!auth.tenantId || !auth.orgId) {
    return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
  }
  const scope = { userId: params.id, tenantId: auth.tenantId, organizationId: auth.orgId }
=======
  const lookup = await resolveAuthorizedAdminCustomerUser({
    container,
    auth,
    request: req,
    em,
    userId: params.id,
    requiredFeatures: ['customer_accounts.manage'],
  })
  if (!lookup.ok) return lookup.response
  const target = lookup.user

  const scope = { userId: target.id, tenantId: target.tenantId, organizationId: target.organizationId }
>>>>>>> ff8ed438d8 (fix(customer_accounts): enforce authorized organization scope in admin domain-mappings and user routes (#14876) (#14880))
  const sessions = container.resolve<CustomerSessionService>('customerSessionService')
  const result = await em.transactional((tx) => verifyCustomerEmail(tx, scope, sessions))
  if (!result) {
    return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
  }
  if (!result.newlyVerified) {
    return NextResponse.json({ ok: true, alreadyVerified: true })
  }
  emitCustomerEmailVerified(result.user, auth.sub)

  return NextResponse.json({ ok: true })
}

const successSchema = z.object({ ok: z.literal(true), alreadyVerified: z.boolean().optional() })
const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Verify customer user email (admin)',
  description: 'Allows staff to manually mark a customer user email as verified.',
  tags: ['Customer Accounts Admin'],
  responses: [{ status: 200, description: 'Email verified', schema: successSchema }],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'User not found', schema: errorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Verify customer user email (admin)',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: { POST: methodDoc },
}
