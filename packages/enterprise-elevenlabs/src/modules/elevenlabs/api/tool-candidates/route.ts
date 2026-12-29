import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { loadToolCandidates } from '../../lib/tool-candidates'
import { handleElevenLabsRouteError, resolveElevenLabsRouteContext } from '../../lib/route-context'
import { ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['elevenlabs.bindings.manage'] },
}

const toolCandidateSchema = z.object({
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  isMutation: z.boolean(),
  mutationAllowed: z.boolean(),
  writeActive: z.boolean(),
  effectiveMutationMode: z.enum(['deny', 'approval', 'direct']).nullable(),
  requiredFeatures: z.array(z.string()),
  timeoutMs: z.number(),
})

/** Tools exposed on the ai-assistant `external-runtime` channel, i.e. the tools a binding may allow. */
export async function GET(req: Request) {
  const gate = await resolveElevenLabsRouteContext(req, { requireIntegrationEnabled: false })
  if (!gate.ok) return gate.response
  try {
    const candidates = await loadToolCandidates({
      container: gate.ctx.container,
      tenantId: gate.ctx.scope.tenantId,
      organizationId: gate.ctx.scope.organizationId,
    })
    const writesEnabled = candidates.some((candidate) => candidate.writeActive)
    return NextResponse.json({
      ok: true,
      writesEnabled,
      items: candidates.map((candidate) => ({
        name: candidate.name,
        displayName: candidate.displayName,
        description: candidate.description,
        isMutation: candidate.isMutation,
        mutationAllowed: candidate.mutationAllowed,
        writeActive: candidate.writeActive,
        effectiveMutationMode: candidate.effectiveMutationMode,
        requiredFeatures: candidate.requiredFeatures,
        timeoutMs: candidate.timeoutMs,
      })),
    })
  } catch (error) {
    return handleElevenLabsRouteError(error, gate.ctx.translate, 'tool_candidates')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'List tools a binding may expose',
  methods: {
    GET: {
      summary: 'External-runtime tool candidates',
      responses: [
        {
          status: 200,
          description: 'Tool candidates',
          schema: z.object({ ok: z.literal(true), writesEnabled: z.boolean(), items: z.array(toolCandidateSchema) }),
        },
      ],
      errors: elevenLabsErrors,
    },
  },
}
