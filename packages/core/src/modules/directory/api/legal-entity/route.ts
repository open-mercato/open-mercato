import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { requireTenantWideWriteAccess } from '@open-mercato/core/modules/auth/lib/tenantWideWriteAccess'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  legalEntityIdentitySchema,
  normalizeLegalEntityIdentity,
  type LegalEntityService,
} from '../../lib/legalEntity'

const logger = createLogger('directory').child({ component: 'legal-entity-api' })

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
})

type RbacServiceLike = {
  loadAcl?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin?: boolean } | null>
}

async function resolveScopeAccess(auth: AuthContext, requestedScope?: string | null) {
  const { translate } = await resolveTranslations()
  if (!auth?.sub) {
    return {
      response: NextResponse.json(
        { error: translate('api.errors.unauthorized', 'Unauthorized') },
        { status: 401 },
      ),
    }
  }

  const container = await createRequestContainer()
  let actorIsSuperAdmin = Boolean(auth.isSuperAdmin)
  try {
    const rbacService = container.resolve<RbacServiceLike>('rbacService')
    if (rbacService?.loadAcl) {
      const acl = await rbacService.loadAcl(auth.sub, {
        tenantId: auth.tenantId ?? null,
        organizationId: auth.orgId ?? null,
      })
      actorIsSuperAdmin = Boolean(acl?.isSuperAdmin)
    }
  } catch {
    // Keep token flag when RBAC service is unavailable in minimal unit containers.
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
    : (auth.tenantId ?? null)

  if (normalizedRequested === 'tenant' && !targetTenantId) {
    return {
      response: NextResponse.json(
        { error: translate('directory.legalEntity.errors.tenantRequired', 'Tenant context is required.') },
        { status: 400 },
      ),
    }
  }

  return {
    auth,
    container,
    translate,
    actorIsSuperAdmin,
    targetTenantId,
    scopeKind: targetTenantId ? ('tenant' as const) : ('instance' as const),
  }
}

export async function GET(req: Request, { auth }: { auth: AuthContext }) {
  const url = new URL(req.url)
  const resolved = await resolveScopeAccess(auth, url.searchParams.get('scope'))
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
  const resolved = await resolveScopeAccess(auth, requestedScope)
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
        organizationId: resolved.auth.orgId ?? null,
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
      return NextResponse.json(err.body, { status: err.status })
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
      responses: [
        { status: 200, description: 'Legal entity configuration', schema: legalEntityResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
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
        { status: 400, description: 'Invalid payload', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 409, description: 'Optimistic lock conflict', schema: errorSchema },
        { status: 422, description: 'Validation error', schema: errorSchema },
      ],
    },
  },
}
