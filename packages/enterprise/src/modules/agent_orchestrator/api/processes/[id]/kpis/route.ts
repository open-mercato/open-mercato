import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ProcessDefinition } from '../../../../data/entities'
import { processKpiQuerySchema } from '../../../../data/validators'
import { createRunContentViewer } from '../../../../lib/access/runContentAccess'
import { computeProcessKpiSnapshot } from '../../../../lib/processes/kpis/snapshotService'
import { resolveRequestOrganizationId } from '../../../../lib/requestOrganization'
import { agentOrchestratorTag } from '../../../openapi'

/**
 * The analytic view of one process: its goal, each KPI against its target
 * (value, previous-window value, status, sparkline), value vs AI cost, and the
 * automatic "why" insights for KPIs at risk or off track. Computed on read
 * from the process's cases in the window. Correction reasons are free text
 * about what agent runs produced, so only holders of
 * `agent_orchestrator.trace.view_content` get them; others get the counts.
 */

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.processes.view'] },
}

type HandlerContext = { params?: Record<string, string | string[]>; auth?: AuthContext | null }

export async function GET(req: Request, ctx: HandlerContext = {}) {
  const auth = ctx.auth ?? null
  if (!auth?.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const rawId = ctx.params?.id
  const id = Array.isArray(rawId) ? rawId[0] : rawId
  if (!id || !z.string().uuid().safeParse(id).success) return NextResponse.json({ error: 'Process definition not found' }, { status: 404 })
  const parsed = processKpiQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid query', details: parsed.error.issues }, { status: 400 })

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId) return NextResponse.json({ error: 'An organization scope is required' }, { status: 400 })
  const em = (container.resolve('em') as EntityManager).fork()
  const definition = await findOneWithDecryption(
    em,
    ProcessDefinition,
    { id, tenantId: auth.tenantId, organizationId, deletedAt: null },
    undefined,
    { tenantId: auth.tenantId, organizationId },
  )
  if (!definition) return NextResponse.json({ error: 'Process definition not found' }, { status: 404 })

  const viewer = createRunContentViewer(container, auth, auth.tenantId)
  const snapshot = await computeProcessKpiSnapshot(
    em,
    { tenantId: auth.tenantId, organizationId },
    { id: definition.id, goal: definition.goal, kpis: definition.kpis, valueModel: definition.valueModel, milestones: definition.milestones },
    parsed.data.window,
    { correctionReasons: await viewer.holdsContentFeature(organizationId) },
  )
  return NextResponse.json(snapshot)
}

const kpiResultSchema = z.object({
  id: z.string(),
  indicator: z.string(),
  label: z.string().nullable(),
  unit: z.enum(['percent', 'duration_ms', 'micros', 'count', 'ratio']),
  direction: z.enum(['min', 'max']),
  statistic: z.string().nullable(),
  target: z.number(),
  warnAt: z.number(),
  value: z.number().nullable(),
  previousValue: z.number().nullable(),
  sampleSize: z.number(),
  status: z.enum(['on_track', 'at_risk', 'off_track', 'no_data']),
  series: z.array(z.object({ at: z.string(), value: z.number().nullable() })),
})

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Process KPI snapshot',
  methods: {
    GET: {
      summary: 'Goal, KPIs, value vs cost and automatic insights of a process',
      description:
        'Computes every KPI the process definition declares over its cases created in the window (7d, 30d or 90d), compares it with the previous window and its target, and derives deterministic insights — the case segment, agent, correction reasons, cost or duration outliers and SLA stages that explain a KPI at risk or off track. Gated by agent_orchestrator.processes.view; the correction reasons insight is included only for callers who also hold agent_orchestrator.trace.view_content.',
      query: processKpiQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Snapshot',
          schema: z.object({
            window: z.string(),
            from: z.string(),
            to: z.string(),
            computedAt: z.string(),
            goal: z.string().nullable(),
            valueModel: z.record(z.string(), z.unknown()).nullable(),
            kpis: z.array(kpiResultSchema),
            valueVsCost: z.record(z.string(), z.unknown()),
            insights: z.array(z.record(z.string(), z.unknown())),
            caseLabels: z.record(z.string(), z.string()),
            agents: z.array(z.record(z.string(), z.unknown())),
            truncated: z
              .boolean()
              .describe('True when a window held more than `caseCap` cases; the figures then cover the most recent `caseCap` cases.'),
            caseCap: z.number().int(),
          }),
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Not found', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
