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
import { scanResolveLotSchema } from '../../../data/validators'
import { resolveLotByNumber } from '../../../lib/scanResolve'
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
  lotId: z.string().uuid(),
  lotNumber: z.string(),
  expiresAt: z.string().nullable(),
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
    const parsed = scanResolveLotSchema.parse(body)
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
    const resolvedLot = await resolveLotByNumber(em, scoped)
    return NextResponse.json({
      ok: true as const,
      lotId: resolvedLot.lotId,
      lotNumber: resolvedLot.lotNumber,
      expiresAt: resolvedLot.expiresAt,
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
    logger.error('scan resolve-lot failed', { err: error })
    reportTelemetryError(error, { module: 'wms', code: 'wms.scan_resolve_lot_failed' })
    return NextResponse.json(
      { error: translate('wms.errors.internalServerError', 'Internal server error') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Resolve scanned lot number',
  methods: {
    POST: {
      summary: 'Resolve lot by catalog variant + lot number',
      description:
        'Returns the canonical lot id and expiry for a scanned lot number. Organization is taken from the authenticated session scope, not the request body.',
      requestBody: { contentType: 'application/json', schema: scanResolveLotSchema },
      responses: [{ status: 200, description: 'Lot resolved', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed or organization scope required', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Lot not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
