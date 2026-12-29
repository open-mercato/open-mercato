import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

type ContainerLike = {
  resolve: (name: string) => unknown
}

type AuthLike = {
  sub?: string | null
  userId?: string | null
  keyId?: string | null
} | null | undefined

type FeatureScope = {
  tenantId: string | null
  organizationId: string | null
}

type RbacServiceLike = {
  userHasAllFeatures?: (
    userId: string,
    required: string[],
    scope: FeatureScope,
  ) => Promise<boolean>
}

export const CUSTOMERS_DEALS_VIEW_FEATURE = 'customers.deals.view'
export const CUSTOMERS_SETTINGS_MANAGE_FEATURE = 'customers.settings.manage'

export function resolveCustomersActorId(auth: AuthLike): string | null {
  if (typeof auth?.sub === 'string' && auth.sub.trim().length > 0) return auth.sub.trim()
  if (typeof auth?.userId === 'string' && auth.userId.trim().length > 0) return auth.userId.trim()
  if (typeof auth?.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId.trim()
  return null
}

export async function callerHasCustomersFeature(
  container: ContainerLike,
  auth: AuthLike,
  feature: string,
  scope: FeatureScope,
): Promise<boolean> {
  const actorId = resolveCustomersActorId(auth)
  if (!actorId) return false
  try {
    const rbac = container.resolve('rbacService') as RbacServiceLike | undefined
    if (!rbac || typeof rbac.userHasAllFeatures !== 'function') return false
    return await rbac.userHasAllFeatures(actorId, [feature], scope)
  } catch {
    return false
  }
}

export async function callerCanViewDealTitles(
  container: ContainerLike,
  auth: AuthLike,
  scope: FeatureScope,
): Promise<boolean> {
  return callerHasCustomersFeature(container, auth, CUSTOMERS_DEALS_VIEW_FEATURE, scope)
}

export async function callerCanManageCustomerSettings(
  ctx: Pick<CommandRuntimeContext, 'container' | 'auth' | 'systemActor'>,
  scope: FeatureScope,
): Promise<boolean> {
  if (!ctx.auth && ctx.systemActor === true) return true
  return callerHasCustomersFeature(ctx.container, ctx.auth, CUSTOMERS_SETTINGS_MANAGE_FEATURE, scope)
}
