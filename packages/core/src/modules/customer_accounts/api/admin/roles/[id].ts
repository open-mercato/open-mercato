import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CustomerRole, CustomerRoleAcl, CustomerUserRole } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { updateRoleSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findRoleForUpdate, nextRoleVersion } from '@open-mercato/core/modules/customer_accounts/lib/customerRoleLock'

export const metadata = {}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function GET(req: Request, { params }: { params: { id: string } }) {
  if (!UUID_RE.test(params.id)) {
    return NextResponse.json({ ok: false, error: 'Invalid role ID' }, { status: 400 })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const rbacService = container.resolve('rbacService') as RbacService
  const hasAccess = await rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.view'], { tenantId: auth.tenantId, organizationId: auth.orgId })
  if (!hasAccess) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }

  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager

  const role = await em.findOne(CustomerRole, {
    id: params.id,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    deletedAt: null,
  })
  if (!role) {
    return NextResponse.json({ ok: false, error: 'Role not found' }, { status: 404 })
  }

  const acl = await em.findOne(CustomerRoleAcl, {
    role: role.id as any,
    tenantId: auth.tenantId,
  })

  const features = acl && Array.isArray(acl.featuresJson) ? acl.featuresJson : []

  return NextResponse.json({
    ok: true,
    id: role.id,
    name: role.name,
    slug: role.slug,
    description: role.description || null,
    isDefault: role.isDefault,
    isSystem: role.isSystem,
    customerAssignable: role.customerAssignable,
    createdAt: role.createdAt,
    updatedAt: role.updatedAt ?? role.createdAt ?? null,
    features,
  })
}

export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const rbacService = container.resolve('rbacService') as RbacService
  const hasAccess = await rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.roles.manage'], { tenantId: auth.tenantId, organizationId: auth.orgId })
  if (!hasAccess) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = updateRoleSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Validation failed', details: parsed.error.flatten().fieldErrors }, { status: 400 })
  }

  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager
  const { scope } = target

