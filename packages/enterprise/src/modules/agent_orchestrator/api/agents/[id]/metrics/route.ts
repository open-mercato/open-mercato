import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../../lib/requestOrganization'
import { runWindow, agentMetricRollupMetricsSchema } from '../../../../data/validators'
import {
  ROLLUP_WINDOW_MS,
  readFreshRollupsByAgent,
  computeAgentMetrics,
} from '../../../../lib/metrics/metricRollupService'

/**
 * Per-agent quality metrics over a window — override rate, eval-pass rate,
 * latency and cost. Prefers a precomputed rollup row (F2) whose window matches
 * the request and is still fresh; otherwise falls back to a live compute over
 * this module's tables. The response is backward-compatible — `source` and
 * `computedAt` are the only additive fields.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.trace.view'] },
}

const errorSchema = z.object({ error: z.string() })

type RouteContext = { params: Promise<{ id: string }> }

export async function GET(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) {
    return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })
  }

  const { id: agentId } = await ctx.params
  const url = new URL(req.url)
  const window = runWindow.catch('30d').parse(url.searchParams.get('window') ?? '30d')
  const windowSpanMs = ROLLUP_WINDOW_MS[window]
  const since = new Date(Date.now() - windowSpanMs)

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId) {
    return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })
  }
  const em = (container.resolve('em') as EntityManager).fork()
  const scope = { tenantId: auth.tenantId, organizationId }

  const freshByAgent = await readFreshRollupsByAgent(em, scope, window, [agentId])
  const candidate = freshByAgent.get(agentId)
  if (candidate) {
    const parsed = agentMetricRollupMetricsSchema.safeParse(candidate.metrics)
    if (parsed.success && parsed.data.costMinorByCurrency !== undefined) {
      return NextResponse.json({
        agentId,
        window,
        since: candidate.windowStart.toISOString(),
        ...parsed.data,
        capped: false,
        source: 'rollup' as const,
        computedAt: candidate.computedAt.toISOString(),
      })
    }
  }

  const metrics = await computeAgentMetrics(em, scope, { agentId, since })
  return NextResponse.json({
    agentId,
    window,
    since: since.toISOString(),
    ...metrics,
    capped: false,
    source: 'live' as const,
    computedAt: new Date().toISOString(),
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Get per-agent quality metrics',
  methods: {
    GET: {
      summary: 'Override rate, eval-pass rate, latency and cost for an agent over a window',
      description:
        'Per-agent metrics over a window (24h|7d|30d|90d, default 30d). Prefers a precomputed rollup row when one matches the window and is fresh (source="rollup"); otherwise live-computes from this module\'s run + correction tables (source="live"). Gated by agent_orchestrator.trace.view.',
      responses: [{ status: 200, description: 'Per-agent metrics over the window' }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.trace.view', schema: errorSchema },
      ],
    },
  },
}
