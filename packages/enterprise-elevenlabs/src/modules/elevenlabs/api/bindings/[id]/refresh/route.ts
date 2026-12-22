import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CacheStrategy } from '@open-mercato/cache'
import { elevenLabsRemoteCacheTag } from '../../../../lib/constants'
import { jsonError, readRouteParam, resolveElevenLabsRouteContext, runGuardedBindingCommand, type RouteParams } from '../../../../lib/route-context'
import type { RefreshResult } from '../../../../commands/provisioning'
import { driftReportSchema, ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../../../openapi'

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
  const outcome = await runGuardedBindingCommand<{ id: string }, RefreshResult>({
    ctx: gate.ctx,
    req,
    commandId: 'elevenlabs.binding.refresh_snapshot',
    input: { id },
    operation: 'refresh',
  })
  if (!outcome.ok) return outcome.response
  const cache = gate.ctx.container.resolve('cache') as CacheStrategy
  await cache.deleteByTags([elevenLabsRemoteCacheTag(gate.ctx.scope.tenantId)]).catch(() => undefined)
  return NextResponse.json({ ok: true, drift: outcome.result.drift })
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Refresh the ElevenLabs agent mirror of a binding',
  methods: {
    POST: {
      summary: 'Re-read the remote agent configuration and store it as the binding snapshot',
      responses: [
        { status: 200, description: 'Snapshot refreshed', schema: z.object({ ok: z.literal(true), drift: driftReportSchema }) },
      ],
      errors: elevenLabsErrors,
    },
  },
}
