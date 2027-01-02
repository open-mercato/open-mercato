import { NextResponse } from 'next/server'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { readScopeToMikroFilter } from '@open-mercato/shared/lib/auth/readScope'
import {
  CrudHttpError,
  forbidden,
  isCrudHttpError,
  translateCrudErrorBody,
} from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { PhoneCall } from '../data/entities'

export const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

const SELECTION_INVALID_KEY = 'directory.errors.organizationSelectionInvalid'
const DEFAULT_SELECTION_INVALID_MESSAGE =
  'Your selected organization is no longer available. Please re-select an organization and try again.'
const ORGANIZATION_REQUIRED_KEY = 'api.errors.organizationRequired'
const DEFAULT_ORGANIZATION_REQUIRED_MESSAGE = 'Organization context is required'
const FORBIDDEN_KEY = 'api.errors.forbidden'
const DEFAULT_FORBIDDEN_MESSAGE = 'Forbidden'

export type ScopeTranslateFn = (key: string, fallback?: string) => string

export type AuthorizedPhoneCallScope = {
  tenantId: string
  organizationIds: string[] | null
  selectedOrganizationId: string | null
  scopedAuth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
}

export type PhoneCallReadScope = {
  container: AwilixContainer
  em: EntityManager
  auth: NonNullable<AuthContext>
  tenantId: string
  organizationIds: string[] | null
  selectedOrganizationId: string | null
  organizationScope: OrganizationScope | null
}

export type NarrowedPhoneCallMutationScope = {
  scopedAuth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
  organizationIds: string[]
  selectedOrganizationId: string
}

export function normalizeScopeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeScopeIds(values: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(values)) return null
  return Array.from(
    new Set(
      values
        .map((value) => normalizeScopeId(value))
        .filter((value): value is string => value !== null),
    ),
  )
}

function intersectOrganizationIds(
  primary: readonly string[] | null,
  secondary: readonly string[] | null,
): string[] | null {
  if (primary === null) return secondary ? [...secondary] : null
  if (secondary === null) return [...primary]
  const allowed = new Set(secondary)
  return primary.filter((id) => allowed.has(id))
}

export function isUnresolvedScopeSentinel(scope: OrganizationScope | null | undefined): boolean {
  if (!scope) return true
  if (scope.tenantId === null || scope.tenantId === undefined) return true
  return typeof scope.tenantId !== 'string' || scope.tenantId.trim().length === 0
}

export function isOrganizationAllowedByScope(
  scope: OrganizationScope | null | undefined,
  organizationId: string | null | undefined,
): boolean {
  if (!scope || isUnresolvedScopeSentinel(scope)) return false
  const normalizedOrgId = normalizeScopeId(organizationId)
  if (!normalizedOrgId) return false
  const allowedIds = normalizeScopeIds(scope.allowedIds)
  if (allowedIds !== null && !allowedIds.includes(normalizedOrgId)) {
    return false
  }
  const filterIds = normalizeScopeIds(scope.filterIds)
  if (filterIds !== null && !filterIds.includes(normalizedOrgId)) {
    return false
  }
  return true
}

export function isUnrestrictedAllOrganizationsScope(
  scope: OrganizationScope | null | undefined,
): boolean {
  if (!scope) return false
  return scope.selectedId === null
    && scope.filterIds === null
    && scope.allowedIds === null
    && scope.selectionRejected !== true
    && normalizeScopeId(scope.tenantId) !== null
}

function isFeatureRejectedSelection(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
}

function forbiddenError(translate?: ScopeTranslateFn): CrudHttpError {
  return forbidden(translate ? translate(FORBIDDEN_KEY, DEFAULT_FORBIDDEN_MESSAGE) : DEFAULT_FORBIDDEN_MESSAGE)
}

export function organizationScopeRequiredError(translate?: ScopeTranslateFn): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate
      ? translate(ORGANIZATION_REQUIRED_KEY, DEFAULT_ORGANIZATION_REQUIRED_MESSAGE)
      : DEFAULT_ORGANIZATION_REQUIRED_MESSAGE,
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

