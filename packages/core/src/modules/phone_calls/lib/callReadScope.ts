import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { PhoneCall } from '../data/entities'

export type PhoneCallReadScope = {
  container: AwilixContainer
  em: EntityManager
  auth: NonNullable<AuthContext>
  tenantId: string
  organizationIds: string[] | null
  selectedOrganizationId: string | null
  organizationScope: OrganizationScope | null
}

export function resolveReadableOrganizationIds(
  scope: OrganizationScope | null,
  auth: NonNullable<AuthContext>,
): string[] | null {
  const fallbackOrgId = scope ? scope.selectedId ?? null : auth.orgId ?? null
  if (!scope) return fallbackOrgId ? [fallbackOrgId] : []
  const explicitlyEmpty =
    (Array.isArray(scope.filterIds) && scope.filterIds.length === 0) ||
    (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
  if (explicitlyEmpty) return []
  if (Array.isArray(scope.filterIds)) {
    return Array.from(new Set(scope.filterIds.filter((id) => typeof id === 'string' && id.length > 0)))
  }
  if (scope.allowedIds === null) return null
  return fallbackOrgId ? [fallbackOrgId] : []
}

export async function callNotFoundResponse(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    { error: translate('phone_calls.errors.callNotFound', 'Phone call not found') },
    { status: 404 },
  )
}

export async function resolvePhoneCallReadScope(request: Request): Promise<PhoneCallReadScope | NextResponse> {
  const auth = await getAuthFromRequest(request)
  if (!auth || (!auth.sub && !auth.isApiKey)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('phone_calls.errors.unauthorized', 'Authentication required') },
      { status: 401 },
    )
  }
  const container = await createRequestContainer()
  let scope: OrganizationScope | null = null
  try {
    scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  } catch {
    scope = null
  }
  const tenantId = scope?.tenantId ?? auth.tenantId ?? null
  if (!tenantId) return callNotFoundResponse()
  const em = (container.resolve('em') as EntityManager).fork()
  return {
    container,
    em,
    auth,
    tenantId,
    organizationIds: resolveReadableOrganizationIds(scope, auth),
    selectedOrganizationId: scope ? scope.selectedId ?? null : auth.orgId ?? null,
    organizationScope: scope,
  }
}

export async function findReadablePhoneCall(
  readScope: PhoneCallReadScope,
  phoneCallId: string,
): Promise<PhoneCall | null> {
  const { em, tenantId, organizationIds, selectedOrganizationId } = readScope
  if (Array.isArray(organizationIds) && organizationIds.length === 0) return null
  return findOneWithDecryption(
    em,
    PhoneCall,
    {
      id: phoneCallId,
      tenantId,
      deletedAt: null,
      ...(organizationIds ? { organizationId: { $in: organizationIds } } : {}),
    },
    undefined,
    { tenantId, organizationId: selectedOrganizationId },
  )
}
