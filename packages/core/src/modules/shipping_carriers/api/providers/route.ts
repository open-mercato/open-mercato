import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { isTransientDbError } from '@open-mercato/shared/lib/db/pg-errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { listShippingAdapters } from '../../lib/adapter-registry'
import { shippingCarriersTag } from '../openapi'

const logger = createLogger('shipping_carriers').child({ component: 'providers-api' })

const REQUIRED_FEATURES = ['shipping_carriers.manage'] as const
const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

type RbacServiceLike = {
  loadAcl?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin?: boolean } | null>
  userHasAllFeatures?: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

const providerSchema = z.object({
  providerKey: z.string(),
})

const providersResponseSchema = z.object({
  providers: z.array(providerSchema),
})

const errorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
})

function deriveScopeOrganizationId(scope: OrganizationScope): string | null {
  if (isExplicitlyEmptyOrganizationScope(scope) || scope.selectionRejected === true) {
    return null
  }
  if (scope.selectedId) return scope.selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length === 1) return scope.filterIds[0]
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 1) return scope.allowedIds[0]
  return null
}

function isOrganizationOutsideScope(organizationId: string | null, scope: OrganizationScope): boolean {
  if (organizationId === null) return false
  return (
    (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(organizationId))
    || (Array.isArray(scope.filterIds) && !scope.filterIds.includes(organizationId))
  )
}

function resolveCandidateOrganizationIds(scope: OrganizationScope): string[] | null {
  if (Array.isArray(scope.filterIds)) return scope.filterIds
  if (Array.isArray(scope.allowedIds)) return scope.allowedIds
  return null
}

export const metadata = {
  path: '/shipping-carriers/providers',
  GET: { requireAuth: true, requireFeatures: ['shipping_carriers.manage'] },
}

