import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { pricingDiscrepancyUpdateSchema } from '../../../../data/validators'
import { pricingDiscrepancySchema, reviewPricingDiscrepancy } from '../../../../lib/pricing/discrepancies'
import { resolveRequestOrganizationId } from '../../../../lib/requestOrganization'
import { agentOrchestratorTag } from '../../../openapi'

/**
 * Records the caller organization's review of one discrepancy: accepted (the
 * primary price stands), dismissed, or open again (the review is removed and
 * the global status shows). The global discrepancy row is owned by the sync and
 * never written here, so one tenant's review never changes another's queue.
 */

export const metadata = {
  PATCH: { requireAuth: true, requireFeatures: ['agent_orchestrator.pricing.manage'] },
}

type HandlerContext = { params?: Record<string, string | string[]>; auth?: AuthContext | null }

const paramsSchema = z.object({ id: z.string().uuid() })
const uuidSchema = z.string().uuid()

function resolverUserId(auth: AuthContext): string | null {
  if (!auth) return null
  const candidate = auth.userId ?? auth.sub
  return uuidSchema.safeParse(candidate).success ? candidate : null
}

export async function PATCH(req: Request, ctx?: HandlerContext) {
  const auth = ctx?.auth
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) return NextResponse.json({ error: 'A tenant scope is required' }, { status: 400 })
  const rawId = ctx?.params?.id
  const params = paramsSchema.safeParse({ id: Array.isArray(rawId) ? rawId[0] : rawId })
  if (!params.success) return NextResponse.json({ error: 'Invalid id' }, { status: 400 })
  const body = pricingDiscrepancyUpdateSchema.safeParse(await readJsonSafe(req, null))
  if (!body.success) return NextResponse.json({ error: 'Invalid body', details: body.error.issues }, { status: 400 })
  const container = await createRequestContainer()
  try {
    const organizationId = await resolveRequestOrganizationId({ req, auth, container })
    if (!organizationId) return NextResponse.json({ error: 'An organization scope is required' }, { status: 400 })
    const em = (container.resolve('em') as EntityManager).fork()
    const item = await reviewPricingDiscrepancy(em, {
      scope: { tenantId: auth.tenantId, organizationId },
      discrepancyId: params.data.id,
      status: body.data.status,
      userId: resolverUserId(auth),
      expectedUpdatedAt: body.data.updatedAt ?? null,
      request: req,
    })
    if (!item) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    return NextResponse.json({ item })
  } catch (err) {
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
    throw err
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Review a model price discrepancy',
  methods: {
    PATCH: {
      summary: 'Set the caller organization’s review status of a price discrepancy',
      description:
        'Sets the organization’s own review to accepted or dismissed, or removes it with `open` (the global status then shows again). Other tenants and organizations are unaffected; the global row stays owned by the price sync. Honors the optimistic-lock header (or `updatedAt` in the body) against the review’s `updatedAt` (the discrepancy’s when no review exists yet) and returns 409 when it changed meanwhile. Requires a tenant and organization scope. Gated by agent_orchestrator.pricing.manage.',
      requestBody: { contentType: 'application/json', schema: pricingDiscrepancyUpdateSchema },
      responses: [{ status: 200, description: 'Updated (merged view)', schema: z.object({ item: pricingDiscrepancySchema }) }],
      errors: [
        { status: 400, description: 'Invalid input or missing scope', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Organization not accessible' },
        { status: 404, description: 'Not found', schema: errorSchema },
        { status: 409, description: 'Changed by someone else meanwhile' },
      ],
    },
  },
}
