import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { buildAgentMirror, readSecurityPosture } from '../../../../lib/mirror'
import {
  handleElevenLabsRouteError,
  jsonError,
  readRouteParam,
  resolveElevenLabsRouteContext,
  type RouteParams,
} from '../../../../lib/route-context'
import { agentMirrorSchema, ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['elevenlabs.bindings.manage'] },
}

const querySchema = z.object({ branchId: z.string().trim().min(1).max(200).optional() })

/** Read-only mirror of one remote agent, used by the wizard before a binding exists. */
export async function GET(req: Request, routeCtx: RouteParams) {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const { ctx } = gate
  const remoteAgentId = await readRouteParam(routeCtx, 'remoteAgentId')
  const query = querySchema.safeParse({ branchId: new URL(req.url).searchParams.get('branchId') ?? undefined })
  if (!remoteAgentId || remoteAgentId.length > 200 || !query.success) {
    return jsonError(400, 'invalid_query', ctx.translate('elevenlabs.errors.invalidQuery', 'Invalid query parameters.'))
  }
  try {
    const client = await ctx.clientFactory(ctx.scope)
    const agent = await client.getAgent(remoteAgentId, { branchId: query.data.branchId ?? null })
    return NextResponse.json({ ok: true, mirror: buildAgentMirror(agent), security: readSecurityPosture(agent) })
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'remote_agent_get')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Read one ElevenLabs agent',
  pathParams: z.object({ remoteAgentId: z.string() }),
  methods: {
    GET: {
      summary: 'Read-only mirror and security posture of a remote agent',
      query: querySchema,
      responses: [
        {
          status: 200,
          description: 'Remote agent mirror',
          schema: z.object({
            ok: z.literal(true),
            mirror: agentMirrorSchema,
            security: z.object({ authEnabled: z.boolean(), enabledOverrides: z.array(z.string()) }),
          }),
        },
      ],
      errors: elevenLabsErrors,
    },
  },
}
