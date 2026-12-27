<<<<<<< HEAD
=======
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId, isWorkflowUuid } from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { updateWorkflowContextScoped } from '../../../../lib/workflow-executor'
import { wakeConditionWaiters } from '../../../../lib/condition-handler'
import {
  workflowsTag,
  workflowUuidPathSchema,
  workflowErrorSchema,
  updateInstanceContextRequestSchema,
  updateInstanceContextResponseSchema,
} from '../../../openapi'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.instances.update_context'],
}

const CONTEXT_RESOURCE_KIND = 'workflows.instance'

const updateContextSchema = z.object({
  context: z.record(z.string(), z.any()),
})

interface RouteContext {
  params: Promise<{ id: string }>
}

/**
 * PATCH /api/workflows/instances/[id]/context
 *
 * Merge a partial context patch into a running instance and wake any
 * WAIT_FOR_CONDITION waiters whose predicate now holds. This is the
 * event-driven fast path; the per-waiter poll job remains the durability
 * backstop, so a missed call here only costs latency, never correctness.
 */
export async function PATCH(request: NextRequest, context: RouteContext & WorkflowRouteAuth) {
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
    const organizationId = await resolveWorkflowOrganizationId(scope, auth)

    if (!tenantId || !organizationId) {
      return NextResponse.json({ error: 'Missing tenant or organization context' }, { status: 400 })
    }

    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.instances.update_context'],
      { tenantId, organizationId }
    )
    if (!hasPermission) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }

    const body = await readJsonSafe(request)
    const input = updateContextSchema.parse(body)

    const guardResult = await runRouteMutationGuards({
      container,
      req: request,
      auth: { tenantId, organizationId, userId: auth.sub, organizationScope: scope },
      input: {
        resourceKind: CONTEXT_RESOURCE_KIND,
        resourceId: params.id,
        operation: 'update',
        mutationPayload: input,
      },
    })
    if (!guardResult.ok) return guardResult.response
    const guarded = updateContextSchema.parse(guardResult.modifiedPayload ?? input)

    const instance = await updateWorkflowContextScoped(em, {
      instanceId: params.id,
      tenantId,
      organizationId,
      updates: guarded.context,
      // The optimistic-lock compare must run against the freshly loaded row and
      // BEFORE the merge is flushed, so the scoped helper takes it as a hook.
      assertVersion: (current: Date | null | undefined) =>
        enforceCommandOptimisticLockWithGuards(container, {
          resourceKind: CONTEXT_RESOURCE_KIND,
          resourceId: params.id,
          current,
          request,
        }),
    })

    const { woken } = await wakeConditionWaiters(em, container, {
      instanceId: instance.id,
      tenantId,
      organizationId,
      userId: auth.sub,
    })

    await guardResult.runAfterSuccess()

    return NextResponse.json({ ok: true, instanceId: instance.id, woken })
  } catch (error: any) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }

    if (error?.name === 'ZodError') {
      return NextResponse.json(
        { error: 'Invalid request body', details: error.issues },
        { status: 400 }
      )
    }

    if (error?.code === 'RESERVED_CONTEXT_KEY') {
      return NextResponse.json(
        { error: error.message, details: error.details },
        { status: 400 }
      )
    }
    if (error?.code === 'INSTANCE_NOT_FOUND') {
      return NextResponse.json({ error: error.message }, { status: 404 })
    }
    if (error?.code === 'INSTANCE_NOT_UPDATABLE') {
      return NextResponse.json({ error: error.message }, { status: 409 })
    }

    logger.error('Workflow context patch failed', { component: 'instance-context', err: error })

    return NextResponse.json(
      { error: error?.message || 'Failed to update workflow context' },
      { status: 500 }
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Patch workflow instance context',
  methods: {
    PATCH: {
      pathParams: workflowUuidPathSchema,
      summary: 'Merge a context patch and wake condition waiters',
      description:
        'Shallow-merges a partial context patch into a RUNNING/PAUSED/FORKED workflow instance, then re-evaluates every WAIT_FOR_CONDITION waiter in that instance and resumes the ones whose predicate now holds. Reserved engine keys are rejected. Requires the workflows.instances.update_context feature.',
      requestBody: {
        contentType: 'application/json',
        schema: updateInstanceContextRequestSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Context merged; woken lists the resumed step ids',
          schema: updateInstanceContextResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid body or reserved context key', schema: workflowErrorSchema },
        { status: 401, description: 'Unauthorized', schema: workflowErrorSchema },
        { status: 403, description: 'Insufficient permissions', schema: workflowErrorSchema },
        { status: 404, description: 'Instance not found in the caller scope', schema: workflowErrorSchema },
        { status: 409, description: 'Instance not updatable or stale version', schema: workflowErrorSchema },
        { status: 500, description: 'Internal server error', schema: workflowErrorSchema },
      ],
    },
  },
}
