import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { pricingDiscrepancyListQuerySchema } from '../../../data/validators'
import { listPricingDiscrepancies, pricingDiscrepancySchema } from '../../../lib/pricing/discrepancies'
import { agentOrchestratorTag } from '../../openapi'

/**
 * Meters where the two public price catalogs disagree by more than the sync
 * threshold. Global price data (not tenant data): the review state is shared.
 */

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const url = new URL(req.url)
  const parsed = pricingDiscrepancyListQuerySchema.safeParse(Object.fromEntries(url.searchParams))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid query', details: parsed.error.issues }, { status: 400 })
  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  return NextResponse.json(await listPricingDiscrepancies(em, parsed.data))
}

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Model price discrepancies',
  methods: {
    GET: {
      summary: 'List price discrepancies between LiteLLM and models.dev',
      description:
        'Standard-tier meters where the primary catalog (LiteLLM) and the cross-check (models.dev) differ by more than OM_AGENT_PRICING_DIFF_THRESHOLD percent, newest first. `openCount` is the number of unresolved rows regardless of the filter. Gated by agent_orchestrator.agents.view.',
      query: pricingDiscrepancyListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Discrepancies',
          schema: z.object({ items: z.array(pricingDiscrepancySchema), total: z.number(), openCount: z.number() }),
        },
        { status: 400, description: 'Invalid query' },
        { status: 401, description: 'Unauthorized' },
      ],
    },
  },
}
