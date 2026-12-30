/**
 * Workflow Definition Context-Schema API (spec §3.1 context ledger)
 *
 * Endpoints:
 * - GET /api/workflows/definitions/[id]/context-schema - Per-step context ledger
 *
 * Serves the SERVER-computed context ledger for a workflow definition: for
 * every step, the entries describing what context paths are available when the
 * step runs, with type/presence/source metadata. Computed on the server
 * because only the server runtime has the full activity registry and command
 * registry (UPDATE_ENTITY output schemas resolve through
 * `resolveServerOutputContract`); the browser-side editor consumes this
 * response instead of resolving contracts locally.
 *
 * Supports the same id forms as the sibling definition GET: a DB UUID
 * (tenant/org-scoped), "code:<workflowId>" for code-based definitions, and the
 * synthetic codeWorkflowUuid(workflowId) fallback used by instances started
 * from unpersisted code definitions. `?stepId=<id>` narrows the response to a
 * single step and 404s when the step does not exist in the definition.
 */

import { reportErrorSafely } from '../../../../lib/report-error-safely'
import { NextRequest, NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/core'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId, isWorkflowUuid } from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { type WorkflowDefinitionData } from '../../../../data/entities'
import {
  computeDefinitionContextLedger,
  loadContextLedgerContracts,
  narrowLedgerToStep,
  resolveDefinitionForLedger,
} from '../../../../lib/definition-context-schema'
import type { AgentOutcomeContract } from '../../../../lib/activity-types'
import {
  workflowsTag,
  workflowErrorSchema,
  workflowContextSchemaResponseSchema,
} from '../../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.definitions.view'],
}

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

function respondWithLedger(
  definition: WorkflowDefinitionData,
  stepId: string | null,
  agentOutcomeContracts: ReadonlyMap<string, AgentOutcomeContract>,
) {
  const ledger = computeDefinitionContextLedger(definition, { agentOutcomeContracts })
  if (stepId === null) {
    return NextResponse.json({ steps: ledger.steps })
  }
  const stepView = narrowLedgerToStep(ledger, stepId)
  if (!stepView) {
    return NextResponse.json(
      { error: 'Step not found in workflow definition' },
      { status: 404 },
    )
  }
  return NextResponse.json({ steps: { [stepId]: stepView } })
}

/**
 * GET /api/workflows/definitions/[id]/context-schema
 *
 * Compute and return the per-step context ledger for a workflow definition.
 */
export async function GET(
  request: NextRequest,
  context: RouteContext & WorkflowRouteAuth,
) {
  try {
    const params = await context.params
    if (!isWorkflowUuid(params.id) && !params.id.startsWith('code:')) return NextResponse.json({ error: 'Invalid workflow ID' }, { status: 400 })
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const auth = await workflowRouteAuth(request, context)

    if (!auth || !auth.sub) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = await resolveWorkflowOrganizationId(scope, auth) ?? null

    if (!tenantId) {
      return NextResponse.json({ error: 'Missing tenant context' }, { status: 400 })
    }

    const rbacService = container.resolve('rbacService') as {
      userHasAllFeatures: (
        userId: string,
        features: string[],
        scope: { tenantId: string | null; organizationId: string | null },
      ) => Promise<boolean>
    }
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.definitions.view'],
      { tenantId, organizationId },
    )

    if (!hasPermission) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }

    const stepId = new URL(request.url).searchParams.get('stepId')

    const orgFilter = resolveOrganizationScopeFilter(scope, auth)
    const resolved = await resolveDefinitionForLedger(em, params.id, {
      tenantId,
      organizationWhere: orgFilter.where,
    })

    if (!resolved) {
      return NextResponse.json({ error: 'Workflow definition not found' }, { status: 404 })
    }

    const effectiveOrganizationId = resolved.organizationId ?? organizationId
    const agentOutcomeContracts = await loadContextLedgerContracts(
      container,
      effectiveOrganizationId ? { tenantId, organizationId: effectiveOrganizationId } : undefined,
    )

    return respondWithLedger(resolved.definition, stepId, agentOutcomeContracts)
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    logger.error('Error computing workflow context schema', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.definitions_by_id_context_schema.get' })
    return NextResponse.json(
      { error: 'Failed to compute workflow context schema' },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Workflow definition per-step context ledger',
  pathParams: z.object({
    id: z.string().describe('UUID for DB definitions, or "code:<workflowId>" for code-based definitions'),
  }),
  methods: {
    GET: {
      summary: 'Get the per-step context ledger',
      description: 'Computes what context paths are available at each step of the workflow definition, with type, presence (always/maybe), and producer source. Presence degrades to "maybe" at joins unless the entry arrives on every incoming route. Use ?stepId=<id> to narrow the response to one step.',
      query: z.object({
        stepId: z.string().optional().describe('Narrow the response to this step (404 when the step does not exist)'),
      }),
      responses: [
        {
          status: 200,
          description: 'Per-step context ledger',
          schema: workflowContextSchemaResponseSchema,
          example: {
            steps: {
              approve: {
                entries: [
                  {
                    path: 'orderId',
                    type: 'text',
                    presence: 'always',
                    source: { kind: 'contextSchema', label: 'contextSchema.input' },
                  },
                  {
                    path: 'discount',
                    type: 'number',
                    presence: 'maybe',
                    source: { kind: 'userTask', stepId: 'review', label: 'userTask:review' },
                  },
                ],
              },
            },
          },
        },
      ],
      errors: [
        { status: 400, description: 'Missing tenant context', schema: workflowErrorSchema },
        { status: 403, description: 'Insufficient permissions', schema: workflowErrorSchema },
        { status: 404, description: 'Workflow definition or requested step not found', schema: workflowErrorSchema },
      ],
    },
  },
}
