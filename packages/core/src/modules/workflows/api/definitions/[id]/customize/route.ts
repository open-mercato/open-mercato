/**
 * Customize Code-Based Workflow Definition
 *
 * POST /api/workflows/definitions/[id]/customize
 *
 * Creates a DB override row for a code-based workflow definition, seeded from
 * the current code registry values. The id param must be of the form
 * "code:<workflowId>".
 */

import { reportErrorSafely } from '../../../../lib/report-error-safely'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { bindDefinitionTarget, workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId } from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { WorkflowDefinition } from '../../../../data/entities'
import { UPDATE_WORKFLOW_DEFINITION_COMMAND, type UpdateDefinitionCommandInput } from '../../../../commands/definitions'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { serializeWorkflowDefinition } from '../../serialize'
import { workflowDefinitionMutationResponseSchema, workflowErrorSchema } from '../../../openapi'
import { getCodeWorkflow } from '../../../../lib/code-registry'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.definitions.edit'],
}

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

export async function POST(request: NextRequest, context: RouteContext & WorkflowRouteAuth) {
  try {
    const params = await context.params
    const container = await createRequestContainer()
    const auth = await workflowRouteAuth(request, context)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = await resolveWorkflowOrganizationId(scope, auth)
    if (!tenantId || !organizationId) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
    }

    if (!params.id.startsWith('code:')) {
      return NextResponse.json(
        { error: 'Customize is only supported for code-based workflow definitions' },
        { status: 400 },
      )
    }

    if (!getCodeWorkflow(params.id.slice('code:'.length))) {
      return NextResponse.json({ error: 'Workflow definition not found' }, { status: 404 })
    }

    const guardResult = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        tenantId: tenantId ?? '',
        organizationId: organizationId ?? null,
        userId: auth.sub ?? '',
      },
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
    const { result: saved } = await commandBus.execute<UpdateDefinitionCommandInput, WorkflowDefinition>(
      UPDATE_WORKFLOW_DEFINITION_COMMAND,
      { input: { id: params.id, changes: {} }, ctx },
    )

    await guardResult.runAfterSuccess(String(saved.id))

    try {
      const eventBus = container.resolve('eventBus') as
        | { emitEvent(event: string, payload: unknown, options?: unknown): Promise<void> }
        | undefined
      if (eventBus && typeof eventBus.emitEvent === 'function') {
        await eventBus.emitEvent(
          'workflows.definition.customized',
          {
            id: saved.id,
            workflowId: saved.workflowId,
            codeWorkflowId: saved.codeWorkflowId ?? null,
            tenantId: saved.tenantId,
            organizationId: saved.organizationId,
            userId: auth.sub ?? null,
          },
          { tenantId: saved.tenantId, organizationId: saved.organizationId, persistent: true },
        )
      }
    } catch (eventError) {
      reportErrorSafely(eventError, { module: 'workflows', code: 'workflows.api.definitions_by_id_customize.event_failed' })
      logger.error('Failed to emit workflows.definition.customized event', { err: eventError })
    }

    return NextResponse.json({
      data: serializeWorkflowDefinition(saved),
      message: 'Workflow definition customized successfully',
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    logger.error('Error customizing workflow definition', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.definitions_by_id_customize.post' })
    return NextResponse.json({ error: 'Failed to customize workflow definition' }, { status: 500 })
  }
}

export const openApi = {
  methods: {
    POST: {
      summary: 'Customize code-based workflow definition',
      description: 'Creates a DB override for a code-based workflow definition, seeded from the current code registry values. The id param must be of the form "code:<workflowId>".',
      tags: ['Workflows'],
      pathParams: z.object({
        id: z.string().describe('Must be of the form "code:<workflowId>"'),
      }),
      responses: [
        {
          status: 200,
          description: 'Workflow definition customized successfully',
          schema: workflowDefinitionMutationResponseSchema,
          example: {
            data: {
              id: '123e4567-e89b-12d3-a456-426614174000',
              workflowId: 'workflows.simple-approval',
              workflowName: 'Simple Approval Workflow',
              source: 'code_override',
            },
            message: 'Workflow definition customized successfully',
          },
        },
        {
          status: 400,
          description: 'Not a code-based id',
          schema: workflowErrorSchema,
          example: { error: 'Customize is only supported for code-based workflow definitions' },
        },
        {
          status: 404,
          description: 'Code workflow not found',
          schema: workflowErrorSchema,
          example: { error: 'Workflow definition not found' },
        },
        {
          status: 409,
          description: 'The workflow version is unavailable for customization',
          schema: workflowErrorSchema,
        },
      ],
    },
  },
}
