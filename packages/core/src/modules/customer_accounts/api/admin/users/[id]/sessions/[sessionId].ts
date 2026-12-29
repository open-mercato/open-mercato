import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CustomerUserSession } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { findAdminScopedCustomerUser } from '@open-mercato/core/modules/customer_accounts/lib/adminOrganizationScope'

export const metadata = {}

const paramsSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
})

export async function DELETE(req: Request, { params }: { params: { id: string; sessionId: string } }) {
  const parsedParams = paramsSchema.safeParse(params)
  if (!parsedParams.success) {
    return NextResponse.json({ ok: false, error: 'Invalid identifier' }, { status: 400 })
  }
  const { id: userId, sessionId } = parsedParams.data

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

  const em = container.resolve('em') as EntityManager
  const lookup = await findAdminScopedCustomerUser({
    container,
    auth,
    request: req,
    em,
    userId,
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
  const scope = { tenantId: user.tenantId, organizationId: user.organizationId }

  const session = await findOneWithDecryption(
    em,
    CustomerUserSession,
    { id: sessionId, user: user.id as any, deletedAt: null } as any,
    undefined,
    scope,
  )
  if (!session) {
    return NextResponse.json({ ok: false, error: 'Session not found' }, { status: 404 })
  }

  const customerSessionService = container.resolve('customerSessionService') as CustomerSessionService
  await customerSessionService.revokeSession(session.id)

  return NextResponse.json({ ok: true })
}

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Revoke a customer user session (admin)',
  description: 'Allows staff to end one active portal session of a customer user. The customer is signed out of that session on the next request.',
  tags: ['Customer Accounts Admin'],
  responses: [{ status: 200, description: 'Session revoked', schema: successSchema }],
  errors: [
    { status: 400, description: 'Invalid identifier', schema: errorSchema },
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'User or session not found', schema: errorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Revoke customer user session (admin)',
  pathParams: paramsSchema,
  methods: { DELETE: methodDoc },
}
