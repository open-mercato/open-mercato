import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'

export type TillioRouteOrganizationResolution =
  | { ok: true; organizationId: string }
  | { ok: false; response: Response }

export async function resolveTillioRouteOrganizationId(params: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
}): Promise<TillioRouteOrganizationResolution> {
  let organizationId: string | null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest(params)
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
  if (!organizationId) {
    return {
      ok: false,
      response: organizationScopeRequiredResponse(),
    }
  }
  return { ok: true, organizationId }
}
