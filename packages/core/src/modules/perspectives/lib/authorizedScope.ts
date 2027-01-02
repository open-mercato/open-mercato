import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'

export type PerspectivesAuthorizedOrganizationResolution =
  | {
      ok: true
      organizationId: string | null
    }
  | {
      ok: false
      response: Response
    }

export type PerspectivesRbacService = {
  userHasAllFeatures?: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
  resolveFeatureOrganizationAccess?: (
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ unrestricted: boolean }>
}

export async function resolveAuthorizedPerspectiveOrganizationId(input: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
}): Promise<PerspectivesAuthorizedOrganizationResolution> {
  try {
    const organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container: input.container,
      auth: input.auth,
      request: input.request,
      allowAllOrganizations: true,
    })
    return { ok: true, organizationId }
  } catch (error) {
    if (isCrudHttpError(error)) {
      return {
        ok: false,
        response: NextResponse.json(
          error.body,
          { status: error.status, ...(error.headers ? { headers: error.headers } : {}) },
        ),
      }
    }
    throw error
  }
}

export async function canManageRolePerspectivesInScope(input: {
  rbac: PerspectivesRbacService | null | undefined
  auth: NonNullable<AuthContext>
  organizationId: string | null
}): Promise<boolean> {
  const { rbac, auth, organizationId } = input
  if (!rbac) return false
  const tenantId = auth.tenantId ?? null
  if (organizationId !== null) {
    return (await rbac.userHasAllFeatures?.(
      auth.sub,
      ['perspectives.role_defaults'],
      { tenantId, organizationId },
    )) ?? false
  }
  if (isSuperAdminAuth(auth)) {
    return (await rbac.userHasAllFeatures?.(
      auth.sub,
      ['perspectives.role_defaults'],
      { tenantId, organizationId: null },
    )) ?? false
  }
  if (typeof rbac.resolveFeatureOrganizationAccess === 'function') {
    const access = await rbac.resolveFeatureOrganizationAccess(
      auth.sub,
      ['perspectives.role_defaults'],
      { tenantId },
    )
    return access.unrestricted === true
  }
  return false
}
