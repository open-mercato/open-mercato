import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CustomerUserRole, CustomerUserSession } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { adminUpdateUserSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runAdminMutation } from '@open-mercato/core/modules/customer_accounts/lib/adminMutation'
import { findAdminScopedCustomerUser } from '@open-mercato/core/modules/customer_accounts/lib/adminOrganizationScope'

export const metadata = {}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function authorizeAdminUserScope(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
  req: Request,
  requiredFeatures: string[],
): Promise<
  | { ok: true; rbacService: RbacService; rbacOrganizationId: string | null }
  | { ok: false; response: NextResponse }
> {
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  if (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0) {
    return { ok: false, response: NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 }) }
  }
  if (organizationScope.selectionRejected) {
    const { translate } = await resolveTranslations()
    const headers = req.method === 'GET'
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          error: translate(
            'directory.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        { status: 422, ...(headers ? { headers } : {}) },
      ),
    }
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return { ok: false, response: NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 }) }
  }
  const effectiveTenantId = organizationScope.tenantId ?? auth.tenantId ?? null
  if (!effectiveTenantId) {
    return { ok: false, response: NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 }) }
  }
  const rbacOrganizationId = organizationScope.selectedId
    ?? (Array.isArray(organizationScope.filterIds) && organizationScope.filterIds.length === 1
      ? organizationScope.filterIds[0]
      : null)
  const rbacService = container.resolve('rbacService') as RbacService
  const hasAccess = await rbacService.userHasAllFeatures(auth.sub, requiredFeatures, {
    tenantId: effectiveTenantId,
    organizationId: rbacOrganizationId,
  })
  if (!hasAccess) {
    return { ok: false, response: NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 }) }
  }
  return { ok: true, rbacService, rbacOrganizationId }
}

export async function GET(req: Request, { params }: { params: { id: string } }) {
  if (!UUID_RE.test(params.id)) {
    return NextResponse.json({ ok: false, error: 'Invalid user ID' }, { status: 400 })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const authorized = await authorizeAdminUserScope(container, auth, req, ['customer_accounts.view'])
  if (!authorized.ok) return authorized.response

  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager

  const lookup = await findAdminScopedCustomerUser({
    container,
    auth,
    request: req,
    em,
    userId: params.id,
    requiredFeatures: ['customer_accounts.view'],
  })
  if (!lookup.ok) return lookup.response
  const user = lookup.user
  if (user.organizationId !== authorized.rbacOrganizationId) {
    const hasTargetAccess = await authorized.rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.view'], {
      tenantId: user.tenantId,
      organizationId: user.organizationId,
    })
    if (!hasTargetAccess) {
      return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
    }
  }
  const userScope = { tenantId: user.tenantId, organizationId: user.organizationId }

  const userRoles = await findWithDecryption(
    em,
    CustomerUserRole,
    { user: user.id as any, deletedAt: null } as any,
    { populate: ['role'] },
    userScope,
  )
  const roles = userRoles.map((ur) => ({
    id: (ur.role as any).id,
    name: (ur.role as any).name,
    slug: (ur.role as any).slug,
  }))

  const activeSessions = await findWithDecryption(
    em,
    CustomerUserSession,
    {
      user: user.id as any,
      deletedAt: null,
      expiresAt: { $gt: new Date() },
    } as any,
    { orderBy: { lastUsedAt: 'DESC' } },
    userScope,
  )

  const sessions = activeSessions.map((session) => ({
    id: session.id,
    ipAddress: (session as any).ipAddress || null,
    userAgent: (session as any).userAgent || null,
    lastUsedAt: (session as any).lastUsedAt || null,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
  }))

  return NextResponse.json({
    ok: true,
    id: user.id,
    tenantId: user.tenantId,
    organizationId: user.organizationId,
    email: user.email,
    displayName: user.displayName,
    emailVerifiedAt: user.emailVerifiedAt || null,
    isActive: user.isActive,
    lockedUntil: user.lockedUntil || null,
    lastLoginAt: user.lastLoginAt || null,
    customerEntityId: user.customerEntityId || null,
    personEntityId: user.personEntityId || null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt ?? user.createdAt ?? null,
    roles,
    sessions,
  })
}

