import type { EntityManager } from '@mikro-orm/postgresql'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { User } from '@open-mercato/core/modules/auth/data/entities'
import { resolveActiveStaffActorId } from '@open-mercato/core/modules/auth/lib/activeStaffUser'
import { assertActorCanManageUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

const logger = createLogger('auth').child({ component: 'login-tokens' })

const LOGIN_TOKEN_ISSUE_FEATURE = 'auth.login_tokens.issue'
const API_KEY_ISSUER_PREFIX = 'api_key:'
const USER_ISSUER_PREFIX = 'user:'

type LoginTokenTarget = Pick<User, 'id' | 'tenantId' | 'organizationId'>
type LoginTokenAuthorityInput = {
  em: EntityManager
  rbacService: RbacService
  targetUser: LoginTokenTarget
}

/** Whether the key holds the issue feature by name in this scope. Wildcards such as `auth.*` do not count. */
export async function apiKeyHasExplicitIssueGrant(
  rbacService: RbacService,
  apiKeySubject: string | null | undefined,
  scope: { tenantId: string | null; organizationId: string | null; tenantWide?: boolean },
): Promise<boolean> {
  if (!apiKeySubject) return false
  const acl = await rbacService.loadAcl(apiKeySubject, scope)
  const explicitGrants = (acl?.features ?? []).filter((grant) => grant !== '*' && !grant.endsWith('.*'))
  return authorizeFeatures([LOGIN_TOKEN_ISSUE_FEATURE], { grantedFeatures: explicitGrants })
}

/** The scope a key must hold the issue feature in to sign in this user. */
export function loginTokenTargetScope(
  targetUser: LoginTokenTarget,
): { tenantId: string | null; organizationId: string | null; tenantWide?: boolean } {
  const tenantId = targetUser.tenantId ? String(targetUser.tenantId) : null
  return targetUser.organizationId
    ? { tenantId, organizationId: String(targetUser.organizationId) }
    : { tenantId, organizationId: null, tenantWide: true }
}

/** A sign-in link hands over the rights of its user, so it follows the same rule as editing that user. */
export async function canIssueLoginTokenForUser(
  input: LoginTokenAuthorityInput & { actorUserId: string | null | undefined },
): Promise<boolean> {
  try {
    await assertActorCanManageUserTarget(input)
    return true
  } catch (error) {
    if (!isCrudHttpError(error)) throw error
    logger.info('Login token refused: the issuer may not manage the user', {
      issuer: input.actorUserId,
      userId: String(input.targetUser.id),
      reason: error.body.error,
    })
    return false
  }
}

/** Repeats the issue-time rules with the current state, because either side may have changed since. */
export async function isLoginTokenIssuerStillAllowed(
  input: LoginTokenAuthorityInput & { issuedBy: string | null | undefined },
): Promise<boolean> {
  const { em, rbacService, targetUser, issuedBy } = input
  const isApiKey = issuedBy?.startsWith(API_KEY_ISSUER_PREFIX) === true
  if (!issuedBy || !targetUser.tenantId || !(isApiKey || issuedBy.startsWith(USER_ISSUER_PREFIX))) return false

  const actorUserId = isApiKey ? issuedBy : issuedBy.slice(USER_ISSUER_PREFIX.length)
  // A super-admin API key is recognised only in its own tenant, not in the tenant of the target.
  const { isSuperAdmin } = await rbacService.loadAcl(actorUserId, { tenantId: null, organizationId: null })
  if (!isApiKey) {
    return isSuperAdmin && await resolveActiveStaffActorId(em, actorUserId, String(targetUser.tenantId)) !== null
  }
  return isSuperAdmin
    || (await apiKeyHasExplicitIssueGrant(rbacService, actorUserId, loginTokenTargetScope(targetUser))
      && await canIssueLoginTokenForUser({ em, rbacService, targetUser, actorUserId }))
}
