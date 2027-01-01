import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { buildSystemStatusSnapshot } from '../../lib/system-status'
import type { SystemStatusSnapshot } from '../../lib/system-status.types'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import {
  configsTag,
  systemStatusResponseSchema,
  purgeCacheResponseSchema,
  configErrorSchema,
} from '../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('configs')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['configs.system_status.view'] },
  POST: { requireAuth: true, requireFeatures: ['configs.manage'] },
} as const

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const snapshot: SystemStatusSnapshot = buildSystemStatusSnapshot()
    return NextResponse.json(snapshot)
  } catch (error) {
    logger.error('failed to build environment snapshot', { component: 'system-status', err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'configs', code: 'configs.system_status.snapshot_failed' })
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('configs.systemStatus.error', 'Failed to load system status') },
      { status: 500 }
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
    const normalizedTenantId = typeof auth.tenantId === 'string' && auth.tenantId.trim().length > 0
      ? auth.tenantId
      : null
    const actorTenantId = typeof auth.actorTenantId === 'string' && auth.actorTenantId.trim().length > 0
      ? auth.actorTenantId
      : null
    const accessTenantId = normalizedTenantId ?? (auth.isSuperAdmin === true ? actorTenantId : null)
    await requireTenantWideWriteAccess({
      container,
      userId: auth.sub,
      tenantId: accessTenantId,
      features: ['configs.manage'],
    })
    const organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: req,
      allowAllOrganizations: true,
    })

    let cache: CacheStrategy | null = null
    try {
      cache = (container.resolve('cache') as CacheStrategy)
    } catch {
      cache = null
    }

    if (!cache || typeof cache.clear !== 'function') {
      return NextResponse.json(
        { error: translate('configs.systemStatus.actions.purgeCacheUnavailable', 'Cache service is unavailable.') },
        { status: 503 }
      )
    }

    const tenantScope = auth.tenantId ?? null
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
        resourceId: tenantScope ?? 'all',
        operation: 'delete',
        mutationPayload: { action: 'purgeAll' },
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    const cleared = await runWithCacheTenant(tenantScope, () => cache.clear())
    await guardResult.runAfterSuccess()
    return NextResponse.json({ cleared })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return crudHttpErrorResponse(error)
    }
    logger.error('failed to purge cache', { component: 'system-status', err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'configs', code: 'configs.system_status.purge_failed' })
    return NextResponse.json(
      { error: translate('configs.systemStatus.actions.purgeCacheError', 'Failed to purge cache.') },
      { status: 500 }
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: configsTag,
  summary: 'System status and health',
  methods: {
    GET: {
      summary: 'Get system health status',
      description: 'Returns comprehensive system health information including environment details, version, resource usage, and service connectivity status.',
      responses: [
        { status: 200, description: 'System status snapshot', schema: systemStatusResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 500, description: 'Failed to load system status', schema: configErrorSchema },
      ],
    },
    POST: {
      summary: 'Clear system cache',
      description: 'Purges the entire cache for the current tenant. Requires tenant-wide configs.manage access. Useful for troubleshooting or forcing fresh data loading.',
      responses: [
        { status: 200, description: 'Cache cleared successfully', schema: purgeCacheResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 403, description: 'Forbidden (requires tenant-wide configs.manage access)', schema: configErrorSchema },
        { status: 422, description: 'Invalid organization selection', schema: configErrorSchema },
        { status: 503, description: 'Cache service unavailable', schema: configErrorSchema },
        { status: 500, description: 'Failed to purge cache', schema: configErrorSchema },
      ],
    },
  },
}
