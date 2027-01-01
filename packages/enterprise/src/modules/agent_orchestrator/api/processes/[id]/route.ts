import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { wrap } from '@mikro-orm/core'
import { ProcessDefinition } from '../../../data/entities'
import { attachWorkflowFacts } from '../route'

/**
 * Process-definition detail for the edit form and detail page: the row, including
 * `updatedAt` for the optimistic-lock header, the bound `workflowId`, the declared
 * `triggers` list and the milestone vocabulary. Org-scoped — cross-org ids 404,
 * never the row.
 *
 * `singleAgent` and `grantedFeatures` are NOT stored on the definition: execution
 * identity and the agent config are properties of the bound WORKFLOW definition.
 * They are read back from it with the same `attachWorkflowFacts` the list uses, so
 * a detail-page save round-trips them instead of failing validation or clearing
 * the grant.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.processes.view'] },
}

const errorSchema = z.object({ error: z.string() })

type RouteContext = { params: Promise<{ id: string }> }

export async function GET(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Process definition not found' }, { status: 404 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId && !isSuperAdminAuth(auth)) {
    return organizationScopeRequiredResponse()
  }
  const scope = organizationId
    ? { tenantId: auth.tenantId, organizationId }
    : { tenantId: auth.tenantId }
  const decryptionScope = { tenantId: auth.tenantId, organizationId }
  const em = (container.resolve('em') as EntityManager).fork()

  const definition = await findOneWithDecryption(
    em,
    ProcessDefinition,
    { id, ...scope, deletedAt: null },
    undefined,
    decryptionScope,
  )
  if (!definition) return NextResponse.json({ error: 'Process definition not found' }, { status: 404 })

  const workflowFacts: Record<string, unknown> = {
    workflow_id: definition.workflowId,
    workflow_mode: definition.workflowMode,
  }
  await attachWorkflowFacts(
    container,
    em,
    { tenantId: definition.tenantId, organizationId: definition.organizationId },
    [workflowFacts],
  )

  return NextResponse.json({
    definition: {
      ...wrap(definition).toObject(),
      workflowMode: workflowFacts.workflow_mode,
      singleAgent: workflowFacts.single_agent,
      grantedFeatures: workflowFacts.granted_features,
    },
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Get process definition detail',
  methods: {
    GET: {
      summary: 'Get a process definition with its declared triggers',
      description:
        'Returns the process definition including updatedAt for optimistic locking, the bound workflowId, the declared triggers list (schedule / event / manual), the milestone vocabulary, and singleAgent / grantedFeatures read back from the bound workflow. Org-scoped; gated by agent_orchestrator.processes.view.',
      responses: [{ status: 200, description: 'Process definition detail' }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.processes.view', schema: errorSchema },
        { status: 404, description: 'Unknown process definition id', schema: errorSchema },
      ],
    },
  },
}
