import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { syncPriceCatalog } from '../../../lib/pricing/syncService'
import { agentOrchestratorTag } from '../../openapi'

/** Runs the daily price-catalog sync on demand. Global and idempotent: an unchanged catalog inserts nothing. */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.pricing.manage'] },
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  const result = await syncPriceCatalog(em)
  return NextResponse.json({
    ...result,
    sources: result.sources.map((source) => ({ ...source, error: source.error ? 'unavailable' : null })),
  })
}

const sourceSchema = z.object({
  source: z.enum(['litellm', 'models_dev']),
  url: z.string(),
  fetched: z.number(),
  inserted: z.number(),
  error: z.string().nullable(),
})

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Sync model prices now',
  methods: {
    POST: {
      summary: 'Sync the model price catalog from LiteLLM and models.dev',
      description:
        'Fetches both public catalogs, inserts a new global price version only for models whose rules changed, and records meters where the two sources disagree beyond the threshold. A source that cannot be reached keeps its last rows and reports `error: "unavailable"`. Returns `skipped: true` when OM_AGENT_PRICING_SYNC=off. Gated by agent_orchestrator.pricing.manage.',
      responses: [
        {
          status: 200,
          description: 'Sync summary',
          schema: z.object({
            skipped: z.boolean(),
            startedAt: z.string(),
            sources: z.array(sourceSchema),
            compared: z.number(),
            discrepanciesOpened: z.number(),
            discrepanciesOutdated: z.number(),
          }),
        },
        { status: 401, description: 'Unauthorized' },
      ],
    },
  },
}
