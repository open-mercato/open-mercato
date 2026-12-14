import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'

/**
 * The organization a custom route scopes its data to: the one selected in the
 * organization switcher (validated against the caller's accessible orgs), else the
 * caller's home organization. Throws a 403 `CrudHttpError` when the caller's
 * organization scope is explicitly empty.
 */
export async function resolveRequestOrganizationId({
  req,
  auth,
  container,
}: {
  req: Request
  auth: AuthContext
  container: AwilixContainer
}): Promise<string | null> {
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  return resolveSingleOrganizationIdOrDeny(scope, auth) ?? null
}
