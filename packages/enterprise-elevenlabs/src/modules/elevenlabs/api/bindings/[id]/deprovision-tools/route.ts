import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { jsonError, readRouteParam, resolveElevenLabsRouteContext, runGuardedBindingCommand, type RouteParams } from '../../../../lib/route-context'
import type { DeprovisionResult } from '../../../../commands/provisioning'
import { ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['elevenlabs.bindings.manage'] },
}

export async function POST(req: Request, routeCtx: RouteParams) {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const id = await readRouteParam(routeCtx, 'id')
  if (!id || !z.uuid().safeParse(id).success) {
    return jsonError(400, 'invalid_id', gate.ctx.translate('elevenlabs.errors.invalidId', 'Invalid binding id.'))
  }
  const outcome = await runGuardedBindingCommand<{ id: string }, DeprovisionResult>({
    ctx: gate.ctx,
    req,
    commandId: 'elevenlabs.binding.deprovision_tools',
    input: { id },
    operation: 'deprovision',
  })
  if (!outcome.ok) return outcome.response
  return NextResponse.json({ ok: true, ...outcome.result })
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Remove Open Mercato tools from the bound ElevenLabs agent',
  methods: {
    POST: {
      summary: 'Detach OM tools and the OM post-call webhook from the agent and delete the OM tools',
      description: 'Also retries deletions left pending by earlier runs; deletions that fail again are returned in `failedRemovals` and kept on the binding. Honours `x-om-ext-optimistic-lock-expected-updated-at` (stale: 409 `optimistic_lock_conflict`); a run already holding the binding answers 409 `provisioning_in_progress`.',
      responses: [
        {
          status: 200,
          description: 'Tools removed',
          schema: z.object({
            ok: z.literal(true),
            bindingId: z.uuid(),
            removedToolIds: z.array(z.string()),
            failedRemovals: z.array(z.string()),
          }),
        },
      ],
      errors: elevenLabsErrors,
    },
  },
}
