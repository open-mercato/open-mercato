import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { AgentPricingDiscrepancy } from '../../../../data/entities'
import { pricingDiscrepancyUpdateSchema } from '../../../../data/validators'
import { pricingDiscrepancySchema, toDiscrepancyView } from '../../../../lib/pricing/discrepancies'
import { agentOrchestratorTag } from '../../../openapi'

/** Marks one discrepancy accepted (the primary price stands), dismissed, or open again. */

export const metadata = {
  PATCH: { requireAuth: true, requireFeatures: ['agent_orchestrator.pricing.manage'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })
const uuidSchema = z.string().uuid()

function resolverUserId(auth: { sub: string; userId?: string }): string | null {
  const candidate = auth.userId ?? auth.sub
  return uuidSchema.safeParse(candidate).success ? candidate : null
}

export async function PATCH(req: Request, context: { params: Promise<{ id: string }> | { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const params = paramsSchema.safeParse(await context.params)
  if (!params.success) return NextResponse.json({ error: 'Invalid id' }, { status: 400 })
  const body = pricingDiscrepancyUpdateSchema.safeParse(await readJsonSafe(req, null))
  if (!body.success) return NextResponse.json({ error: 'Invalid body', details: body.error.issues }, { status: 400 })
  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  const row = await findOneWithDecryption(em, AgentPricingDiscrepancy, { id: params.data.id }, undefined, { tenantId: null, organizationId: null })
  if (!row) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  try {
    enforceCommandOptimisticLock({
      resourceKind: 'agent_orchestrator.pricing_discrepancy',
      resourceId: row.id,
      current: row.updatedAt,
      expected: body.data.updatedAt ?? undefined,
      request: req,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }
  row.status = body.data.status
  row.resolvedBy = body.data.status === 'open' ? null : resolverUserId(auth)
  row.resolvedAt = body.data.status === 'open' ? null : new Date()
  await em.flush()
  return NextResponse.json({ item: toDiscrepancyView(row) })
}

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Review a model price discrepancy',
  methods: {
    PATCH: {
      summary: 'Set the review status of a price discrepancy',
      description:
        'Sets `status` to accepted, dismissed or open. Honors the optimistic-lock header (or `updatedAt` in the body) and returns 409 when the row changed meanwhile. Gated by agent_orchestrator.pricing.manage.',
      requestBody: { contentType: 'application/json', schema: pricingDiscrepancyUpdateSchema },
      responses: [
        { status: 200, description: 'Updated', schema: z.object({ item: pricingDiscrepancySchema }) },
        { status: 400, description: 'Invalid input' },
        { status: 401, description: 'Unauthorized' },
        { status: 404, description: 'Not found' },
        { status: 409, description: 'Changed by someone else meanwhile' },
      ],
    },
  },
}
