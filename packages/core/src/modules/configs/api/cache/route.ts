import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
<<<<<<< HEAD
import { collectCrudCacheStats, purgeCrudCacheSegment } from '@open-mercato/shared/lib/crud/cache-stats'
=======
import {
  collectCrudCacheStats,
  purgeCrudCacheSegment,
  redactCrudCacheStatsKeys,
} from '@open-mercato/shared/lib/crud/cache-stats'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
>>>>>>> bf46a55bf6 (fix(configs): enforce tenant-wide cache access and selected-org scoping (#14630) (#14675))
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  configsTag,
  cacheStatsResponseSchema,
  cachePurgeRequestSchema,
  cachePurgeAllResponseSchema,
  cachePurgeSegmentResponseSchema,
  configErrorSchema,
} from '../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('configs')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['configs.cache.view'] },
  POST: { requireAuth: true, requireFeatures: ['configs.cache.manage'] },
} as const

function resolveTenantWideAccessTenantId(auth: NonNullable<AuthContext>): string | null {
  if (typeof auth.tenantId === 'string' && auth.tenantId.trim().length > 0) return auth.tenantId
  if (auth.isSuperAdmin === true && typeof auth.actorTenantId === 'string' && auth.actorTenantId.trim().length > 0) {
    return auth.actorTenantId
  }
  return null
}

