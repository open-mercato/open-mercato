import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  legalEntityIdentitySchema,
  normalizeLegalEntityIdentity,
  type LegalEntityService,
} from '../../lib/legalEntity'

const logger = createLogger('directory').child({ component: 'legal-entity-api' })
const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['directory.legal_entity.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['directory.legal_entity.manage'] },
}

const legalEntityPutSchema = legalEntityIdentitySchema.extend({
  scope: z.enum(['tenant', 'instance']).optional(),
})

const legalEntityResponseSchema = z.object({
  identity: legalEntityIdentitySchema.nullable(),
  source: z.enum(['tenant', 'instance', 'none']),
  updatedAt: z.string().nullable(),
  scope: z.enum(['tenant', 'instance']),
  canManageInstance: z.boolean(),
})

const errorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
})

type RbacServiceLike = {
  loadAcl?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin?: boolean } | null>
}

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

async function resolveScopeAccess(req: Request, auth: AuthContext, requestedScope?: string | null) {
  const { translate } = await resolveTranslations()
  if (!auth?.sub) {
    return {
      response: NextResponse.json(
        { error: translate('api.errors.unauthorized', 'Unauthorized') },
        { status: 401 },
      ),
    }
  }

  const normalizedRequested = requestedScope?.trim().toLowerCase() || null
  if (normalizedRequested && normalizedRequested !== 'tenant' && normalizedRequested !== 'instance') {
    return {
      response: NextResponse.json(
        { error: translate('directory.legalEntity.errors.invalidScope', 'Invalid scope parameter.') },
        { status: 400 },
      ),
    }
  }

  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
  })
  const scopeOrganizationId = deriveScopeOrganizationId(organizationScope)
  const aclTenantId = auth.tenantId ?? organizationScope.tenantId ?? null
  const aclOrganizationId =
    organizationScope.tenantId !== null
    && aclTenantId !== null
    && organizationScope.tenantId === aclTenantId
    && !isOrganizationOutsideScope(scopeOrganizationId, organizationScope)
      ? scopeOrganizationId
      : null

  let actorIsSuperAdmin = false
  let rbacService: RbacServiceLike | null = null
  try {
    rbacService = container.resolve<RbacServiceLike>('rbacService')
  } catch (err) {
    logger.warn('Failed to resolve RBAC service for legal entity scope access check', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'directory', code: 'directory.legal_entity.rbac_resolve_failed' })
    rbacService = null
  }
  if (rbacService?.loadAcl) {
    try {
      const acl = await rbacService.loadAcl(auth.sub, {
        tenantId: aclTenantId,
        organizationId: aclOrganizationId,
      })
      actorIsSuperAdmin = Boolean(acl?.isSuperAdmin)
    } catch (err) {
      logger.warn('Failed to load ACL for legal entity scope access check', { err })
      getTelemetryRuntime()?.reportError(err, { module: 'directory', code: 'directory.legal_entity.acl_load_failed' })
      actorIsSuperAdmin = false
    }
  }

  if (normalizedRequested === 'instance' && !actorIsSuperAdmin) {
    return {
      response: NextResponse.json(
        { error: translate('directory.legalEntity.errors.instanceForbidden', 'Only super administrators can manage instance legal entity defaults.') },
        { status: 403 },
      ),
    }
  }

  if (!actorIsSuperAdmin && !auth.tenantId) {
    return {
      response: NextResponse.json(
        { error: translate('directory.legalEntity.errors.tenantRequired', 'Tenant context is required.') },
        { status: 403 },
      ),
    }
  }

  const targetTenantId = normalizedRequested === 'instance'
    ? null
    : actorIsSuperAdmin
      ? (organizationScope.tenantId ?? auth.tenantId ?? null)
      : (auth.tenantId ?? null)

  if (normalizedRequested === 'tenant' && !targetTenantId) {
    return {
      response: NextResponse.json(
        { error: translate('directory.legalEntity.errors.tenantRequired', 'Tenant context is required.') },
        { status: 400 },
      ),
    }
  }

  const scopeKind = targetTenantId ? ('tenant' as const) : ('instance' as const)
  if (scopeKind === 'tenant') {
    const hasEmptyAllowedScope = Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0
    const tenantMismatch = !organizationScope.tenantId
      || (!actorIsSuperAdmin && auth.tenantId && organizationScope.tenantId !== auth.tenantId)
    if (tenantMismatch || hasEmptyAllowedScope) {
      return {
        response: NextResponse.json(
          { error: translate('api.errors.forbidden', 'Forbidden') },
          { status: 403 },
        ),
      }
    }

    if (organizationScope.selectionRejected === true) {
      if (isSelectionRejectedByFeatureScope(organizationScope)) {
        return {
          response: NextResponse.json(
            { error: translate('api.errors.forbidden', 'Forbidden') },
            { status: 403 },
          ),
        }
      }
      const headers = req.method.toUpperCase() === 'GET'
        ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
        : undefined
      return {
        response: NextResponse.json(
          {
            error: translate(
              'directory.errors.organizationSelectionInvalid',
              'Your selected organization is no longer available. Please re-select an organization and try again.',
            ),
            code: 'organization_selection_invalid',
          },
          { status: 422, ...(headers ? { headers } : {}) },
        ),
      }
    }

    if (
      isExplicitlyEmptyOrganizationScope(organizationScope)
      || isOrganizationOutsideScope(scopeOrganizationId, organizationScope)
    ) {
      return {
        response: NextResponse.json(
          { error: translate('api.errors.forbidden', 'Forbidden') },
          { status: 403 },
        ),
      }
    }
  }

  return {
    auth,
    container,
    translate,
    actorIsSuperAdmin,
    targetTenantId,
    organizationId: scopeKind === 'instance' ? null : scopeOrganizationId,
    organizationScope: scopeKind === 'instance' ? null : organizationScope,
    scopeKind,
  }
}

