import type { EntityManager } from '@mikro-orm/postgresql'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { User } from '@open-mercato/core/modules/auth/data/entities'
import { assertActorCanManageUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

const API_KEY_ISSUER_PREFIX = 'api_key:'
const USER_ISSUER_PREFIX = 'user:'

type LoginTokenAuthorityInput = {
  em: EntityManager
  rbacService: RbacService
  targetUser: Pick<User, 'id' | 'tenantId' | 'organizationId'>
}

/** A sign-in link hands over the rights of its user, so it follows the same rule as editing that user. */
export async function canIssueLoginTokenForUser(
  input: LoginTokenAuthorityInput & { actorUserId: string | null | undefined },
): Promise<boolean> {
  try {
    await assertActorCanManageUserTarget(input)
    return true
  } catch (error) {
    if (isCrudHttpError(error) && error.status === 403) return false
    throw error
  }
}

function resolveIssuerSubject(issuedBy: string | null | undefined): string | null {
  if (issuedBy?.startsWith(API_KEY_ISSUER_PREFIX)) return issuedBy
  if (issuedBy?.startsWith(USER_ISSUER_PREFIX)) return issuedBy.slice(USER_ISSUER_PREFIX.length)
  return null
}

/** Repeats the issue-time rule with current grants, because either side may have changed since. */
export async function isLoginTokenIssuerStillAllowed(
  input: LoginTokenAuthorityInput & { issuedBy: string | null | undefined },
): Promise<boolean> {
  const actorUserId = resolveIssuerSubject(input.issuedBy)
  if (!actorUserId) return true
  // A super-admin API key is recognised only in its own tenant, not in the tenant of the target.
  const issuerAcl = await input.rbacService.loadAcl(actorUserId, { tenantId: null, organizationId: null })
  if (issuerAcl.isSuperAdmin) return true
  return canIssueLoginTokenForUser({ ...input, actorUserId })
}
