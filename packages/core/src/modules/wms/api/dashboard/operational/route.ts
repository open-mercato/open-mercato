import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  operationalDashboardQuerySchema,
  operationalDashboardResponseSchema,
} from '../../../data/validators'
import {
  loadOperationalDashboard,
  OperationalDashboardWarehouseNotFoundError,
} from '../../../lib/loadOperationalDashboard'
import {
  assertAuthenticatedScanDashboardCaller,
  buildScanDashboardCrudErrorResponse,
  resolveAuthorizedScanDashboardSingleOrgScope,
} from '../../../lib/scanDashboardOrgScope'

const logger = createLogger('wms')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['wms.view'] },
}

export async function GET(request: Request) {
  let translate = (key: string, fallback?: string) => fallback ?? key
  try {
    translate = (await resolveTranslations()).translate
    const url = new URL(request.url)
    const parsedQuery = operationalDashboardQuerySchema.parse(Object.fromEntries(url.searchParams.entries()))
    const auth = assertAuthenticatedScanDashboardCaller(await getAuthFromRequest(request), translate)
    const container = await createRequestContainer()
    const organizationScope = await resolveOrganizationScopeForRequest({
      container,
      auth,
      request,
    })
    const resolved = await resolveAuthorizedScanDashboardSingleOrgScope({
      container,
      auth,
      scope: organizationScope,
      request,
      translate,
    })

    // Isolate dashboard aggregation queries from the request container's identity map.
    const em = (container.resolve('em') as EntityManager).fork()
    const payload = await loadOperationalDashboard(em, {
      organizationId: resolved.organizationId,
      tenantId: resolved.tenantId,
      warehouseId: parsedQuery.warehouseId ?? null,
    })

    return NextResponse.json(operationalDashboardResponseSchema.parse(payload))
  } catch (error) {
    if (error instanceof OperationalDashboardWarehouseNotFoundError) {
      return NextResponse.json({ error: 'Warehouse not found' }, { status: 404 })
    }
    if (isCrudHttpError(error)) {
      return buildScanDashboardCrudErrorResponse(error, translate)
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: translate('wms.errors.validationFailed', 'Validation failed'), details: error.issues },
        { status: 400 },
      )
    }
    logger.error('GET operational dashboard failed', { err: error })
    reportTelemetryError(error, { module: 'wms', code: 'wms.operational_dashboard_failed' })
    return NextResponse.json(
      { error: translate('wms.errors.internalServerError', 'Internal server error') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Operational dashboard',
  description:
    'Aggregated KPIs, expiry watch lot rows (`expiryLots`), monthly movement trends, and recent activity for the WMS operational dashboard.',
  methods: {
    GET: {
      summary: 'Load operational dashboard data',
      query: operationalDashboardQuerySchema,
      responses: [
        { status: 200, description: 'Dashboard payload', schema: operationalDashboardResponseSchema },
        { status: 400, description: 'Validation failed or organization scope required' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Forbidden' },
        { status: 404, description: 'Warehouse not found' },
        { status: 422, description: 'Selected organization is no longer available' },
      ],
    },
  },
}
