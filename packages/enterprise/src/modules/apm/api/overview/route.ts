import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { z } from 'zod'
import {
  authorizeApmRequest,
  buildApmAuthErrorResponse,
  buildApmJsonResponse,
} from '../../lib/authorization'
import { getApmOverview } from '../../lib/overviewService'
import { getSanitizedApmErrorDetail, sanitizeApmError } from '../../lib/redact'

export const overviewQuerySchema = z.object({
  range: z.enum(['1h', '6h', '24h', '7d', '30d']).default('24h'),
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

  const url = new URL(req.url)
  const parsed = overviewQuerySchema.safeParse({
    range: url.searchParams.get('range') ?? undefined,
  })
  if (!parsed.success) {
    return buildApmJsonResponse(
      { error: 'Invalid query parameters', details: parsed.error.flatten().fieldErrors },
      { status: 400 },
    )
  }

  try {
    const overview = await getApmOverview({
      range: parsed.data.range,
      container: authResult.container,
    })
    return buildApmJsonResponse(overview, { status: 200 })
  } catch (error) {
    try {
      reportTelemetryError(sanitizeApmError(error, 'apm_overview_unavailable'), {
        module: 'apm',
        code: 'apm.overview_unavailable',
      })
    } catch {
      // Telemetry reporter failures must never mask the 503 response.
    }
    return buildApmJsonResponse(
      {
        error: 'APM storage is currently unavailable.',
        detail: getSanitizedApmErrorDetail(error, 'APM storage unavailable'),
      },
      { status: 503 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Get Enterprise APM installation overview',
  description:
    'Returns installation-wide performance monitoring health, KPIs, time series, top endpoints, instance heartbeats, and multi-tenant health from the external APM PostgreSQL database. Accessible only to live interactive installation superadmins with apm.view.',
  methods: {
    GET: {
      summary: 'Get APM overview',
      query: overviewQuerySchema,
      responses: [
        { status: 200, description: 'APM overview payload', schema: z.record(z.string(), z.unknown()) },
      ],
      errors: [
        { status: 400, description: 'Invalid range query parameter' },
        { status: 401, description: 'Authentication required' },
        { status: 403, description: 'Interactive installation superadmin access required' },
        { status: 404, description: 'Enterprise APM module disabled' },
        { status: 503, description: 'External APM database unavailable' },
      ],
    },
  },
}
