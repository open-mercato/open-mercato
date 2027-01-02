import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { scanResolveLocationSchema } from '../../../data/validators'
import { resolveLocationByCode } from '../../../lib/scanResolve'
import {
  assertAuthenticatedScanDashboardCaller,
  assertScanBodyTenantId,
  buildScanDashboardCrudErrorResponse,
  resolveAuthorizedScanDashboardSingleOrgScope,
} from '../../../lib/scanDashboardOrgScope'

const logger = createLogger('wms')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.view'] },
}

const successSchema = z.object({
  ok: z.literal(true),
  locationId: z.string().uuid(),
  code: z.string(),
  type: z.string(),
})
const errorSchema = z.object({ error: z.string() })

export async function POST(request: Request) {
  let translate = (key: string, fallback?: string) => fallback ?? key
  try {
    translate = (await resolveTranslations()).translate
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
    const body = await readJsonSafe<Record<string, unknown>>(request, {})
    assertScanBodyTenantId(body, resolved.tenantId, translate)
    const parsed = scanResolveLocationSchema.parse(body)
    if (parsed.tenantId !== resolved.tenantId) {
      throw new CrudHttpError(403, { error: translate('wms.errors.forbidden', 'Forbidden') })
    }
    // Scope organization from auth/session — never trust body organizationId for cross-org reads.
    const scoped = {
      ...parsed,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    }
    // Isolate read-only scan lookup from the request container's identity map.
    const em = (container.resolve('em') as EntityManager).fork()
    const resolvedLocation = await resolveLocationByCode(em, scoped)
    return NextResponse.json({
      ok: true as const,
      locationId: resolvedLocation.locationId,
      code: resolvedLocation.code,
      type: resolvedLocation.type,
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return buildScanDashboardCrudErrorResponse(error, translate)
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: translate('wms.errors.validationFailed', 'Validation failed'), details: error.issues },
        { status: 400 },
      )
    }
    logger.error('scan resolve-location failed', { err: error })
    reportTelemetryError(error, { module: 'wms', code: 'wms.scan_resolve_location_failed' })
    return NextResponse.json(
      { error: translate('wms.errors.internalServerError', 'Internal server error') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Resolve scanned location code',
  methods: {
    POST: {
      summary: 'Resolve location by warehouse + barcode/code',
      description:
        'Returns the canonical location id and type for a scanned warehouse location code. Organization is taken from the authenticated session scope, not the request body.',
      requestBody: { contentType: 'application/json', schema: scanResolveLocationSchema },
      responses: [{ status: 200, description: 'Location resolved', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed or organization scope required', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Location not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
