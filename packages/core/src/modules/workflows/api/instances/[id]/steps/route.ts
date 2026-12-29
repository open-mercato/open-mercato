/**
 * Workflow Step Instances API (spec §8.3)
 *
 * Endpoint:
 * - GET /api/workflows/instances/[id]/steps - Per-step execution record
 *
 * `StepInstance` has always recorded `inputData`, `outputData`, `errorData`,
 * `enteredAt`, `exitedAt` and `retryCount`, but until this route no API or page
 * read any of it. The per-step I/O inspector and the run Gantt both need it, so
 * the read surface comes first.
 */

import { reportErrorSafely } from '../../../../lib/report-error-safely'
import { findAndCountWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { NextRequest, NextResponse } from 'next/server'
import { WORKFLOW_LIST_MAX_OFFSET, WORKFLOW_LIST_OFFSET_ERROR } from '../../../../data/pagination'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, isWorkflowUuid } from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { WorkflowInstance, StepInstance } from '../../../../data/entities'
import { workflowStepInstanceRowSchema, paginationSchema } from '../../../openapi'
import { stripDeferredEnvelope, summarizeDeferredEnvelope } from '../../../../lib/invoke-agent-deferred-envelope'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.instances.view'],
}

/**
 * Platform cap: no list surface pages above 100 rows. A run with more step
 * executions than this reports `pagination.hasMore` so the caller can page
 * rather than silently rendering a truncated timeline.
 */
export const STEP_INSTANCE_PAGE_SIZE_MAX = 100

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

function parsePositiveInt(raw: string | null, fallback: number): number {
  if (raw === null) return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return fallback
  return parsed
}

function toEpochMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null
  const ms = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * @deprecated Compatibility bridge for `GET /api/workflows/instances/[id]/steps`
 * while clients migrate off `executionTimeMs` to `enteredAt` / `exitedAt`.
 * Derived in-memory from `exitedAt - enteredAt` for `COMPLETED` steps (`null`
 * otherwise) without querying the lazy `step_instances.execution_time_ms`
 * column. earliest-removal=0.13.0
 */
function deriveDeprecatedExecutionTimeMs(step: StepInstance): number | null {
  if (step.status !== 'COMPLETED') return null
  const enteredMs = toEpochMs(step.enteredAt)
  const exitedMs = toEpochMs(step.exitedAt)
  if (enteredMs === null || exitedMs === null) return null
  const durationMs = Math.max(0, Math.round(exitedMs - enteredMs))
  return Number.isSafeInteger(durationMs) ? durationMs : null
}

/**
 * GET /api/workflows/instances/[id]/steps
 */
export async function GET(request: NextRequest, context: RouteContext & WorkflowRouteAuth): Promise<NextResponse> {
  try {
    const params = await context.params
    if (!isWorkflowUuid(params.id)) return NextResponse.json({ error: 'Invalid workflow ID' }, { status: 400 })
    const container = await createRequestContainer()
    const em = container.resolve('em')
    const auth = await workflowRouteAuth(request, context)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)

    if (!tenantId) {
      return NextResponse.json({ error: 'Missing tenant context' }, { status: 400 })
    }

    const instance = await findOneWithDecryption(em, WorkflowInstance, {
      deletedAt: null,
      id: params.id,
      tenantId,
      ...orgFilter.where,
    }, undefined, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })

    if (!instance) {
      return NextResponse.json({ error: 'Workflow instance not found' }, { status: 404 })
    }

    const { searchParams } = new URL(request.url)
    const requestedLimit = parsePositiveInt(searchParams.get('limit'), STEP_INSTANCE_PAGE_SIZE_MAX)
    const limit = Math.min(Math.max(requestedLimit, 1), STEP_INSTANCE_PAGE_SIZE_MAX)
    const offset = Math.max(parsePositiveInt(searchParams.get('offset'), 0), 0)
    if (offset > WORKFLOW_LIST_MAX_OFFSET) {
      return NextResponse.json({ error: WORKFLOW_LIST_OFFSET_ERROR }, { status: 400 })
    }

    // Ordered by when the step was entered so the Gantt and the overlay read the
    // run in execution order. `createdAt` is the tiebreaker because a step
    // instance is persisted before `enteredAt` is stamped on some paths, and
    // `id` comes last so steps sharing both timestamps page deterministically.
    const [steps, total] = await findAndCountWithDecryption(em, StepInstance, {
        workflowInstanceId: params.id,
        tenantId,
        ...orgFilter.where,
      }, {
        orderBy: [{ enteredAt: 'ASC' }, { createdAt: 'ASC' }, { id: 'ASC' }],
        limit,
        offset,
      }, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })

    // A step waiting for an external agent carries a server-only envelope (the
    // run's principal and subject) on `outputData`; only its state and run id
    // leave the server. `executionTimeMs` is bridged in-memory for 0.12.0
    // backwards compatibility (earliest-removal=0.13.0) without reading the
    // lazy `step_instances.execution_time_ms` column.
    const data = steps.map((step: StepInstance) => ({
      ...step,
      executionTimeMs: deriveDeprecatedExecutionTimeMs(step),
      outputData: stripDeferredEnvelope(step.outputData),
      deferredAgent: summarizeDeferredEnvelope(step.outputData),
    }))

    return NextResponse.json({
      data,
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + limit < total,
      },
    })
  } catch (error) {
    logger.error('Error getting workflow step instances', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.instances_by_id_steps.get' })
    return NextResponse.json({ error: 'Failed to get workflow step instances' }, { status: 500 })
  }
}

export const openApi = {
  methods: {
    GET: {
      summary: 'Get workflow instance step executions',
      description:
        'List the step executions recorded for a workflow instance, including per-step input, output, error payload, timestamps and attempt count. ' +
        'The response field `executionTimeMs` is deprecated (earliest-removal=0.13.0) and retained in 0.12.0 as a compatibility bridge derived in-memory from `exitedAt - enteredAt` for `COMPLETED` steps; derive duration from `enteredAt` and `exitedAt` instead.',
      tags: ['Workflows'],
      pathParams: z.object({
        id: z.string().uuid(),
      }),
      query: z.object({
        limit: z.number().int().positive().max(STEP_INSTANCE_PAGE_SIZE_MAX).default(STEP_INSTANCE_PAGE_SIZE_MAX).optional(),
        offset: z.number().int().min(0).max(WORKFLOW_LIST_MAX_OFFSET).default(0).optional(),
      }),
      responses: [
        {
          status: 400,
          description: 'Requested pagination offset exceeds 100000 (WORKFLOW_LIST_OFFSET_EXCEEDED).',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 200,
          description: 'List of step executions',
          schema: z.object({
            data: z.array(workflowStepInstanceRowSchema),
            pagination: paginationSchema,
          }),
        },
        {
          status: 401,
          description: 'Unauthorized',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 404,
          description: 'Workflow instance not found',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 500,
          description: 'Internal server error',
          schema: z.object({ error: z.string() }),
        },
      ],
    },
  },
}
