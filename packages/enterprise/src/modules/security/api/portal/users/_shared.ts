import { resolveScopedPortalUser, type PortalUserTarget } from '../../../lib/portal-user-scope'
import type { SecurityUsersRequestContext } from '../../users/_shared'

export async function resolvePortalUserTarget(
  ctx: SecurityUsersRequestContext,
  customerUserId: string,
): Promise<PortalUserTarget> {
  return resolveScopedPortalUser(ctx.container, ctx.auth, customerUserId)
}
