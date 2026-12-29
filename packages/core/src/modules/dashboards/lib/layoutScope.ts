import type { AwilixContainer } from 'awilix'
import { NextResponse } from 'next/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'

export async function resolveDashboardOrganization(
  request: Request,
  container: AwilixContainer,
  auth: AuthContext,
): Promise<string | null | Response> {
  try {
    return await resolveAuthorizedOrganizationIdForRequest({ container, auth, request, allowAllOrganizations: true })
  } catch (error) {
    if (!isCrudHttpError(error)) throw error
    return NextResponse.json(error.body, { status: error.status, headers: error.headers })
  }
}
