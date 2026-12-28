import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { z } from 'zod'
import {
  authorizeApmRequest,
  buildApmAuthErrorResponse,
  buildApmJsonResponse,
} from '../../lib/authorization'
import { getApmRateLimits } from '../../lib/rateLimitService'
import { getSanitizedApmErrorDetail, sanitizeApmError } from '../../lib/redact'

export const rateLimitsQuerySchema = z.object({
  range: z.enum(['1h', '6h', '24h', '7d', '30d']).default('24h'),
  routeKey: z.string().trim().min(1).max(256).optional(),
  policyKey: z.string().trim().min(1).max(128).optional(),
  tenantId: z.string().uuid().optional(),
  source: z.enum(['store', 'admission', 'api_key_verify', 'http_fallback']).optional(),
})

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: ['apm.view'],
    skipApmTracking: true,
  },
}

export async function GET(req: Request, ctx?: { auth?: AuthContext | null }) {
  const authResult = await authorizeApmRequest(req, ctx?.auth)
  if (!authResult.ok) {
    return buildApmAuthErrorResponse(authResult)
  }

  const { translate } = await resolveTranslations()
  const url = new URL(req.url)
  const parsed = rateLimitsQuerySchema.safeParse({
    range: url.searchParams.get('range') ?? undefined,
    routeKey: url.searchParams.get('routeKey') ?? undefined,
    policyKey: url.searchParams.get('policyKey') ?? undefined,
    tenantId: url.searchParams.get('tenantId') ?? undefined,
    source: url.searchParams.get('source') ?? undefined,
  })
  if (!parsed.success) {
    return buildApmJsonResponse(
      { error: translate('apm.rateLimits.errors.invalidQuery', 'Invalid query parameters'), details: parsed.error.flatten().fieldErrors },
      { status: 400 },
    )
  }

  try {
    const payload = await getApmRateLimits({
      range: parsed.data.range,
      filters: {
        routeKey: parsed.data.routeKey,
        policyKey: parsed.data.policyKey,
        tenantId: parsed.data.tenantId,
        source: parsed.data.source,
      },
      container: authResult.container,
    })
    return buildApmJsonResponse(payload, { status: 200 })
  } catch (error) {
    try {
      reportTelemetryError(sanitizeApmError(error, 'apm_rate_limits_unavailable'), {
        module: 'apm',
        code: 'apm.rate_limits_unavailable',
      })
    } catch {
      // Telemetry reporter failures must never mask the 503 response.
    }
    return buildApmJsonResponse(
      {
        error: translate('apm.rateLimits.errors.unavailable', 'Rate-limit telemetry storage is temporarily unreachable.'),
        detail: getSanitizedApmErrorDetail(error, translate('apm.rateLimits.errors.unavailable', 'Rate-limit telemetry storage is temporarily unreachable.')),
      },
      { status: 503 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Get Enterprise APM rate-limit overruns and attack visibility',
  description:
    'Returns installation-wide rate-limit overrun velocity, attack classification, distinct client HLL estimates, affected routes/policies, hashed top offenders, and tenant breakdowns from the external APM PostgreSQL database. Accessible only to live interactive installation superadmins with apm.view.',
  methods: {
    GET: {
      summary: 'Get APM rate-limit overruns',
      query: rateLimitsQuerySchema,
      responses: [
        { status: 200, description: 'APM rate-limit overruns payload', schema: z.record(z.string(), z.unknown()) },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters' },
        { status: 401, description: 'Authentication required' },
        { status: 403, description: 'Interactive installation superadmin access required' },
        { status: 404, description: 'Enterprise APM module disabled' },
        { status: 503, description: 'External APM database unavailable' },
      ],
    },
  },
}
