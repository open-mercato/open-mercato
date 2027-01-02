import { reportErrorSafely } from '../../../../lib/report-error-safely'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
/**
 * Publish Workflow Definition Version
 *
 * POST /api/workflows/definitions/[id]/publish
 *
 * Mints a new frozen, published version of a workflow definition (snapshotting
 * its current data + IO port contract). Runs breaking-change detection against
 * callers of the workflow as a sub-workflow; when callers would break, the
 * caller must pass `acknowledgeBreakingChanges: true`. Emits
 * `workflows.definition.published`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  bindDefinitionTarget,
  workflowRouteAuth,
  type WorkflowRouteAuth,
  resolveWorkflowOrganizationId,
  isWorkflowUuid,
} from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { WorkflowDefinition } from '../../../../data/entities'
import type { WorkflowIoContract } from '../../../../data/validators'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { serializeWorkflowDefinition } from '../../serialize'
import { findSubWorkflowCallers } from '../../../../lib/caller-graph'
import { assertNoRecursiveSubWorkflow } from '../../../../lib/definition-mutation-validation'
import { PUBLISH_WORKFLOW_DEFINITION_COMMAND, type PublishDefinitionCommandInput } from '../../../../commands/definitions'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { collectAgentInvokeGrantWarnings } from '../../../../lib/agent-invoke-grant-warnings'

const logger = createLogger('workflows').child({ component: 'definition-publish-api' })

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.definitions.publish'],
}

const publishInputSchema = z.object({
  acknowledgeBreakingChanges: z.boolean().optional(),
})

interface RouteContext {
  params: Promise<{ id: string }>
}

export async function POST(request: NextRequest, context: RouteContext & WorkflowRouteAuth) {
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

    const body = request.body === null ? {} : await readJsonSafe(request)
    const parsed = publishInputSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: 'Validation failed', details: parsed.error.issues }, { status: 400 })
    }

    const guardResult = await runRouteMutationGuards({
      container,
      req: request,
      auth: { tenantId, organizationId, userId: auth.sub ?? '' },
      input: {
        resourceKind: 'workflows.definition',
        resourceId: params.id,
        operation: 'custom',
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    const source = await findOneWithDecryption(em, WorkflowDefinition, {
      id: params.id,
      tenantId,
      organizationId,
      deletedAt: null,
    }, undefined, { tenantId, organizationId })
    if (!source) {
      return NextResponse.json({ error: 'Workflow definition not found' }, { status: 404 })
    }

    await assertNoRecursiveSubWorkflow(source.definition, source.workflowId)

    // Breaking-change detection: diff this definition's published port contract
    // against every caller that invokes it as a sub-workflow.
    const ports: WorkflowIoContract = (source.definition as { io?: WorkflowIoContract })?.io || {}
    const breakingChanges = await findSubWorkflowCallers(em, {
      subWorkflowId: source.workflowId,
      tenantId,
      organizationId,
      ports,
    })

    if (breakingChanges.length > 0 && !parsed.data.acknowledgeBreakingChanges) {
      return NextResponse.json(
        {
          error: 'Publishing would break existing sub-workflow mappings',
          breakingChanges,
        },
        { status: 409 },
      )
    }

    const ctx: CommandRuntimeContext = {
      container,
      auth,
      organizationScope: scope,
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
      request,
      beforeTransactionalWrite: bindDefinitionTarget(params.id),
    }
    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result: published } = await commandBus.execute<PublishDefinitionCommandInput, WorkflowDefinition>(
      PUBLISH_WORKFLOW_DEFINITION_COMMAND,
      { input: { id: params.id, expectedUpdatedAt: source.updatedAt ?? null }, ctx },
    )

    await guardResult.runAfterSuccess(String(published.id))

    try {
      const eventBus = container.resolve('eventBus') as
        | { emitEvent(event: string, payload: unknown, options?: unknown): Promise<void> }
        | undefined
      if (eventBus && typeof eventBus.emitEvent === 'function') {
        await eventBus.emitEvent(
          'workflows.definition.published',
          {
            id: published.id,
            workflowId: published.workflowId,
            version: published.version,
            tenantId: published.tenantId,
            organizationId: published.organizationId,
            userId: auth.sub ?? null,
          },
          { tenantId: published.tenantId, organizationId: published.organizationId, persistent: true },
        )
      }
    } catch (eventError) {
      reportErrorSafely(eventError, { module: 'workflows', code: 'workflows.api.definitions_by_id_publish.event_failed' })
      logger.error('failed to emit workflows.definition.published event', {
        error: eventError instanceof Error ? eventError.message : String(eventError),
      })
    }

    const warnings = await collectAgentInvokeGrantWarnings(container, {
      definition: published.definition,
      grantedFeatures: published.grantedFeatures,
      scope: { tenantId: published.tenantId, organizationId: published.organizationId },
    })

    return NextResponse.json({
      data: serializeWorkflowDefinition(published),
      breakingChanges,
      message: 'Workflow definition published successfully',
      ...(warnings.length ? { warnings } : {}),
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    if (isUniqueViolation(error)) return NextResponse.json({ error: 'Workflow version already published' }, { status: 409 })
    logger.error('error publishing workflow definition', {
      error: error instanceof Error ? error.message : String(error),
    })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.definitions_by_id_publish.post' })
    return NextResponse.json({ error: 'Failed to publish workflow definition' }, { status: 500 })
  }
}

export const openApi = {
  methods: {
    POST: {
      summary: 'Publish a new workflow definition version',
      description:
        'Mints a frozen published version snapshotting the definition and its IO port contract. Returns affected sub-workflow callers; pass acknowledgeBreakingChanges=true to publish despite breaking changes. May return non-blocking `warnings` (e.g. `agent_invoke_not_covered` when the definition grant cannot invoke an INVOKE_AGENT step\'s agent).',
      tags: ['Workflows'],
      pathParams: z.object({ id: z.string().describe('Workflow definition id') }),
      requestBody: publishInputSchema,
      responses: [
        {
          status: 200,
          description: 'Published',
          example: {
            data: { id: '…', workflowId: 'verify-policy', version: 2, lifecycle: 'published' },
            breakingChanges: [],
            message: 'Workflow definition published successfully',
          },
        },
        {
          status: 409,
          description: 'Breaking changes not acknowledged',
          example: {
            error: 'Publishing would break existing sub-workflow mappings',
            breakingChanges: [{ workflowId: 'order-flow', version: 1, stepId: 'sub', brokenMappings: ['input:orderId'] }],
          },
        },
        {
          status: 403,
          description: 'The caller may not change what this workflow runs',
          example: {
            error: 'Only the original author can change this workflow’s execution without an authorized grant.',
            code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED',
          },
        },
        { status: 404, description: 'Not found', example: { error: 'Workflow definition not found' } },
      ],
    },
  },
}
