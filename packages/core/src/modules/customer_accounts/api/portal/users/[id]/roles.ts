import { LockMode } from '@mikro-orm/core'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getCustomerAuthFromRequest, requireCustomerFeature } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerRole, CustomerUser, CustomerUserRole } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { assignRolesSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  checkPortalRoleAssignmentCeiling,
  findActiveTargetUserRoles,
  hasPortalCallerPrivilegeCeilingOverTarget,
  isPortalAdminRoleSlug,
  loadPortalRolesEffectiveAcl,
  mergePortalAcls,
  resolvePortalUserMutationDenialMessage,
} from '@open-mercato/core/modules/customer_accounts/lib/portalRoleGuard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const auth = await getCustomerAuthFromRequest(req, { throwOnPortalUnavailable: true })
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const customerRbacService = container.resolve('customerRbacService') as CustomerRbacService

  try {
    await requireCustomerFeature(auth, ['portal.users.roles.manage'], customerRbacService)
  } catch (response) {
    return response as NextResponse
  }

  if (!auth.customerEntityId) {
    return NextResponse.json({ ok: false, error: 'No company association' }, { status: 403 })
  }

  const rbacScope = { tenantId: auth.tenantId, organizationId: auth.orgId }

  if (params.id === auth.sub) {
    const callerAcl = await customerRbacService.loadAcl(auth.sub, rbacScope, { bypassCache: true })
    if (!callerAcl.isPortalAdmin) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_modify_own_roles', translate) },
        { status: 403 },
      )
    }
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = assignRolesSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Validation failed' }, { status: 400 })
  }

  const em = container.resolve('em') as EntityManager

  // Replace assignable roles in the current organization atomically while locking
  // the target user and requested roles against concurrent mutations (#8736, #13952)
  // and preserving non-assignable roles, other-organization roles, and soft-deleted rows (#2337, #9121).
  const assignmentError = await em.transactional(async (tx) => {
    const targetUser = await findOneWithDecryption(tx, CustomerUser, {
      ...rbacScope,
      id: params.id,
      customerEntityId: auth.customerEntityId,
      deletedAt: null,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, rbacScope)
    if (!targetUser) {
      return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
    }

    const requestedRoleIds = parsed.data.roleIds
    const fetchedRoles = requestedRoleIds.length > 0
      ? await findWithDecryption(
          tx,
          CustomerRole,
          { ...rbacScope, id: { $in: requestedRoleIds }, deletedAt: null },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } },
          rbacScope,
        )
      : []
    const fetchedRolesById = new Map(fetchedRoles.map((role) => [role.id, role]))
    const validatedRoles: CustomerRole[] = []
    const seenRoleIds = new Set<string>()
    for (const roleId of requestedRoleIds) {
      const role = fetchedRolesById.get(roleId)
      if (!role || !role.customerAssignable) {
        return NextResponse.json({ ok: false, error: 'Role not found or not assignable' }, { status: 400 })
      }
      if (!seenRoleIds.has(role.id)) {
        seenRoleIds.add(role.id)
        validatedRoles.push(role)
      }
    }

    const existingUserRoles = await findActiveTargetUserRoles(tx, targetUser.id, rbacScope)
    const preservedRoleIds = new Set<string>()
    const currentOrgExistingRoles: Array<InstanceType<typeof CustomerRole>> = []
    let targetHasProtectedRole = false
    for (const link of existingUserRoles) {
      const role = link.role as InstanceType<typeof CustomerRole> | null | undefined
      if (!role) continue
      if (!role.customerAssignable) {
        preservedRoleIds.add(role.id)
        targetHasProtectedRole = true
      } else if (isPortalAdminRoleSlug(role)) {
        targetHasProtectedRole = true
      }
      // Preserve any role belonging to a different organization so org-scoped updates
      // never wipe the user's roles in sibling organizations (#9121).
      if (role.organizationId && role.organizationId !== auth.orgId) {
        preservedRoleIds.add(role.id)
      } else {
        currentOrgExistingRoles.push(role)
      }
    }

    const callerAcl = await customerRbacService.loadAcl(auth.sub, rbacScope, { bypassCache: true, em: tx })
    if (!callerAcl.isPortalAdmin) {
      if (params.id === auth.sub) {
        const { translate } = await resolveTranslations()
        return NextResponse.json(
          { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_modify_own_roles', translate) },
          { status: 403 },
        )
      }
      if (targetHasProtectedRole) {
        const { translate } = await resolveTranslations()
        return NextResponse.json(
          { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_modify_protected_user_roles', translate) },
          { status: 403 },
        )
      }
      const loadedTargetAcl = await customerRbacService.loadAcl(targetUser.id, rbacScope, { bypassCache: true, em: tx })
      const currentOrgRolesAcl = await loadPortalRolesEffectiveAcl(tx, currentOrgExistingRoles, rbacScope)
      const targetAcl = mergePortalAcls(loadedTargetAcl, currentOrgRolesAcl)
      if (targetAcl.isPortalAdmin) {
        const { translate } = await resolveTranslations()
        return NextResponse.json(
          { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_modify_portal_admin_roles', translate) },
          { status: 403 },
        )
      }
      if (!hasPortalCallerPrivilegeCeilingOverTarget(callerAcl, targetAcl)) {
        const { translate } = await resolveTranslations()
        return NextResponse.json(
          { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_modify_higher_privileged_user_roles', translate) },
          { status: 403 },
        )
      }
      const denialCode = await checkPortalRoleAssignmentCeiling(tx, callerAcl, validatedRoles, rbacScope)
      if (denialCode) {
        const { translate } = await resolveTranslations()
        return NextResponse.json(
          { ok: false, error: resolvePortalUserMutationDenialMessage(denialCode, translate) },
          { status: 403 },
        )
      }
    }

    const preservedIds = Array.from(preservedRoleIds)
    const deleteWhere: FilterQuery<CustomerUserRole> = preservedIds.length > 0
      ? { user: targetUser.id, deletedAt: null, role: { $nin: preservedIds } }
      : { user: targetUser.id, deletedAt: null }
    await tx.nativeDelete(CustomerUserRole, deleteWhere)
    for (const role of validatedRoles) {
      if (preservedRoleIds.has(role.id)) continue
      const userRole = tx.create(CustomerUserRole, {
        user: targetUser,
        role,
        createdAt: new Date(),
      })
      tx.persist(userRole)
    }
    return null
  })
  if (assignmentError) return assignmentError

  await customerRbacService.invalidateUserCache(params.id, auth.tenantId)

  return NextResponse.json({ ok: true })
}

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Update portal user roles',
  description: 'Assigns new roles to a company portal user.',
  tags: ['Customer Portal'],
  requestBody: { schema: assignRolesSchema },
  responses: [{ status: 200, description: 'Roles updated', schema: successSchema }],
  errors: [
    { status: 400, description: 'Validation failed', schema: errorSchema },
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'User not found', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Update portal user roles',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: { PUT: methodDoc },
}