export function throwIfSelectionRejected(
  scope: OrganizationScope | null | undefined,
  request?: Request,
  translate?: ScopeTranslateFn,
): void {
  if (scope?.selectionRejected !== true) return
  if (isFeatureRejectedSelection(scope)) {
    throw forbiddenError(translate)
  }
  const headers = request?.method?.toUpperCase() === 'GET'
    ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
    : undefined
  throw new CrudHttpError(
    422,
    {
      error: translate
        ? translate(SELECTION_INVALID_KEY, DEFAULT_SELECTION_INVALID_MESSAGE)
        : DEFAULT_SELECTION_INVALID_MESSAGE,
      code: 'organization_selection_invalid',
    },
    headers ? { headers } : undefined,
  )
}

export function assertAuthorizedTenantId(
  scope: OrganizationScope | null | undefined,
  auth: AuthContext | null | undefined,
  translate?: ScopeTranslateFn,
): string {
  const authTenantId = normalizeScopeId(auth?.tenantId)
  const scopeTenantId = normalizeScopeId(scope?.tenantId)
  const superAdmin = isSuperAdminAuth(auth)
  if (auth && !superAdmin) {
    if (!authTenantId) {
      if (scopeTenantId) {
        throw forbiddenError(translate)
      }
      throw organizationScopeRequiredError(translate)
    }
    if (scopeTenantId && scopeTenantId !== authTenantId) {
      throw forbiddenError(translate)
    }
    return authTenantId
  }
  const tenantId = scopeTenantId ?? authTenantId
  if (!tenantId) {
    throw organizationScopeRequiredError(translate)
  }
  return tenantId
}

export function resolveAuthorizedPhoneCallScope(input: {
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  translate: ScopeTranslateFn
}): AuthorizedPhoneCallScope {
  const { scope, auth, request, translate } = input
  if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
    throw new CrudHttpError(401, {
      error: translate('phone_calls.errors.unauthorized', 'Authentication required'),
    })
  }
  if (isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate)
  }
  const activeScope = scope as OrganizationScope
  const tenantId = assertAuthorizedTenantId(activeScope, auth, translate)
  throwIfSelectionRejected(activeScope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(activeScope)) {
    throw forbiddenError(translate)
  }

  const selectedId = normalizeScopeId(activeScope.selectedId)
  const filterIds = normalizeScopeIds(activeScope.filterIds)
  const allowedIds = normalizeScopeIds(activeScope.allowedIds)

  if (selectedId) {
    if (!isOrganizationAllowedByScope(activeScope, selectedId)) {
      throw forbiddenError(translate)
    }
    const effectiveIds = filterIds !== null
      ? (intersectOrganizationIds(filterIds, allowedIds) ?? [])
      : [selectedId]
    if (effectiveIds.length === 0 || !effectiveIds.includes(selectedId)) {
      throw forbiddenError(translate)
    }
    return {
      tenantId,
      selectedOrganizationId: selectedId,
      organizationIds: effectiveIds,
      scopedAuth: { ...auth, tenantId, orgId: selectedId },
      organizationScope: activeScope,
    }
  }

  if (isUnrestrictedAllOrganizationsScope(activeScope)) {
    return {
      tenantId,
      selectedOrganizationId: null,
      organizationIds: null,
      scopedAuth: { ...auth, tenantId, orgId: null },
      organizationScope: activeScope,
    }
  }

  const effectiveIds = intersectOrganizationIds(filterIds, allowedIds)
  if (!effectiveIds || effectiveIds.length === 0) {
    throw forbiddenError(translate)
  }

  return {
    tenantId,
    selectedOrganizationId: null,
    organizationIds: effectiveIds,
    scopedAuth: { ...auth, tenantId, orgId: null },
    organizationScope: activeScope,
  }
}

export function resolveReadableOrganizationIds(
  scope: OrganizationScope | null | undefined,
  auth?: AuthContext | null,
): string[] | null {
  if (!scope || isUnresolvedScopeSentinel(scope) || scope.selectionRejected === true) {
    return []
  }
  if (auth && !isSuperAdminAuth(auth)) {
    const authTenantId = normalizeScopeId(auth.tenantId)
    const scopeTenantId = normalizeScopeId(scope.tenantId)
    if (!authTenantId || (scopeTenantId && scopeTenantId !== authTenantId)) {
      return []
    }
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return []
  }

  const selectedId = normalizeScopeId(scope.selectedId)
  const filterIds = normalizeScopeIds(scope.filterIds)
  const allowedIds = normalizeScopeIds(scope.allowedIds)

  if (selectedId) {
    if (!isOrganizationAllowedByScope(scope, selectedId)) {
      return []
    }
    const effectiveIds = filterIds !== null
      ? (intersectOrganizationIds(filterIds, allowedIds) ?? [])
      : [selectedId]
    if (effectiveIds.length === 0 || !effectiveIds.includes(selectedId)) {
      return []
    }
    return effectiveIds
  }

  if (isUnrestrictedAllOrganizationsScope(scope)) {
    return null
  }

  const effectiveIds = intersectOrganizationIds(filterIds, allowedIds)
  return effectiveIds && effectiveIds.length > 0 ? effectiveIds : []
}

