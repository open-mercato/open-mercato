import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { pricingHistoryQuerySchema } from '../../../data/validators'
import { listModelHistory } from '../../../lib/pricing/catalogService'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { agentOrchestratorTag } from '../../openapi'

/** Every price version of one model across sources, newest first, with full meter rules. */

type HandlerContext = { auth?: AuthContext | null }
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
}

export async function GET(req: Request, ctx: HandlerContext = {}) {
  const auth = ctx.auth ?? null
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const url = new URL(req.url)
  const parsed = pricingHistoryQuerySchema.safeParse(Object.fromEntries(url.searchParams))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid query', details: parsed.error.issues }, { status: 400 })
  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  const tenantId = auth.tenantId ?? null
  let organizationId: string | null = null
  if (tenantId) {
    try {
      organizationId = await resolveRequestOrganizationId({ req, auth, container })
    } catch (err) {
      if (isCrudHttpError(err)) {
        return crudHttpErrorResponse(err)
      }
      throw err
    }
  }
  const versions = await listModelHistory(em, tenantId, parsed.data.provider, parsed.data.model, organizationId)
  return NextResponse.json({ items: versions })
}

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Model price history',
  methods: {
    GET: {
      summary: 'List every price version of a model',
      description:
        'All price schedule versions of one provider/model visible to the tenant — its own overrides (including retired ones), synced catalog rows, the deployment env entry and the built-in snapshot — newest first, each with its meter rules. Gated by agent_orchestrator.agents.view.',
      query: pricingHistoryQuerySchema,
      responses: [{ status: 200, description: 'Versions', schema: z.object({ items: z.array(z.record(z.string(), z.unknown())) }) }],
      errors: [{ status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) }],
    },
  },
}
