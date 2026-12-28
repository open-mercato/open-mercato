import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { SsoAdminScope } from '../services/ssoConfigService'

export async function resolveSsoAdminContext(
  req: Request,
  existingContainer?: AwilixContainer,
  existingAuth?: NonNullable<AuthContext>,
): Promise<{
  auth: NonNullable<AuthContext>
  scope: SsoAdminScope
  container: AwilixContainer
}> {
<<<<<<< HEAD
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) throw new SsoAdminAuthError('Unauthorized', 401)
=======
  const auth = existingAuth ?? await getAuthFromRequest(req)
  if (!auth?.sub) throw new SsoAdminAuthError('Unauthorized', 401, { key: 'sso.errors.unauthorized' })
>>>>>>> dc96b8ff31 (fix(security): scope custom API routes and SSO admin context to authorized organization (#13899) (#14600))

  const container = existingContainer ?? await createRequestContainer()
  const isSuperAdmin = isSuperAdminAuth(auth)
  const url = new URL(req.url)
  const organizationId = isSuperAdmin
    ? url.searchParams.get('organizationId') ?? null
    : await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })

  return {
    auth,
    container,
    scope: {
      isSuperAdmin,
      organizationId,
      tenantId: isSuperAdmin
        ? url.searchParams.get('tenantId') ?? null
        : auth.tenantId ?? null,
    },
  }
}

export class SsoAdminAuthError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message)
    this.name = 'SsoAdminAuthError'
  }
}
