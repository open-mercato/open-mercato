import { NextResponse } from 'next/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveReindexOrganizationScope } from './reindex-scope'

export async function resolveVectorReindexScope(
  [container, em, request, auth, tenantId, features]: Parameters<typeof resolveReindexOrganizationScope>,
  t: Awaited<ReturnType<typeof resolveTranslations>>['t'],
) {
  let organizationId: string | null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container, auth, request, allowAllOrganizations: true,
    })
  } catch (error) {
    if (!isCrudHttpError(error)) throw error
    return NextResponse.json(error.body, { status: error.status, headers: error.headers })
  }

  // An authorized selection must also be allowed to manage embeddings in that organization.
  const scope = await resolveReindexOrganizationScope(container, em, request, auth, tenantId, features)
  if (!scope.ok && scope.status === 503) {
    return NextResponse.json({ error: t('search.api.errors.serviceUnavailable', 'Search service unavailable') }, { status: 503 })
  }
  if (!scope.ok || scope.organizationId !== organizationId || (organizationId === null && scope.organizationIds !== null)) {
    return NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  if (!organizationId && !isSuperAdminAuth(auth)) return organizationScopeRequiredResponse()
  return scope
}
