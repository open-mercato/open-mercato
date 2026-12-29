import type { EntityManager } from '@mikro-orm/postgresql'
import { isOrganizationAccessAllowed } from '@open-mercato/shared/lib/auth/organizationAccess'
import type { CommandLogBuilderArgs, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

export type AdminScope = { tenantId: string; organizationId: string }
export type AdminMutationResult = { id: string; response?: Record<string, unknown> }

export async function requireAdminScope(
  ctx: CommandRuntimeContext,
  feature: 'customer_accounts.manage' | 'customer_accounts.roles.manage',
  id?: string,
) {
  const { auth, container, organizationScope } = ctx
  const { translate } = await resolveTranslations()
  const organizationId = ctx.selectedOrganizationId ?? auth?.orgId
  const denied = () => forbidden(translate('customer_accounts.admin.errors.insufficientPermissions', 'Insufficient permissions'))
  if (!auth?.sub || !auth.tenantId || !organizationId || organizationScope?.selectionRejected) throw denied()
  if (organizationScope && organizationScope.tenantId !== auth.tenantId) throw denied()
  if (organizationScope?.selectedId && organizationScope.selectedId !== organizationId) throw denied()
  if (!organizationScope && organizationId !== auth.orgId) throw denied()
  for (const allowedOrganizationIds of [organizationScope?.allowedIds, organizationScope?.filterIds, ctx.organizationIds]) {
    if (allowedOrganizationIds && !isOrganizationAccessAllowed({ isSuperAdmin: false, allowedOrganizationIds, targetOrganizationId: organizationId })) throw denied()
  }
  if ('adminResourceId' in ctx && ctx.adminResourceId !== id) throw denied()
  const scope = { tenantId: auth.tenantId, organizationId }
  const rbac = container.resolve<RbacService>('rbacService')
  if (!await rbac.userHasAllFeatures(auth.sub, [feature], scope)) throw denied()
  return { scope, actorId: auth.sub, em: container.resolve<EntityManager>('em'), translate }
}

export function adminLog(resourceKind: 'customer_accounts.user' | 'customer_accounts.role', actionKey: string) {
  return async ({ ctx, result }: CommandLogBuilderArgs<unknown, AdminMutationResult>) => {
    const { translate } = await resolveTranslations()
    return {
      replayable: false,
      resourceKind,
      resourceId: result.id,
      tenantId: ctx.auth?.tenantId,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId,
      actionLabel: translate(actionKey),
    }
  }
}
