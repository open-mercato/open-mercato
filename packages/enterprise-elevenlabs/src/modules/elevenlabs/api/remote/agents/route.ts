import { NextResponse } from 'next/server'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CacheStrategy } from '@open-mercato/cache'
import { remoteAgentsQuerySchema } from '../../../data/validators'
import { ELEVENLABS_REMOTE_CACHE_TTL_MS, elevenLabsRemoteCacheTag } from '../../../lib/constants'
import { handleElevenLabsRouteError, jsonError, resolveElevenLabsRouteContext } from '../../../lib/route-context'
import { ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['elevenlabs.bindings.manage'] },
}

const remoteAgentItemSchema = z.object({
  agentId: z.string(),
  name: z.string().nullable(),
  tags: z.array(z.string()),
  createdAt: z.string().nullable(),
  lastCallAt: z.string().nullable(),
})

type RemoteAgentItem = z.infer<typeof remoteAgentItemSchema>

type RemoteAgentPage = { items: RemoteAgentItem[]; nextCursor: string | null; hasMore: boolean }

function unixToIso(value: number | null | undefined): string | null {
  return typeof value === 'number' && value > 0 ? new Date(value * 1000).toISOString() : null
}

/** Remote agent picker for the Connect-agent wizard. Cached 60s per tenant + query. */
export async function GET(req: Request) {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const { ctx } = gate
  const url = new URL(req.url)
  const parsed = remoteAgentsQuerySchema.safeParse({
    search: url.searchParams.get('search') ?? undefined,
    cursor: url.searchParams.get('cursor') ?? undefined,
  })
  if (!parsed.success) return jsonError(400, 'invalid_query', ctx.translate('elevenlabs.errors.invalidQuery', 'Invalid query parameters.'))

  const cache = ctx.container.resolve('cache') as CacheStrategy
  const queryHash = createHash('sha256')
    .update(`${ctx.scope.organizationId}|${parsed.data.search ?? ''}|${parsed.data.cursor ?? ''}`)
    .digest('hex')
    .slice(0, 32)
  const cacheKey = `${ctx.scope.tenantId}:elevenlabs:remote-agents:${queryHash}`
  const cached = (await cache.get(cacheKey).catch(() => null)) as RemoteAgentPage | null
  if (cached) return NextResponse.json({ ok: true, ...cached })

  try {
    const client = await ctx.clientFactory(ctx.scope)
    const result = await client.listAgents({ search: parsed.data.search, cursor: parsed.data.cursor, pageSize: 30 })
    const page: RemoteAgentPage = {
      items: result.agents
        .filter((agent) => agent.archived !== true)
        .map((agent) => ({
          agentId: agent.agent_id,
          name: agent.name ?? null,
          tags: agent.tags ?? [],
          createdAt: unixToIso(agent.created_at_unix_secs),
          lastCallAt: unixToIso(agent.last_call_time_unix_secs),
        })),
      nextCursor: result.nextCursor,
      hasMore: result.hasMore,
    }
    await cache
      .set(cacheKey, page, { ttl: ELEVENLABS_REMOTE_CACHE_TTL_MS, tags: [elevenLabsRemoteCacheTag(ctx.scope.tenantId)] })
      .catch(() => undefined)
    return NextResponse.json({ ok: true, ...page })
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'remote_agents_list')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'List agents in the connected ElevenLabs workspace',
  methods: {
    GET: {
      summary: 'Remote agent picker (cached 60s)',
      query: remoteAgentsQuerySchema,
      responses: [
        {
          status: 200,
          description: 'One page of remote agents',
          schema: z.object({
            ok: z.literal(true),
            items: z.array(remoteAgentItemSchema),
            nextCursor: z.string().nullable(),
            hasMore: z.boolean(),
          }),
        },
      ],
      errors: elevenLabsErrors,
    },
  },
}
