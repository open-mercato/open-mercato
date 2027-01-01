import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { pricingDiscrepancyListQuerySchema } from '../../../data/validators'
import { listPricingDiscrepancies, pricingDiscrepancySchema } from '../../../lib/pricing/discrepancies'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { agentOrchestratorTag } from '../../openapi'

/**
 * Meters where the two public price catalogs disagree by more than the sync
 * threshold. The rows are global price data; the review state is per
 * organization and merged in, so each tenant sees its own effective status.
 */

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
}

type HandlerContext = { params?: Record<string, string | string[]>; auth?: AuthContext | null }

export async function GET(req: Request, ctx?: HandlerContext) {
  const auth = ctx?.auth
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) return NextResponse.json({ error: 'A tenant scope is required' }, { status: 400 })
  const url = new URL(req.url)
  const parsed = pricingDiscrepancyListQuerySchema.safeParse(Object.fromEntries(url.searchParams))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid query', details: parsed.error.issues }, { status: 400 })
  const container = await createRequestContainer()
  let organizationId: string | null
  try {
    organizationId = await resolveRequestOrganizationId({ req, auth, container })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return crudHttpErrorResponse(err)
    }
    throw err
  }
  if (!organizationId) return NextResponse.json({ error: 'An organization scope is required' }, { status: 400 })
  const em = (container.resolve('em') as EntityManager).fork()
  return NextResponse.json(await listPricingDiscrepancies(em, { tenantId: auth.tenantId, organizationId }, parsed.data))
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Model price discrepancies',
  methods: {
    GET: {
      summary: 'List price discrepancies between LiteLLM and models.dev',
      description:
        'Standard-tier meters where the primary catalog (LiteLLM) and the cross-check (models.dev) differ by more than OM_AGENT_PRICING_DIFF_THRESHOLD percent, newest first. `status` is the effective status for the caller’s organization: its own review (accepted/dismissed) when one exists, else the global status the sync maintains (open/outdated); `globalStatus` is always the global one. The `status` filter applies to the effective status. `openCount` is the number of effectively open rows regardless of the filter. Requires a tenant and organization scope. Gated by agent_orchestrator.agents.view.',
      query: pricingDiscrepancyListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Discrepancies',
          schema: z.object({ items: z.array(pricingDiscrepancySchema), total: z.number(), openCount: z.number() }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid query or missing scope', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Organization not accessible' },
      ],
    },
  },
}