<<<<<<< HEAD
  const role = await em.findOne(CustomerRole, {
    id: params.id,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    deletedAt: null,
  })
  if (!role) {
    return NextResponse.json({ ok: false, error: 'Role not found' }, { status: 404 })
  }

  if (role.isSystem && parsed.data.name !== undefined && parsed.data.name !== role.name) {
    return NextResponse.json({ ok: false, error: 'Cannot change name of a system role' }, { status: 400 })
  }

  // Optimistic lock: refuse a stale overwrite so two admins editing the same role
  // in parallel cannot silently clobber each other (#2055). Strictly additive.
  try {
    await enforceCommandOptimisticLockWithGuards(container, {
      resourceKind: 'customer_accounts.role',
      resourceId: role.id,
      current: role.updatedAt ?? role.createdAt ?? null,
      request: req,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }

  // Always bump updated_at so the lock version advances on every save — `nativeUpdate`
  // bypasses MikroORM's `onUpdate` hook, so set it explicitly.
  const nextUpdatedAt = new Date()
  const updates: Record<string, unknown> = { updatedAt: nextUpdatedAt }
  if (parsed.data.name !== undefined) updates.name = parsed.data.name
  if (parsed.data.description !== undefined) updates.description = parsed.data.description
  if (parsed.data.isDefault !== undefined) updates.isDefault = parsed.data.isDefault
  if (parsed.data.customerAssignable !== undefined) updates.customerAssignable = parsed.data.customerAssignable

  await em.nativeUpdate(CustomerRole, {
    id: role.id,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  }, updates)

  void emitCustomerAccountsEvent('customer_accounts.role.updated', {
    id: role.id,
    name: updates.name as string || role.name,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  }).catch(() => undefined)
=======
  const result = await em.transactional(async (tx) => {
    const role = await findRoleForUpdate(tx, params.id, scope)
    if (!role) {
      return NextResponse.json({ ok: false, error: 'Role not found' }, { status: 404 })
    }

    if (role.isSystem && parsed.data.name !== undefined && parsed.data.name !== role.name) {
      return NextResponse.json({ ok: false, error: 'Cannot change name of a system role' }, { status: 400 })
    }

    const currentVersion = role.updatedAt ?? role.createdAt ?? null
    try {
      await enforceCommandOptimisticLockWithGuards(container, {
        resourceKind: 'customer_accounts.role',
        resourceId: role.id,
        current: currentVersion,
        request: req,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      throw err
    }

    const updatedAt = nextRoleVersion(currentVersion)
    await tx.nativeUpdate(CustomerRole, { ...scope, id: role.id }, { ...parsed.data, updatedAt })
    return { role, updatedAt }
  })
  if (result instanceof Response) return result
  const { role, updatedAt } = result

  void emitCustomerAccountsEvent('customer_accounts.role.updated', {
    id: role.id,
    name: parsed.data.name ?? role.name,
    ...scope,
  }, organizationEventScope(scope)).catch(() => undefined)
>>>>>>> cd1839689d (fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes (#12773))

  return NextResponse.json({ ok: true, updatedAt: updatedAt.toISOString() })
}

export async function DELETE(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const rbacService = container.resolve('rbacService') as RbacService
  const hasAccess = await rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.roles.manage'], { tenantId: auth.tenantId, organizationId: auth.orgId })
  if (!hasAccess) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }

  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager
<<<<<<< HEAD

  const role = await em.findOne(CustomerRole, {
    id: params.id,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    deletedAt: null,
  })
  if (!role) {
    return NextResponse.json({ ok: false, error: 'Role not found' }, { status: 404 })
  }

=======
>>>>>>> cd1839689d (fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes (#12773))
  const { translate } = await resolveTranslations()
  const { scope } = target

  const result = await em.transactional(async (tx) => {
    const role = await findRoleForUpdate(tx, params.id, scope)
    if (!role) {
      return NextResponse.json({ ok: false, error: 'Role not found' }, { status: 404 })
    }

    // System roles are seed-provided defaults but may still be removed once they are no
    // longer needed (#3556). Only the default role is hard-protected here because signup
    // auto-assigns it to new portal users — reassign the default first, then delete.
    if (role.isDefault) {
      return NextResponse.json({ ok: false, error: translate('customer_accounts.admin.roles.error.deleteDefault', 'Cannot delete the default role. Set another role as default first.') }, { status: 400 })
    }

    // Optimistic lock: refuse a stale delete. Strictly additive.
    try {
      await enforceCommandOptimisticLockWithGuards(container, {
        resourceKind: 'customer_accounts.role',
        resourceId: role.id,
        current: role.updatedAt ?? role.createdAt ?? null,
        request: req,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      throw err
    }

    const assignedUsersCount = await tx.count(CustomerUserRole, {
      role: role.id,
      deletedAt: null,
    })
    if (assignedUsersCount > 0) {
      return NextResponse.json({ ok: false, error: translate('customer_accounts.admin.roles.error.deleteAssigned', 'Cannot delete role with {count} assigned user(s). Reassign users first.', { count: assignedUsersCount }) }, { status: 400 })
    }

    await tx.nativeUpdate(CustomerRole, {
      id: role.id,
      ...scope,
    }, { deletedAt: new Date() })
    await tx.nativeUpdate(CustomerRoleAcl, {
      role: role.id,
      tenantId: scope.tenantId,
    }, { deletedAt: new Date() })

    return role
  })
<<<<<<< HEAD
  if (assignedUsersCount > 0) {
    return NextResponse.json({ ok: false, error: translate('customer_accounts.admin.roles.error.deleteAssigned', 'Cannot delete role with {count} assigned user(s). Reassign users first.', { count: assignedUsersCount }) }, { status: 400 })
  }

  await em.nativeUpdate(CustomerRole, {
    id: role.id,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  }, { deletedAt: new Date() })
  await em.nativeUpdate(CustomerRoleAcl, {
    role: role.id as any,
    tenantId: auth.tenantId,
  }, { deletedAt: new Date() })
=======
  if (result instanceof Response) return result
  const role = result
>>>>>>> cd1839689d (fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes (#12773))

  void emitCustomerAccountsEvent('customer_accounts.role.deleted', {
    id: role.id,
    name: role.name,
    slug: role.slug,
<<<<<<< HEAD
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  }).catch(() => undefined)
=======
    ...scope,
  }, organizationEventScope(scope)).catch(() => undefined)
>>>>>>> cd1839689d (fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes (#12773))

  return NextResponse.json({ ok: true })
}

const aclSchema = z.object({
  features: z.array(z.string()),
  isPortalAdmin: z.boolean(),
})
const roleDetailSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  isDefault: z.boolean(),
  isSystem: z.boolean(),
  customerAssignable: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime().nullable(),
  acl: aclSchema,
})

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const getMethodDoc: OpenApiMethodDoc = {
  summary: 'Get customer role detail (admin)',
  description: 'Returns full customer role details including ACL features.',
  tags: ['Customer Accounts Admin'],
  responses: [{
    status: 200,
    description: 'Role detail with ACL',
    schema: z.object({ ok: z.literal(true), role: roleDetailSchema }),
  }],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'Role not found', schema: errorSchema },
  ],
}

const putMethodDoc: OpenApiMethodDoc = {
  summary: 'Update customer role (admin)',
  description: 'Updates a customer role. System roles are protected from name changes.',
  tags: ['Customer Accounts Admin'],
  requestBody: { schema: updateRoleSchema },
  responses: [{ status: 200, description: 'Role updated', schema: successSchema }],
  errors: [
    { status: 400, description: 'Validation failed or system role restriction', schema: errorSchema },
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'Role not found', schema: errorSchema },
  ],
}

const deleteMethodDoc: OpenApiMethodDoc = {
  summary: 'Delete customer role (admin)',
  description: 'Soft deletes a customer role and its ACL. The default role (auto-assigned to new portal users) and roles with assigned users cannot be deleted.',
  tags: ['Customer Accounts Admin'],
  responses: [{ status: 200, description: 'Role deleted', schema: successSchema }],
  errors: [
    { status: 400, description: 'Default role or has assigned users', schema: errorSchema },
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'Role not found', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Customer role detail management (admin)',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    GET: getMethodDoc,
    PUT: putMethodDoc,
    DELETE: deleteMethodDoc,
  },
}
