import { LockMode } from '@mikro-orm/core'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getCustomerAuthFromRequest, requireCustomerFeature } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerRole, CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import {
  findActiveTargetUserRoles,
  hasPortalCallerPrivilegeCeilingOverTarget,
  isPortalAdminRoleSlug,
  loadPortalRolesEffectiveAcl,
  mergePortalAcls,
  resolvePortalUserMutationDenialMessage,
} from '@open-mercato/core/modules/customer_accounts/lib/portalRoleGuard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function DELETE(req: Request, { params }: { params: { id: string } }) {
  const auth = await getCustomerAuthFromRequest(req, { throwOnPortalUnavailable: true })
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const customerRbacService = container.resolve('customerRbacService') as CustomerRbacService

  try {
    await requireCustomerFeature(auth, ['portal.users.manage'], customerRbacService)
  } catch (response) {
    return response as NextResponse
  }

  if (!auth.customerEntityId) {
    return NextResponse.json({ ok: false, error: 'No company association' }, { status: 403 })
  }

  if (params.id === auth.sub) {
    return NextResponse.json({ ok: false, error: 'Cannot delete your own account' }, { status: 400 })
  }

  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager
  const customerUserService = container.resolve('customerUserService') as CustomerUserService
  const customerSessionService = container.resolve('customerSessionService') as CustomerSessionService

  const targetUser = await em.findOne(CustomerUser, {
    id: params.id,
    customerEntityId: auth.customerEntityId,
    tenantId: auth.tenantId,
<<<<<<< HEAD
    deletedAt: null,
  })
  if (!targetUser) {
    return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
  }

  const rbacScope = { tenantId: auth.tenantId, organizationId: auth.orgId }
  const callerAcl = await customerRbacService.loadAcl(auth.sub, rbacScope)
  if (!callerAcl.isPortalAdmin) {
    const targetUserRoles = await findActiveTargetUserRoles(em, targetUser.id, rbacScope)
    const holdsProtectedRole = targetUserRoles.some((link) => {
      const role = link.role as InstanceType<typeof CustomerRole> | null | undefined
      return Boolean(role && (role.slug === 'portal_admin' || !role.customerAssignable))
    })
    if (holdsProtectedRole) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_delete_protected_user', translate) },
        { status: 403 },
      )
    }
    const targetAcl = await customerRbacService.loadAcl(targetUser.id, rbacScope)
    if (targetAcl.isPortalAdmin) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_delete_portal_admin', translate) },
        { status: 403 },
      )
    }
  }

  await customerUserService.softDelete(targetUser.id)
  await customerSessionService.revokeAllUserSessions(targetUser.id)

  void emitCustomerAccountsEvent('customer_accounts.user.deleted', {
    id: targetUser.id,
    email: targetUser.email,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  }).catch(() => undefined)
