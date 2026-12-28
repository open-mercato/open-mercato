import type { EntityManager } from '@mikro-orm/postgresql'
import { readAuthUserDeletedPayload } from '@open-mercato/shared/lib/auth/userDeletedEvent'
import {
  ScimProvisioningLog,
  SsoIdentity,
  SsoRoleGrant,
  SsoUserDeactivation,
} from '../data/entities'
import { deleteSsoDataForUser } from '../lib/privacy'

export const metadata = {
  event: 'auth.user.deleted',
  persistent: true,
  id: 'sso:user-deleted-cleanup',
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(payload: unknown, ctx: ResolverContext): Promise<void> {
  const parsed = readAuthUserDeletedPayload(payload)
  if (!parsed) return
  const em = ctx.resolve<EntityManager>('em').fork()
  const scope = {
    tenantId: parsed.tenantId,
    ...(parsed.organizationId ? { organizationId: parsed.organizationId } : {}),
  }

  await em.transactional(async (txEm) => {
    const data = await deleteSsoDataForUser(txEm, scope, parsed.id)
    if (data.scimLogs.length > 0) {
      await txEm.nativeDelete(ScimProvisioningLog, { id: { $in: data.scimLogs.map((r) => r.id) } })
    }
    if (data.roleGrants.length > 0) {
      await txEm.nativeDelete(SsoRoleGrant, { id: { $in: data.roleGrants.map((r) => r.id) } })
    }
    if (data.deactivations.length > 0) {
      await txEm.nativeDelete(SsoUserDeactivation, { id: { $in: data.deactivations.map((r) => r.id) } })
    }
    if (data.identities.length > 0) {
      await txEm.nativeDelete(SsoIdentity, { id: { $in: data.identities.map((r) => r.id) } })
    }
  })
}
