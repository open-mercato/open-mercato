import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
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