=======
    ...(auth.orgId ? { organizationId: auth.orgId } : {}),
  }
  const decryptionScope = {
    tenantId: auth.tenantId,
    organizationId: auth.orgId ?? null,
  }
  const rbacScope = { tenantId: auth.tenantId, organizationId: auth.orgId }
  const deleteOutcome = await em.transactional(async (tx) => {
    const targetUser = await findOneWithDecryption(
      tx,
      CustomerUser,
      {
        ...baseWhere,
        deletedAt: null,
      },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      decryptionScope,
    )
    if (!targetUser) {
      return { kind: 'not_active' as const }
    }

    const callerAcl = await customerRbacService.loadAcl(auth.sub, rbacScope, { bypassCache: true, em: tx })
    if (!callerAcl.isPortalAdmin) {
      const targetUserRoles = await findActiveTargetUserRoles(tx, targetUser.id, rbacScope)
      const activeRoles: Array<InstanceType<typeof CustomerRole>> = []
      let holdsProtectedRole = false
      for (const link of targetUserRoles) {
        const role = link.role as InstanceType<typeof CustomerRole> | null | undefined
        if (!role) continue
        activeRoles.push(role)
        if (
          isPortalAdminRoleSlug(role)
          || !role.customerAssignable
          || (role.organizationId && auth.orgId && role.organizationId !== auth.orgId)
        ) {
          holdsProtectedRole = true
        }
      }
      if (holdsProtectedRole) {
        const { translate } = await resolveTranslations()
        return {
          kind: 'denied' as const,
          response: NextResponse.json(
            { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_delete_protected_user', translate) },
            { status: 403 },
          ),
        }
      }
      const loadedTargetAcl = await customerRbacService.loadAcl(targetUser.id, rbacScope, { bypassCache: true, em: tx })
      const targetRolesAcl = await loadPortalRolesEffectiveAcl(tx, activeRoles, rbacScope)
      const targetAcl = mergePortalAcls(loadedTargetAcl, targetRolesAcl)
      if (targetAcl.isPortalAdmin) {
        const { translate } = await resolveTranslations()
        return {
          kind: 'denied' as const,
          response: NextResponse.json(
            { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_delete_portal_admin', translate) },
            { status: 403 },
          ),
        }
      }
      if (!hasPortalCallerPrivilegeCeilingOverTarget(callerAcl, targetAcl)) {
        const { translate } = await resolveTranslations()
        return {
          kind: 'denied' as const,
          response: NextResponse.json(
            { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_delete_higher_privileged_user', translate) },
            { status: 403 },
          ),
        }
      }
    }

    const deletedSnapshot = {
      id: targetUser.id,
      email: targetUser.email,
      tenantId: targetUser.tenantId,
      organizationId: targetUser.organizationId,
    }
    await customerUserService.softDelete(
      deletedSnapshot.id,
      {
        tenantId: deletedSnapshot.tenantId,
        organizationId: deletedSnapshot.organizationId,
      },
      { ownerTx: tx },
    )
    return { kind: 'deleted' as const, targetUser: deletedSnapshot }
  })

  if (deleteOutcome.kind === 'denied') {
    return deleteOutcome.response
  }

  if (deleteOutcome.kind === 'deleted') {
    const { targetUser } = deleteOutcome
    await customerSessionService.revokeAllUserSessions(targetUser.id)
    await customerRbacService.invalidateUserCache(targetUser.id, auth.tenantId)

    await dispatchUserDeletionCleanup(
      em,
      {
        id: targetUser.id,
        email: targetUser.email,
        tenantId: targetUser.tenantId,
        organizationId: targetUser.organizationId,
        payloadTenantId: auth.tenantId,
        payloadOrganizationId: auth.orgId,
      },
      { rethrowOnError: true },
    )

    return NextResponse.json({ ok: true })
  }

  const pendingCleanupUser = await findOneWithDecryption(
    em,
    CustomerUser,
    {
      ...baseWhere,
      deletedAt: { $ne: null },
      deletionCleanupPendingAt: { $ne: null },
    },
    undefined,
    decryptionScope,
  )

  if (!pendingCleanupUser) {
    return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
  }

  await customerSessionService.revokeAllUserSessions(pendingCleanupUser.id)
  await customerRbacService.invalidateUserCache(pendingCleanupUser.id, auth.tenantId)

  await dispatchUserDeletionCleanup(
    em,
    {
      id: pendingCleanupUser.id,
      email: erasedEmailForCustomerUser(pendingCleanupUser.id),
      tenantId: pendingCleanupUser.tenantId,
      organizationId: pendingCleanupUser.organizationId,
      payloadTenantId: auth.tenantId,
      payloadOrganizationId: auth.orgId,
      deletedBy: pendingCleanupUser.deletionCleanupDeletedBy,
      attempts: pendingCleanupUser.deletionCleanupAttempts,
    },
    { rethrowOnError: true },
  )
>>>>>>> b2d26e2d56 (fix(customer_accounts): enforce caller privilege ceiling on portal user delete and role updates (#13952) (#14419))

  return NextResponse.json({ ok: true })
}

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Delete a company portal user',
  description: 'Soft deletes a portal user and revokes all their sessions.',
  tags: ['Customer Portal'],
  responses: [{ status: 200, description: 'User deleted', schema: successSchema }],
  errors: [
    { status: 400, description: 'Cannot delete self', schema: errorSchema },
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'User not found', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Delete portal user',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: { DELETE: methodDoc },
}
