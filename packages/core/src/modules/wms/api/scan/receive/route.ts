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
import { asnReceiveLineSchema, scanReceiveSchema } from '../../../data/validators'
import { resolveScanReceiveCommandInput } from '../../../lib/scanResolve'
import {
  assertAuthenticatedScanDashboardCaller,
  assertScanBodyTenantId,
  buildScanDashboardCrudErrorResponse,
  buildScopedWmsCommandContext,
  resolveAuthorizedScanDashboardSingleOrgScope,
} from '../../../lib/scanDashboardOrgScope'
import { executeWmsCustomPostRoute } from '../../inventory/helpers'

const logger = createLogger('wms')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.receive_inventory'] },
}

const successSchema = z.object({
  ok: z.literal(true),
  movementIds: z.array(z.string().uuid()),
  putawayTaskIds: z.array(z.string().uuid()),
  receivedQty: z.number().optional(),
  appliedQty: z.number().nonnegative().optional(),
  attemptReplayed: z.boolean().optional(),
  asnUpdatedAt: z.string().datetime().optional(),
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
    const parsed = scanReceiveSchema.parse(body)
    if (parsed.tenantId !== resolved.tenantId) {
      throw new CrudHttpError(403, { error: translate('wms.errors.forbidden', 'Forbidden') })
    }
    // Scope organization from auth/session — never trust body organizationId for
    // ASN/location resolve (same contract as resolve-location / resolve-lot).
    const scoped = {
      ...parsed,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    }
    // Isolate read-only scan resolution from the command's EntityManager identity map.
    const em = (container.resolve('em') as EntityManager).fork()
    const commandInput = await resolveScanReceiveCommandInput(em, scoped)
    const scopedRequest = new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(commandInput),
    })
    const commandCtx = buildScopedWmsCommandContext({
      container,
      resolved,
      request: scopedRequest,
    })
    return executeWmsCustomPostRoute({
      request: scopedRequest,
      routePath: 'wms/scan/receive',
      inputSchema: asnReceiveLineSchema,
      stampAuthenticatedActor: true,
      commandId: 'wms.asns.receive-line',
      requiredFeatureSets: [['wms.receive_inventory']],
      resolvedContext: {
        container,
        auth: resolved.scopedAuth,
        ctx: commandCtx,
      },
      describeResource: (input) => ({
        resourceKind: 'wms.asn',
        resourceId: input.asnId,
      }),
      mapSuccess: (result: {
        movementIds: string[]
        putawayTaskIds: string[]
        receivedQty?: number
        appliedQty?: number
        attemptReplayed?: boolean
        asnUpdatedAt?: string
      }) => ({
        ok: true,
        movementIds: result.movementIds,
        putawayTaskIds: result.putawayTaskIds,
        receivedQty: result.receivedQty,
        appliedQty: result.appliedQty,
        attemptReplayed: result.attemptReplayed,
        asnUpdatedAt: result.asnUpdatedAt,
      }),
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
    logger.error('scan receive failed', { err: error })
    reportTelemetryError(error, { module: 'wms', code: 'wms.scan_receive_failed' })
    return NextResponse.json(
      { error: translate('wms.errors.internalServerError', 'Internal server error') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Scan-assisted ASN receive',
  methods: {
    POST: {
      summary: 'Receive ASN line from scanned location/lot codes',
      description:
        'Resolves scanned location and optional lot codes, then executes the same command as POST /api/wms/asns/:id/receive. The authenticated session provides the organization. Both QC outcomes require absolute targetReceivedQty. An optional idempotencyKey identifies the client attempt; attemptReplayed confirms that the same attempt already committed. Audit attribution uses the authenticated staff user or API key. The request still requires `performedBy` for compatibility.',
      requestBody: { contentType: 'application/json', schema: scanReceiveSchema },
      responses: [{ status: 200, description: 'ASN line received', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'ASN or location not found', schema: errorSchema },
        { status: 409, description: 'Invalid receipt state', schema: errorSchema },
        { status: 422, description: 'Tracking or QC transition invalid', schema: errorSchema },
      ],
    },
  },
}