export function buildCrudErrorResponse(
  err: CrudHttpError,
  translate?: ScopeTranslateFn,
): NextResponse {
  const headers = new Headers()
  if (err.headers) {
    new Headers(err.headers).forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') {
        headers.append(key, value)
      } else {
        headers.set(key, value)
      }
    })
  }
  const body = translate ? translateCrudErrorBody(err.body, translate) : err.body
  const hasHeaders = Array.from(headers.keys()).length > 0
  return NextResponse.json(body, {
    status: err.status,
    ...(hasHeaders ? { headers } : {}),
  })
}

export async function callNotFoundResponse(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    { error: translate('phone_calls.errors.callNotFound', 'Phone call not found') },
    { status: 404 },
  )
}

export async function resolvePhoneCallReadScope(request: Request): Promise<PhoneCallReadScope | NextResponse> {
  const { translate } = await resolveTranslations()
  const auth = await getAuthFromRequest(request)
  if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
    return NextResponse.json(
      { error: translate('phone_calls.errors.unauthorized', 'Authentication required') },
      { status: 401 },
    )
  }
  const container = await createRequestContainer()
  try {
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const resolved = resolveAuthorizedPhoneCallScope({ scope, auth, request, translate })
    const em = (container.resolve('em') as EntityManager).fork()
    return {
      container,
      em,
      auth: resolved.scopedAuth,
      tenantId: resolved.tenantId,
      organizationIds: resolved.organizationIds,
      selectedOrganizationId: resolved.selectedOrganizationId,
      organizationScope: resolved.organizationScope,
    }
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err, translate)
    }
    throw err
  }
}

export function buildNarrowedCallScope(
  readScope: Pick<PhoneCallReadScope, 'auth' | 'organizationScope'>,
  call: Pick<PhoneCall, 'tenantId' | 'organizationId'>,
): NarrowedPhoneCallMutationScope {
  const organizationId = call.organizationId
  const tenantId = call.tenantId
  return {
    scopedAuth: {
      ...readScope.auth,
      tenantId,
      orgId: organizationId,
    },
    organizationScope: {
      ...(readScope.organizationScope ?? {}),
      tenantId,
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
    },
    organizationIds: [organizationId],
    selectedOrganizationId: organizationId,
  }
}

export async function findReadablePhoneCall(
  readScope: PhoneCallReadScope,
  phoneCallId: string,
): Promise<PhoneCall | null> {
  const { em, tenantId, organizationIds, selectedOrganizationId } = readScope
  const normalizedTenantId = normalizeScopeId(tenantId)
  if (!normalizedTenantId) return null
  if (Array.isArray(organizationIds) && organizationIds.length === 0) return null

  const scopeFilter = organizationIds === null
    ? readScopeToMikroFilter(
      { kind: 'tenant', tenantId: normalizedTenantId, organizations: { kind: 'all' } },
      { tenantField: 'tenantId', organizationField: 'organizationId' },
    )
    : readScopeToMikroFilter(
      {
        kind: 'tenant',
        tenantId: normalizedTenantId,
        organizations: { kind: 'some', ids: organizationIds as [string, ...string[]] },
      },
      { tenantField: 'tenantId', organizationField: 'organizationId' },
    )

  const where = {
    id: phoneCallId,
    deletedAt: null,
    ...scopeFilter,
  } as FilterQuery<PhoneCall>

  const decryptOrganizationId = selectedOrganizationId
    ?? (organizationIds?.length === 1 ? organizationIds[0] : null)

  const call = await findOneWithDecryption(
    em,
    PhoneCall,
    where,
    undefined,
    { tenantId: normalizedTenantId, organizationId: decryptOrganizationId },
  )
  if (!call) return null
  if (normalizeScopeId(call.tenantId) !== normalizedTenantId) return null
  const recordOrgId = normalizeScopeId(call.organizationId)
  if (!recordOrgId) return null
  if (organizationIds !== null && !organizationIds.includes(recordOrgId)) return null
  return call
}
