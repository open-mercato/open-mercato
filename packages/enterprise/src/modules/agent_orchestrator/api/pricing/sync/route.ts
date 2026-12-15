import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readPricingSyncConfig } from '../../../lib/pricing/syncService'
import { AGENT_ORCHESTRATOR_PRICING_SYNC_QUEUE, getAgentOrchestratorQueue } from '../../../lib/queue'
import { agentOrchestratorTag } from '../../openapi'

/**
 * Queues the global price-catalog sync on demand. The sync itself runs in the
 * pricing-sync worker, never inline in the request; repeated clicks coalesce
 * into the outstanding job.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.pricing.manage'] },
}

const PRICING_SYNC_COALESCE_KEY = 'pricing-sync:global'

type HandlerContext = { params?: Record<string, string | string[]>; auth?: AuthContext | null }

export async function POST(_req: Request, ctx?: HandlerContext) {
  if (!ctx?.auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!readPricingSyncConfig().enabled) return NextResponse.json({ queued: false, skipped: true })
  await getAgentOrchestratorQueue(AGENT_ORCHESTRATOR_PRICING_SYNC_QUEUE).enqueue(
    {},
    { coalesce: { key: PRICING_SYNC_COALESCE_KEY }, jobType: 'pricing-sync' },
  )
  return NextResponse.json({ queued: true, skipped: false }, { status: 202 })
}

const resultSchema = z.object({ queued: z.boolean(), skipped: z.boolean() })

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Sync model prices now',
  methods: {
    POST: {
      summary: 'Queue a sync of the model price catalog from LiteLLM and models.dev',
      description:
        'Enqueues one global price-catalog sync job (the same job the daily schedule runs) and returns 202 immediately. Repeated requests coalesce into the outstanding job. Returns `{ queued: false, skipped: true }` when OM_AGENT_PRICING_SYNC=off. Gated by agent_orchestrator.pricing.manage.',
      responses: [
        { status: 202, description: 'Sync queued', schema: resultSchema },
        { status: 200, description: 'Sync switched off for this deployment', schema: resultSchema },
        { status: 401, description: 'Unauthorized' },
      ],
    },
  },
}