async function requireTenantWideCacheReadAccess(input: {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: NonNullable<AuthContext>
  translate: Awaited<ReturnType<typeof resolveTranslations>>['translate']
}): Promise<void> {
  const tenantId = resolveTenantWideAccessTenantId(input.auth)
  if (!input.auth.sub || !tenantId) {
    throw new CrudHttpError(401, { error: input.translate('api.errors.unauthorized', 'Unauthorized') })
  }

  let rbac: Pick<RbacService, 'resolveFeatureOrganizationAccess'> | undefined
  try {
    rbac = input.container.resolve<Pick<RbacService, 'resolveFeatureOrganizationAccess'>>('rbacService')
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'configs',
      code: 'configs.cache.read_rbac_unavailable',
    })
    rbac = undefined
  }
  if (!rbac || typeof rbac.resolveFeatureOrganizationAccess !== 'function') {
    throw new CrudHttpError(403, { error: input.translate('api.errors.forbidden', 'Forbidden') })
  }

  const access = await rbac.resolveFeatureOrganizationAccess(
    input.auth.sub,
    ['configs.cache.view'],
    { tenantId },
  )
  if (!access.unrestricted) {
    throw new CrudHttpError(403, { error: input.translate('api.errors.forbidden', 'Forbidden') })
  }
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { translate } = await resolveTranslations()

  try {
    const container = await createRequestContainer()
    await requireTenantWideCacheReadAccess({ container, auth, translate })
    await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: req,
      allowAllOrganizations: true,
    })

    let cache: CacheStrategy
    try {
      cache = (container.resolve('cache') as CacheStrategy)
    } catch {
      return NextResponse.json(
        { error: translate('configs.cache.unavailable', 'Cache service is unavailable.') },
        { status: 503 },
      )
    }
    const stats = await runWithCacheTenant(auth.tenantId ?? null, () => collectCrudCacheStats(cache))
    return NextResponse.json(stats)
  } catch (error) {
    if (isCrudHttpError(error)) {
      return crudHttpErrorResponse(error)
    }
    logger.error('failed to resolve cache stats', { component: 'cache', err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'configs', code: 'configs.cache.stats_failed' })
    return NextResponse.json(
      { error: translate('configs.cache.unavailable', 'Cache service is unavailable.') },
      { status: 500 },
    )
  }
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { translate } = await resolveTranslations()

  try {
    const container = await createRequestContainer()
    const accessTenantId = resolveTenantWideAccessTenantId(auth)
    await requireTenantWideWriteAccess({
      container,
      userId: auth.sub,
      tenantId: accessTenantId,
      features: ['configs.cache.manage'],
    })
    const organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: req,
      allowAllOrganizations: true,
    })

    let body: any = null
    try {
      body = await req.json()
    } catch {
      body = null
    }

    const action = typeof body?.action === 'string' ? body.action : 'purgeAll'

    let cache: CacheStrategy
    try {
      cache = (container.resolve('cache') as CacheStrategy)
    } catch {
      return NextResponse.json(
        { error: translate('configs.cache.unavailable', 'Cache service is unavailable.') },
        { status: 503 },
      )
    }
    const tenantScope = auth.tenantId ?? null

    const segment =
      action === 'purgeSegment'
        ? (typeof body?.segment === 'string' ? body.segment.trim() : '')
        : null
    if (action === 'purgeSegment' && !segment) {
      return NextResponse.json(
        { error: translate('configs.cache.purgeError', 'Failed to purge cache segment.') },
        { status: 400 },
      )
    }

    // Mutation-guard contract for this custom write route (packages/core/AGENTS.md
    // → API Routes). A cache purge carries no per-record optimistic-lock version, so
    // the default OSS guard short-circuits; wiring it keeps the route on the shared
    // write-guard interception path for any tenant-registered guard.
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        tenantId: tenantScope ?? accessTenantId ?? '',
        organizationId,
        userId: auth.sub,
      },
      input: {
        resourceKind: 'configs.cache',
        resourceId: segment ?? tenantScope ?? 'all',
        operation: 'delete',
        mutationPayload: { action, ...(segment ? { segment } : {}) },
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    let responseBody: Record<string, unknown>
    if (action === 'purgeSegment') {
      const result = await runWithCacheTenant(tenantScope, () => purgeCrudCacheSegment(cache, segment!))
      const stats = await runWithCacheTenant(tenantScope, () => collectCrudCacheStats(cache))
      responseBody = { action: 'purgeSegment', segment, deleted: result.deleted, stats }
    } else {
      await runWithCacheTenant(tenantScope, () => cache.clear())
      const stats = await runWithCacheTenant(tenantScope, () => collectCrudCacheStats(cache))
      responseBody = { action: 'purgeAll', stats }
    }

    await guardResult.runAfterSuccess()

    return NextResponse.json(responseBody)
  } catch (error) {
    if (isCrudHttpError(error)) {
      return crudHttpErrorResponse(error)
    }
    logger.error('failed to purge cache', { component: 'cache', err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'configs', code: 'configs.cache.purge_failed' })
    return NextResponse.json(
      { error: translate('configs.cache.purgeError', 'Failed to purge cache segment.') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: configsTag,
  summary: 'Cache management',
  methods: {
    GET: {
      summary: 'Get cache statistics',
<<<<<<< HEAD
      description: 'Returns detailed cache statistics including total entries and breakdown by cache segments. Requires cache service to be available.',
=======
      description: 'Returns cache statistics including total entries and a per-segment breakdown with key counts. Raw cache keys are never returned (segment `keys` is always empty) because they embed request queries and caller identifiers. Requires tenant-wide cache view access and an available cache service.',
>>>>>>> bf46a55bf6 (fix(configs): enforce tenant-wide cache access and selected-org scoping (#14630) (#14675))
      responses: [
        { status: 200, description: 'Cache statistics', schema: cacheStatsResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 403, description: 'Forbidden (requires tenant-wide configs.cache.view access)', schema: configErrorSchema },
        { status: 422, description: 'Invalid organization selection', schema: configErrorSchema },
        { status: 500, description: 'Failed to resolve cache stats', schema: configErrorSchema },
        { status: 503, description: 'Cache service unavailable', schema: configErrorSchema },
      ],
    },
    POST: {
      summary: 'Purge cache',
      description: 'Purges cache entries across the tenant. Supports two actions: purgeAll (clears entire tenant cache) or purgeSegment (clears specific segment). Requires tenant-wide configs.cache.manage access. Returns updated cache statistics after purge.',
      requestBody: {
        contentType: 'application/json',
        schema: cachePurgeRequestSchema,
      },
      responses: [
        { status: 200, description: 'All cache cleared successfully', schema: cachePurgeAllResponseSchema },
        { status: 200, description: 'Cache segment cleared successfully', schema: cachePurgeSegmentResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid request - missing segment identifier for purgeSegment action', schema: configErrorSchema },
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 403, description: 'Forbidden (requires tenant-wide configs.cache.manage access)', schema: configErrorSchema },
        { status: 422, description: 'Invalid organization selection', schema: configErrorSchema },
        { status: 500, description: 'Failed to purge cache', schema: configErrorSchema },
        { status: 503, description: 'Cache service unavailable', schema: configErrorSchema },
      ],
    },
  },
}
