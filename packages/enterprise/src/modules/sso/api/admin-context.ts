import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { SsoAdminScope } from '../services/ssoConfigService'
import { isBrandedSsoHttpError, type SsoErrorTranslation, type SsoErrorTranslationParams } from '../lib/errors'

export async function resolveSsoAdminContext(
  req: Request,
  existingContainer?: AwilixContainer,
  existingAuth?: NonNullable<AuthContext>,
): Promise<{
  auth: NonNullable<AuthContext>
  scope: SsoAdminScope
  container: AwilixContainer
}> {
  const auth = existingAuth ?? await getAuthFromRequest(req)
  if (!auth?.sub) throw new SsoAdminAuthError('Unauthorized', 401, { key: 'sso.errors.unauthorized' })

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
      actorUserId: auth.sub,
      isSuperAdmin,
      organizationId,
      tenantId: isSuperAdmin
        ? url.searchParams.get('tenantId') ?? null
        : auth.tenantId ?? null,
    },
  }
}

const SSO_ADMIN_AUTH_ERROR_MARKER = Symbol.for('@open-mercato/sso/SsoAdminAuthError')

export class SsoAdminAuthError extends Error {
  readonly [SSO_ADMIN_AUTH_ERROR_MARKER] = true

  readonly translationKey?: string
  readonly translationParams?: SsoErrorTranslationParams

  constructor(
    message: string,
    public readonly statusCode: number,
    translation?: SsoErrorTranslation,
  ) {
    super(message)
    this.name = 'SsoAdminAuthError'
    this.translationKey = translation?.key
    this.translationParams = translation?.params
  }
}

export function isSsoAdminAuthError(error: unknown): error is SsoAdminAuthError {
  return error instanceof SsoAdminAuthError || isBrandedSsoHttpError(error, SSO_ADMIN_AUTH_ERROR_MARKER, 'SsoAdminAuthError')
}
