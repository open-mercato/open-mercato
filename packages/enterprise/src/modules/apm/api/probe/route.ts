import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { z } from 'zod'
import {
  authorizeApmRequest,
  buildApmAuthErrorResponse,
  buildApmJsonResponse,
} from '../../lib/authorization'
import { runApmProbe } from '../../lib/overviewService'

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: ['apm.view'],
    skipApmTracking: true,
  },
}

const probeResponseSchema = z.object({
  configured: z.boolean(),
  ok: z.boolean(),
  latencyMs: z.number(),
  isolationState: z.string(),
  clusterIdentityVerified: z.boolean().nullable(),
  partitionHorizonDays: z.number().nullable(),
  detail: z.string().optional(),
})

export async function GET(req: Request, ctx?: { auth?: AuthContext | null }) {
  const authResult = await authorizeApmRequest(req, ctx?.auth)
  if (!authResult.ok) {
    return buildApmAuthErrorResponse(authResult)
  }

  const probe = await runApmProbe()
  return buildApmJsonResponse(probe, { status: 200 })
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Probe external Enterprise APM database connectivity',
  description:
    'Runs an uncached live connectivity, isolation-state, and partition-horizon probe against OM_APM_DATABASE_URL. All driver error strings are scrubbed before response. Accessible only to live interactive installation superadmins with apm.view.',
  methods: {
    GET: {
      summary: 'Probe APM storage',
      responses: [
        { status: 200, description: 'APM probe status', schema: probeResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Authentication required' },
        { status: 403, description: 'Interactive installation superadmin access required' },
        { status: 404, description: 'Enterprise APM module disabled' },
      ],
    },
  },
}
