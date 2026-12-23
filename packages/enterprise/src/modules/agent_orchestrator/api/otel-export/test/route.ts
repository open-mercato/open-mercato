import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  checkRateLimit,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  rateLimitErrorSchema,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { resolveRateLimiter } from '../../../lib/guardrails/publicEndpointRateLimit'
import { readOtelExportSettings, resolveOtelExportDeployment } from '../../../lib/trace/otel/exportSettings'
import {
  isOtelExportDestinationError,
  resolveOtelExportDestination,
} from '../../../lib/trace/otel/exportDestination'
import { recordOtelExportOutcome, type OtelExportOutcome } from '../../../lib/trace/otel/exportHealth'
import { sendOtelTestSpan } from '../../../lib/trace/otel/sendTestSpan'
import { OTEL_EXPORT_WRITE_FEATURES, hasOtelExportFeatures } from '../../../commands/otelExport'
import { agentOrchestratorTag } from '../../openapi'

/**
 * Sends one synthetic `om.export.test` span to the tenant's export destination
 * (the deployment endpoint, or the caller organization's vetted integration
 * endpoint) and records the outcome in the caller organization's export
 * ledger (`agent_trace_exports`, no run id), which feeds its export health. A backend
 * rejection or an unavailable destination is a successful call (`ok: false`
 * with an error code); only a disabled deployment (409) or the per-tenant
 * ceiling (429) fail the request.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [...OTEL_EXPORT_WRITE_FEATURES] },
}

const otelExportTestRateLimitConfig = readEndpointRateLimitConfig('AGENT_ORCH_OTEL_EXPORT_TEST', {
  points: 1,
  duration: 10,
  keyPrefix: 'agent_orchestrator:otel_export_test',
})

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) {
    return NextResponse.json({ error: 'A tenant scope is required to send a test span' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  const scope = { tenantId: auth.tenantId, organizationId }
  if (!(await hasOtelExportFeatures(container, auth, scope, OTEL_EXPORT_WRITE_FEATURES))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const deployment = resolveOtelExportDeployment()
  if (!deployment.enabled) {
    return NextResponse.json({ error: 'otel_export_disabled' }, { status: 409 })
  }

  const limiter = resolveRateLimiter(container)
  if (limiter === 'broken') {
    return NextResponse.json({ error: RATE_LIMIT_UNAVAILABLE_FALLBACK }, { status: 503 })
  }
  if (limiter !== 'absent') {
    const rateLimited = await checkRateLimit(
      limiter,
      otelExportTestRateLimitConfig,
      `tenant:${auth.tenantId}`,
      RATE_LIMIT_ERROR_FALLBACK,
      { failClosed: true, unavailableMessage: RATE_LIMIT_UNAVAILABLE_FALLBACK },
    )
    if (rateLimited) return rateLimited
  }

  const { settings } = await readOtelExportSettings(container, auth.tenantId)
  const recordTestOutcome = async (
    outcome: { outcome: 'success' } | { outcome: 'error'; errorCode: string },
  ): Promise<void> => {
    if (!organizationId) return
    const record: OtelExportOutcome = {
      ...outcome,
      scope: { tenantId: auth.tenantId as string, organizationId },
      agentRunId: null,
      destinationId: settings.destination,
    }
    await recordOtelExportOutcome(container, record)
  }
  const destination = await resolveOtelExportDestination(container, deployment, settings, scope)
  if (isOtelExportDestinationError(destination)) {
    await recordTestOutcome({ outcome: 'error', errorCode: destination.error })
    return NextResponse.json({ ok: false, httpStatus: null, latencyMs: 0, errorCode: destination.error })
  }

  const { ok, httpStatus, latencyMs, errorCode } = await sendOtelTestSpan(
    {
      endpoint: destination.endpoint,
      headers: destination.headers,
      protocol: destination.protocol,
      serviceName: deployment.serviceName,
      pinnedAddresses: destination.pinnedAddresses,
    },
    scope,
  )
  await recordTestOutcome(ok ? { outcome: 'success' } : { outcome: 'error', errorCode: errorCode ?? 'unknown' })
  return NextResponse.json({ ok, httpStatus, latencyMs, errorCode })
}

const errorSchema = z.object({ error: z.string() })

const testResponseSchema = z.object({
  ok: z.boolean(),
  httpStatus: z.number().int().nullable(),
  latencyMs: z.number(),
  errorCode: z.string().nullable(),
})

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Agent OTel export test span',
  methods: {
    POST: {
      summary: 'Send a test span to the OTLP endpoint',
      description:
        'Sends one synthetic om.export.test span for the caller’s tenant to its export destination (the deployment OTLP endpoint, or the caller organization’s agent_orchestrator_otel_export integration when the settings select it) and records the outcome in the caller organization’s export ledger, which feeds its export health. Returns 200 with ok false when the backend rejects the span or the destination is unavailable (errorCode deployment_unconfigured, integration_unconfigured, integration_disabled, tenant_endpoints_denied or endpoint_blocked). Limited to one call per 10 seconds per tenant. Requires agent_orchestrator.agents.manage.',
      responses: [{ status: 200, description: 'Export attempt outcome', schema: testResponseSchema }],
      errors: [
        { status: 400, description: 'Missing tenant', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.manage', schema: errorSchema },
        { status: 409, description: 'OTel export is disabled for this deployment', schema: errorSchema },
        { status: 429, description: 'Too many test spans', schema: rateLimitErrorSchema },
        { status: 503, description: 'Rate limiter unavailable', schema: errorSchema },
      ],
    },
  },
}
