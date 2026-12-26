import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getCustomerAuthFromRequest, requireCustomerFeature } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerRole, CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import {
  findActiveTargetUserRoles,
  hasPortalCallerPrivilegeCeilingOverTarget,
  resolvePortalUserMutationDenialMessage,
} from '@open-mercato/core/modules/customer_accounts/lib/portalRoleGuard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import {
  dispatchUserDeletionCleanup,
  erasedEmailForCustomerUser,
} from '@open-mercato/core/modules/customer_accounts/lib/deletionCleanup'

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

  const baseWhere = {
    id: params.id,
    customerEntityId: auth.customerEntityId,
    tenantId: auth.tenantId,
    ...(auth.orgId ? { organizationId: auth.orgId } : {}),
  }
  const decryptionScope = {
    tenantId: auth.tenantId,
    organizationId: auth.orgId ?? null,
  }
  const targetUser = await findOneWithDecryption(
    em,
    CustomerUser,
    {
      ...baseWhere,
      deletedAt: null,
    },
    undefined,
    decryptionScope,
  )
  const pendingCleanupUser = targetUser
    ? null
    : await findOneWithDecryption(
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

  if (!targetUser && !pendingCleanupUser) {
    return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
  }

  if (targetUser) {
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
      if (!hasPortalCallerPrivilegeCeilingOverTarget(callerAcl, targetAcl)) {
        const { translate } = await resolveTranslations()
        return NextResponse.json(
          { ok: false, error: resolvePortalUserMutationDenialMessage('cannot_delete_higher_privileged_user', translate) },
          { status: 403 },
        )
      }
    }

    await customerUserService.softDelete(targetUser.id, {
      tenantId: targetUser.tenantId,
      organizationId: targetUser.organizationId,
    })
    await customerSessionService.revokeAllUserSessions(targetUser.id)
    await customerRbacService.invalidateUserCache(targetUser.id)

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

  await customerSessionService.revokeAllUserSessions(pendingCleanupUser!.id)
  await customerRbacService.invalidateUserCache(pendingCleanupUser!.id)

  await dispatchUserDeletionCleanup(
    em,
    {
      id: pendingCleanupUser!.id,
      email: erasedEmailForCustomerUser(pendingCleanupUser!.id),
      tenantId: pendingCleanupUser!.tenantId,
      organizationId: pendingCleanupUser!.organizationId,
      payloadTenantId: auth.tenantId,
      payloadOrganizationId: auth.orgId,
      deletedBy: pendingCleanupUser!.deletionCleanupDeletedBy,
      attempts: pendingCleanupUser!.deletionCleanupAttempts,
    },
    { rethrowOnError: true },
  )

  return NextResponse.json({ ok: true })
}

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Delete a company portal user',
  description: 'Anonymizes and soft deletes a portal user and revokes all their sessions.',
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