export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const authorized = await authorizeAdminUserScope(container, auth, req, ['customer_accounts.manage'])
  if (!authorized.ok) return authorized.response

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = adminUpdateUserSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Validation failed', details: parsed.error.flatten().fieldErrors }, { status: 400 })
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
  if (lookup.user.organizationId !== authorized.rbacOrganizationId) {
    const hasTargetAccess = await authorized.rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.manage'], {
      tenantId: lookup.user.tenantId,
      organizationId: lookup.user.organizationId,
    })
    if (!hasTargetAccess) {
      return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
    }
  }

  return runAdminMutation({
    req, container, auth, organizationId: lookup.user.organizationId,
    resourceKind: 'customer_accounts.user', operation: 'update', id: params.id,
    data: parsed.data, schema: adminUpdateUserSchema,
  })
}

export async function DELETE(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const authorized = await authorizeAdminUserScope(container, auth, req, ['customer_accounts.manage'])
  if (!authorized.ok) return authorized.response

  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager

  const lookup = await findAdminScopedCustomerUser({
    container,
    auth,
    request: req,
    em,
    userId: params.id,
    requiredFeatures: ['customer_accounts.manage'],
    mutation: true,
    includePendingDeletionCleanup: true,
  })
  if (!lookup.ok) return lookup.response
  if (lookup.user.organizationId !== authorized.rbacOrganizationId) {
    const hasTargetAccess = await authorized.rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.manage'], {
      tenantId: lookup.user.tenantId,
      organizationId: lookup.user.organizationId,
    })
    if (!hasTargetAccess) {
      return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
    }
  }

  return runAdminMutation({
    req, container, auth, organizationId: lookup.user.organizationId,
    resourceKind: 'customer_accounts.user', operation: 'delete', id: params.id,
  })
}

const roleSchema = z.object({ id: z.string().uuid(), name: z.string(), slug: z.string() })
const userDetailSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid().optional(),
  email: z.string(),
  displayName: z.string(),
  emailVerified: z.boolean(),
  isActive: z.boolean(),
  lockedUntil: z.string().datetime().nullable(),
  lastLoginAt: z.string().datetime().nullable(),
  failedLoginAttempts: z.number(),
  customerEntityId: z.string().uuid().nullable(),
  personEntityId: z.string().uuid().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime().nullable(),
  roles: z.array(roleSchema),
  activeSessionCount: z.number(),
})

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() })

const getMethodDoc: OpenApiMethodDoc = {
  summary: 'Get customer user detail (admin)',
  description: 'Returns full customer user details including CRM links, roles, and active session count.',
  tags: ['Customer Accounts Admin'],
  responses: [{
    status: 200,
    description: 'User detail',
    schema: z.object({ ok: z.literal(true), user: userDetailSchema }),
  }],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'User not found', schema: errorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
  ],
}

const putMethodDoc: OpenApiMethodDoc = {
  summary: 'Update customer user (admin)',
  description: 'Updates a customer user. Staff can update status, lock, CRM links, and roles. Role assignment bypasses customer_assignable check.',
  tags: ['Customer Accounts Admin'],
  requestBody: { schema: adminUpdateUserSchema },
  responses: [{ status: 200, description: 'User updated', schema: successSchema }],
  errors: [
    { status: 400, description: 'Validation failed or role not found', schema: errorSchema },
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'User not found', schema: errorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
  ],
}

const deleteMethodDoc: OpenApiMethodDoc = {
  summary: 'Delete customer user (admin)',
  description: 'Anonymizes and soft deletes a customer user and revokes all their active sessions.',
  tags: ['Customer Accounts Admin'],
  responses: [{ status: 200, description: 'User deleted', schema: successSchema }],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'User not found', schema: errorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Customer user detail management (admin)',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    GET: getMethodDoc,
    PUT: putMethodDoc,
    DELETE: deleteMethodDoc,
  },
}
