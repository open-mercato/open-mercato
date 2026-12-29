import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findAdminScopedCustomerUser } from '@open-mercato/core/modules/customer_accounts/lib/adminOrganizationScope'
import type { CustomerSessionService } from '../../../../services/customerSessionService'
import { emitCustomerEmailVerified, verifyCustomerEmail } from '../../../../lib/verifyCustomerEmail'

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

  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager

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
  const target = lookup.user
  if (target.organizationId !== rbacOrganizationId) {
    const hasTargetAccess = await rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.manage'], {
      tenantId: target.tenantId,
      organizationId: target.organizationId,
    })
    if (!hasTargetAccess) {
      return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
    }
  }

  const scope = { userId: target.id, tenantId: target.tenantId, organizationId: target.organizationId }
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
