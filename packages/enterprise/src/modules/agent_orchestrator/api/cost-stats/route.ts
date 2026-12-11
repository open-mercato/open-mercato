import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../lib/requestOrganization'
import { costStatsQuerySchema } from '../../data/validators'
import { computeCostStats } from '../../lib/costs/costStats'
import { agentOrchestratorTag } from '../openapi'

type HandlerContext = { auth?: AuthContext | null }
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
}

export async function GET(req: Request, ctx: HandlerContext = {}) {
  const auth = ctx.auth ?? null
  if (!auth?.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const url = new URL(req.url)
  const parsed = costStatsQuerySchema.safeParse(Object.fromEntries(url.searchParams))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid query', details: parsed.error.issues }, { status: 400 })
  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId) return NextResponse.json({ error: 'Organization context required' }, { status: 400 })
  const em = (container.resolve('em') as EntityManager).fork()
  const stats = await computeCostStats(em, { tenantId: auth.tenantId, organizationId }, parsed.data)
  return NextResponse.json(stats)
}

const costRowSchema = z.object({
  key: z.string(),
  label: z.string().nullable(),
  runs: z.number(),
  pricedRuns: z.number(),
  unpricedRuns: z.number(),
  totalMicros: z.number(),
  avgMicros: z.number().nullable(),
  p50Micros: z.number().nullable(),
  p95Micros: z.number().nullable(),
  p99Micros: z.number().nullable(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  proposals: z.number(),
  costPerProposalMicros: z.number().nullable(),
  cases: z.number(),
  costPerCaseMicros: z.number().nullable(),
})

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Agent cost statistics',
  methods: {
    GET: {
      summary: 'Exact AI cost per agent, process, model or day',
      description:
        'Totals, average and p50/p95/p99 cost per run over a 7/30/90-day window (plus the previous window for comparison), grouped by agent, process definition, model or day. Costs are micro-units of USD; runs without a price are counted as unpriced. Org-scoped; gated by agent_orchestrator.agents.view.',
      query: costStatsQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Cost statistics',
          schema: z.object({
            window: z.string(),
            from: z.string(),
            to: z.string(),
            groupBy: z.string(),
            currency: z.string(),
            totals: costRowSchema,
            previousTotals: costRowSchema,
            groups: z.array(costRowSchema),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid query or missing organization', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
