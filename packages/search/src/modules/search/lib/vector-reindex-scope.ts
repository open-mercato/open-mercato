import { NextResponse } from 'next/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import type { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveReindexOrganizationScope } from './reindex-scope'

export async function resolveVectorReindexScope(
  [container, em, request, auth, tenantId, features]: Parameters<typeof resolveReindexOrganizationScope>,
  t: Awaited<ReturnType<typeof resolveTranslations>>['t'],
) {
  const scope = await resolveReindexOrganizationScope(container, em, request, auth, tenantId, features)
  if (!scope.ok && 'selectionRejected' in scope && scope.selectionRejected) {
    return NextResponse.json({
      error: t('directory.errors.organizationSelectionInvalid', 'Your selected organization is no longer available. Please re-select an organization and try again.'),
      code: 'organization_selection_invalid',
    }, { status: 422 })
  }
  if (!scope.ok && scope.status === 503) {
    return NextResponse.json({ error: t('search.api.errors.serviceUnavailable', 'Search service unavailable') }, { status: 503 })
  }
  if (!scope.ok || (scope.organizationId === null && scope.organizationIds !== null)) {
    return NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  if (!scope.organizationId && !isSuperAdminAuth(auth)) return organizationScopeRequiredResponse()
  return scope
}
