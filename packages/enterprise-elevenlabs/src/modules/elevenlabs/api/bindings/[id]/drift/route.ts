import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CacheStrategy } from '@open-mercato/cache'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ElevenLabsAgentBinding } from '../../../../data/entities'
import { ELEVENLABS_REMOTE_CACHE_TTL_MS, elevenLabsRemoteCacheTag } from '../../../../lib/constants'
import { computeDrift, type DriftReport } from '../../../../lib/mirror'
import { isElevenLabsApiError, type RemoteAgent } from '../../../../lib/client'
import {
  handleElevenLabsRouteError,
  jsonError,
  readRouteParam,
  resolveElevenLabsRouteContext,
  type RouteParams,
} from '../../../../lib/route-context'
import { driftReportSchema, ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['elevenlabs.view'] },
}

/**
 * Compares the stored snapshot with the live agent (version id, else update time) and reports the
 * security posture. The live read is cached for 60s per binding so the list view stays cheap.
 */
export async function GET(req: Request, routeCtx: RouteParams) {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const { ctx } = gate
  const id = await readRouteParam(routeCtx, 'id')
  if (!id || !z.uuid().safeParse(id).success) {
    return jsonError(400, 'invalid_id', ctx.translate('elevenlabs.errors.invalidId', 'Invalid binding id.'))
  }
  const binding = await findOneWithDecryption(
    ctx.em,
    ElevenLabsAgentBinding,
    { id, tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId, deletedAt: null },
    undefined,
    ctx.scope,
  )
  if (!binding) return jsonError(404, 'not_found', ctx.translate('elevenlabs.errors.bindingNotFound', 'Binding not found'))

  const cache = ctx.container.resolve('cache') as CacheStrategy
  const cacheKey = `${ctx.scope.tenantId}:${ctx.scope.organizationId}:elevenlabs:drift:${binding.id}:${binding.updatedAt.getTime()}`
  const cached = (await cache.get(cacheKey).catch(() => null)) as DriftReport | null
  if (cached) return NextResponse.json({ ok: true, drift: cached, cached: true })

  try {
    const client = await ctx.clientFactory(ctx.scope)
    let agent: RemoteAgent | null = null
    try {
      agent = await client.getAgent(binding.remoteAgentId, { branchId: binding.remoteBranchId ?? null })
    } catch (error) {
      if (!isElevenLabsApiError(error) || error.code !== 'not_found') throw error
    }
    const drift = computeDrift(binding, agent)
    await cache
      .set(cacheKey, drift, { ttl: ELEVENLABS_REMOTE_CACHE_TTL_MS, tags: [elevenLabsRemoteCacheTag(ctx.scope.tenantId)] })
      .catch(() => undefined)
    return NextResponse.json({ ok: true, drift, cached: false })
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'drift')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Detect drift between the binding snapshot and the live ElevenLabs agent',
  methods: {
    GET: {
      summary: 'Drift and security posture of a binding (cached 60s)',
      responses: [
        {
          status: 200,
          description: 'Drift report',
          schema: z.object({ ok: z.literal(true), drift: driftReportSchema, cached: z.boolean() }),
        },
      ],
      errors: elevenLabsErrors,
    },
  },
}