export async function GET(req: Request, ctx?: { auth?: AuthContext }) {
  const { translate } = await resolveTranslations()
  const auth = ctx?.auth !== undefined ? ctx.auth : await getAuthFromRequest(req)
  if (!auth?.sub || (!auth.tenantId && !auth.isSuperAdmin)) {
    return NextResponse.json(
      { error: translate('api.errors.unauthorized', 'Unauthorized') },
      { status: 401 },
    )
  }

  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
  })
  const scopeOrganizationId = deriveScopeOrganizationId(organizationScope)
  const actorTenantId = (auth as { actorTenantId?: string | null }).actorTenantId ?? auth.tenantId ?? null
  const aclTenantId = actorTenantId ?? organizationScope.tenantId ?? null
  const aclOrganizationId =
    organizationScope.tenantId !== null
    && aclTenantId !== null
    && organizationScope.tenantId === aclTenantId
    && !isOrganizationOutsideScope(scopeOrganizationId, organizationScope)
      ? scopeOrganizationId
      : null

  let rbacService: RbacServiceLike | null = null
  try {
    rbacService = container.resolve<RbacServiceLike>('rbacService')
  } catch (err) {
    logger.warn('Failed to resolve RBAC service for shipping providers access check', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'shipping_carriers',
      code: 'shipping_carriers.providers.rbac_resolve_failed',
    })
    return NextResponse.json(
      { error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }

  const needsSuperAdminVerification =
    auth.isSuperAdmin === true
    || !auth.tenantId
    || (organizationScope.tenantId !== null && organizationScope.tenantId !== auth.tenantId)

  let actorIsSuperAdmin = false
  if (needsSuperAdminVerification && typeof rbacService?.loadAcl === 'function') {
    try {
      const acl = await rbacService.loadAcl(auth.sub, {
        tenantId: aclTenantId,
        organizationId: aclOrganizationId,
      })
      actorIsSuperAdmin = Boolean(acl?.isSuperAdmin)
    } catch (err) {
      logger.warn('Failed to load ACL for shipping providers access check', { err })
      getTelemetryRuntime()?.reportError(err, {
        module: 'shipping_carriers',
        code: 'shipping_carriers.providers.acl_load_failed',
      })
      if (isTransientDbError(err)) {
        return NextResponse.json(
          { error: translate('api.errors.serviceUnavailable', 'Service temporarily unavailable') },
          { status: 503, headers: { 'retry-after': '2' } },
        )
      }
      return NextResponse.json(
        { error: translate('api.errors.forbidden', 'Forbidden') },
        { status: 403 },
      )
    }
  }

  if (!actorIsSuperAdmin && !auth.tenantId) {
    return NextResponse.json(
      { error: translate('api.errors.unauthorized', 'Unauthorized') },
      { status: 401 },
    )
  }

  const effectiveTenantId = actorIsSuperAdmin
    ? (organizationScope.tenantId ?? auth.tenantId ?? null)
    : (auth.tenantId ?? null)
  if (!effectiveTenantId) {
    return NextResponse.json(
      { error: translate('api.errors.unauthorized', 'Unauthorized') },
      { status: 401 },
    )
  }

  const hasEmptyAllowedScope = Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0
  const tenantMismatch = !organizationScope.tenantId
    || (!actorIsSuperAdmin && organizationScope.tenantId !== effectiveTenantId)
  if (tenantMismatch || hasEmptyAllowedScope) {
    return NextResponse.json(
      { error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }

  if (organizationScope.selectionRejected === true) {
    if (isSelectionRejectedByFeatureScope(organizationScope)) {
      return NextResponse.json(
        { error: translate('api.errors.forbidden', 'Forbidden') },
        { status: 403 },
      )
    }
    const headers = req.method.toUpperCase() === 'GET'
      ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
      : undefined
    return NextResponse.json(
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      { status: 422, ...(headers ? { headers } : {}) },
    )
  }

  if (
    isExplicitlyEmptyOrganizationScope(organizationScope)
    || isOrganizationOutsideScope(scopeOrganizationId, organizationScope)
  ) {
    return NextResponse.json(
      { error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }

  if (typeof rbacService?.userHasAllFeatures !== 'function') {
    logger.warn('RBAC service is missing userHasAllFeatures for shipping providers access check')
    return NextResponse.json(
      { error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }

  let allowed = false
  try {
    if (scopeOrganizationId !== null) {
      allowed = await rbacService.userHasAllFeatures(auth.sub, [...REQUIRED_FEATURES], {
        tenantId: effectiveTenantId,
        organizationId: scopeOrganizationId,
      })
    } else {
      const candidateOrgIds = resolveCandidateOrganizationIds(organizationScope)
      if (candidateOrgIds === null) {
        allowed = await rbacService.userHasAllFeatures(auth.sub, [...REQUIRED_FEATURES], {
          tenantId: effectiveTenantId,
          organizationId: null,
        })
      } else {
        for (const candidateOrgId of candidateOrgIds) {
          if (await rbacService.userHasAllFeatures(auth.sub, [...REQUIRED_FEATURES], {
            tenantId: effectiveTenantId,
            organizationId: candidateOrgId,
          })) {
            allowed = true
            break
          }
        }
      }
    }
  } catch (err) {
    logger.warn('Failed to verify feature access for shipping providers', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'shipping_carriers',
      code: 'shipping_carriers.providers.feature_check_failed',
    })
    if (isTransientDbError(err)) {
      return NextResponse.json(
        { error: translate('api.errors.serviceUnavailable', 'Service temporarily unavailable') },
        { status: 503, headers: { 'retry-after': '2' } },
      )
    }
    return NextResponse.json(
      { error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }
  if (!allowed) {
    return NextResponse.json(
      { error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }

  const adapters = listShippingAdapters()
  const providers = adapters.map((adapter) => ({
    providerKey: adapter.providerKey,
  }))
  return NextResponse.json({ providers })
}

export const openApi = {
  tags: [shippingCarriersTag],
  summary: 'List registered shipping providers',
  methods: {
    GET: {
      summary: 'List registered shipping providers',
      tags: [shippingCarriersTag],
      responses: [
        { status: 200, description: 'List of registered provider keys', schema: providersResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden or empty organization scope', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
        { status: 503, description: 'Service temporarily unavailable', schema: errorSchema },
      ],
    },
  },
}
