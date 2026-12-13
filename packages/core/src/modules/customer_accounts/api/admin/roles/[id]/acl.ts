import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CustomerRole, CustomerRoleAcl } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { updateRoleAclSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { findRoleForUpdate, nextRoleVersion } from '@open-mercato/core/modules/customer_accounts/lib/customerRoleLock'

export const metadata = {}

const ROLE_RESOURCE_KIND = 'customer_accounts.role'

function invalidPayloadResponse(error: z.ZodError) {
  return NextResponse.json({ ok: false, error: 'Validation failed', details: error.flatten().fieldErrors }, { status: 400 })
}

export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }
  const tenantId = auth.tenantId

  const container = await createRequestContainer()
  const rbacService = container.resolve('rbacService') as RbacService
  const hasAccess = await rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.roles.manage'], { tenantId, organizationId: auth.orgId })
  if (!hasAccess) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = updateRoleAclSchema.safeParse(body)
  if (!parsed.success) return invalidPayloadResponse(parsed.error)

  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager
  const scope = { tenantId, organizationId: auth.orgId }

  const result = await em.transactional(async (tx) => {
    const role = await findRoleForUpdate(tx, params.id, scope)
    if (!role) {
      return NextResponse.json({ ok: false, error: 'Role not found' }, { status: 404 })
    }

    const currentVersion = role.updatedAt ?? role.createdAt ?? null
    try {
      enforceCommandOptimisticLock({
        resourceKind: ROLE_RESOURCE_KIND,
        resourceId: role.id,
        current: currentVersion,
        request: req,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      throw err
    }

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: { ...scope, userId: auth.sub },
      input: {
        resourceKind: ROLE_RESOURCE_KIND,
        resourceId: role.id,
        operation: 'update',
        mutationPayload: parsed.data,
      },
    })
    if (!guardResult.ok) return guardResult.response
    const payload = guardResult.modifiedPayload ? updateRoleAclSchema.safeParse(guardResult.modifiedPayload) : parsed
    if (!payload.success) return invalidPayloadResponse(payload.error)

    const acl = await findOneWithDecryption(tx, CustomerRoleAcl, { role: role.id, tenantId }, undefined, scope)
    const updates = {
      featuresJson: payload.data.features,
      isPortalAdmin: payload.data.isPortalAdmin ?? acl?.isPortalAdmin ?? false,
    }
    if (acl) {
      await tx.nativeUpdate(CustomerRoleAcl, { id: acl.id, tenantId }, updates)
    } else {
      tx.persist(tx.create(CustomerRoleAcl, { ...updates, role, tenantId, createdAt: new Date() }))
      await tx.flush()
    }

    const updatedAt = nextRoleVersion(currentVersion)
    await tx.nativeUpdate(CustomerRole, { ...scope, id: role.id }, { updatedAt })
    return { roleId: role.id, updatedAt, runAfterSuccess: guardResult.runAfterSuccess }
  })
  if (result instanceof Response) return result

  const customerRbacService = container.resolve('customerRbacService') as CustomerRbacService
  await customerRbacService.invalidateRoleCache(result.roleId, tenantId)

  await result.runAfterSuccess()

  return NextResponse.json({ ok: true, updatedAt: result.updatedAt.toISOString() })
}

const successSchema = z.object({ ok: z.literal(true), updatedAt: z.string().datetime() })
const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Update customer role ACL (admin)',
  description: 'Updates the ACL (features and portal admin flag) for a customer role. Invalidates RBAC cache after update.',
  tags: ['Customer Accounts Admin'],
  requestBody: { schema: updateRoleAclSchema },
  responses: [{ status: 200, description: 'ACL updated', schema: successSchema }],
  errors: [
    { status: 400, description: 'Validation failed', schema: errorSchema },
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'Role not found', schema: errorSchema },
    { status: 409, description: 'Stale ACL write (optimistic-lock conflict)', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Update customer role ACL (admin)',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: { PUT: methodDoc },
}