export async function GET(req: Request, { auth }: { auth: AuthContext }) {
  const url = new URL(req.url)
  const resolved = await resolveScopeAccess(req, auth, url.searchParams.get('scope'))
  if ('response' in resolved) return resolved.response

  const legalEntityService = resolved.container.resolve<LegalEntityService>('legalEntityService')
  const current = await legalEntityService.resolve({
    scope: { tenantId: resolved.targetTenantId },
  })

  return NextResponse.json({
    identity: current.identity,
    source: current.source,
    updatedAt: current.updatedAt,
    scope: resolved.scopeKind,
    canManageInstance: resolved.actorIsSuperAdmin,
  })
}

export async function PUT(req: Request, { auth }: { auth: AuthContext }) {
  if (!auth?.sub) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('api.errors.unauthorized', 'Unauthorized') },
      { status: 401 },
    )
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('directory.legalEntity.errors.invalidPayload', 'Invalid request payload.') },
      { status: 400 },
    )
  }

  const parsed = legalEntityPutSchema.safeParse(body)
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        error: translate('directory.legalEntity.errors.validationFailed', 'Please check the legal entity details and try again.'),
        issues: parsed.error.issues,
      },
      { status: 422 },
    )
  }

  const url = new URL(req.url)
  const requestedScope = parsed.data.scope ?? url.searchParams.get('scope')
  const resolved = await resolveScopeAccess(req, auth, requestedScope)
  if ('response' in resolved) return resolved.response

  try {
    if (resolved.scopeKind === 'tenant') {
      await requireTenantWideWriteAccess({
        container: resolved.container,
        userId: auth?.sub,
        tenantId: resolved.targetTenantId,
        features: ['directory.legal_entity.manage'],
      })
    }
    const legalEntityService = resolved.container.resolve<LegalEntityService>('legalEntityService')
    const current = await legalEntityService.resolve({
      scope: { tenantId: resolved.targetTenantId },
    })

    const resourceId = resolved.targetTenantId ?? 'instance'
    await enforceCommandOptimisticLockWithGuards(resolved.container, {
      resourceKind: 'directory.legal_entity',
      resourceId,
      current: current.updatedAt ?? null,
      request: req,
    })

    let nextIdentity = normalizeLegalEntityIdentity(parsed.data)
    const guardResult = await runRouteMutationGuards({
      container: resolved.container,
      req,
      auth: {
        tenantId: resolved.targetTenantId ?? resolved.auth.tenantId ?? '',
        organizationId: resolved.organizationId,
        organizationScope: resolved.organizationScope,
        userId: resolved.auth.sub,
      },
      input: {
        resourceKind: 'directory.legal_entity',
        resourceId,
        operation: 'update',
        mutationPayload: nextIdentity,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      const revalidated = legalEntityIdentitySchema.safeParse(guardResult.modifiedPayload)
      if (!revalidated.success) {
        return NextResponse.json(
          {
            error: resolved.translate(
              'directory.legalEntity.errors.validationFailed',
              'Please check the legal entity details and try again.',
            ),
            issues: revalidated.error.issues,
          },
          { status: 422 },
        )
      }
      nextIdentity = normalizeLegalEntityIdentity(revalidated.data)
    }

    const saved = await legalEntityService.save({
      scope: { tenantId: resolved.targetTenantId },
      identity: nextIdentity,
    })

    await guardResult.runAfterSuccess()

    return NextResponse.json({
      identity: saved.identity,
      source: saved.source,
      updatedAt: saved.updatedAt,
      scope: resolved.scopeKind,
      canManageInstance: resolved.actorIsSuperAdmin,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(
        err.body,
        { status: err.status, ...(err.headers ? { headers: err.headers } : {}) },
      )
    }
    logger.error('Failed to update legal entity identity', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'directory', code: 'directory.legal_entity.save_failed' })
    return NextResponse.json(
      { error: resolved.translate('directory.legalEntity.errors.saveFailed', 'Failed to save legal entity identity.') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Directory',
  summary: 'Legal entity data-controller identity',
  methods: {
    GET: {
      summary: 'Read legal entity identity for the caller scope',
      description: 'Returns the exact-scope data-controller identity without inheriting instance rows into tenant contexts.',
      query: z.object({
        scope: z.enum(['tenant', 'instance']).optional(),
      }),
      responses: [
        { status: 200, description: 'Legal entity configuration', schema: legalEntityResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid scope parameter', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden or empty organization scope', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
    PUT: {
      summary: 'Save legal entity identity for the caller scope',
      description: 'Validates and stores the data-controller identity with optimistic locking and dual-layer cache invalidation.',
      requestBody: {
        contentType: 'application/json',
        schema: legalEntityPutSchema,
      },
      responses: [
        { status: 200, description: 'Updated legal entity configuration', schema: legalEntityResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid payload or scope parameter', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden or empty organization scope', schema: errorSchema },
        { status: 409, description: 'Optimistic lock conflict', schema: errorSchema },
        { status: 422, description: 'Validation error or invalid organization selection', schema: errorSchema },
      ],
    },
  },
}
