/**
 * Reset Customized Workflow Definition to Code
 *
 * POST /api/workflows/definitions/[id]/reset-to-code
 *
 * Deletes the DB override row for a code-based workflow definition,
 * reverting it back to the original code registry version.
 */

import { reportErrorSafely } from '../../../../lib/report-error-safely'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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
import { RESET_WORKFLOW_DEFINITION_COMMAND, type DefinitionTarget } from '../../../../commands/definitions'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { serializeCodeWorkflowDefinition } from '../../serialize'
import { workflowDefinitionResetResponseSchema, workflowErrorSchema } from '../../../openapi'
import { getCodeWorkflow } from '../../../../lib/code-registry'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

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

/**
 * POST /api/workflows/definitions/[id]/reset-to-code
 *
 * Reset a customized code workflow definition back to its original code version.
 */
export async function POST(
  request: NextRequest,
  context: RouteContext & WorkflowRouteAuth
) {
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

    if (!tenantId || !organizationId) return NextResponse.json({ error: 'Organization required' }, { status: 400 })

    // Check edit permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.definitions.edit'],
      {
        tenantId,
        organizationId,
      }
    )

    if (!hasPermission) {
      return NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      )
    }

    // Find existing definition
    const definition = await findOneWithDecryption(em, WorkflowDefinition, {
      id: params.id,
      tenantId,
      organizationId,
      deletedAt: null,
    }, undefined, { tenantId, organizationId })

    if (!definition) {
      return NextResponse.json(
        { error: 'Workflow definition not found' },
        { status: 404 }
      )
    }

    // Verify this is a code-based override
    if (!definition.codeWorkflowId) {
      return NextResponse.json(
        { error: 'This workflow definition is not a code-based override and cannot be reset' },
        { status: 400 }
      )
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
        resourceId: String(definition.id),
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
    const { result: removed } = await commandBus.execute<DefinitionTarget, WorkflowDefinition>(
      RESET_WORKFLOW_DEFINITION_COMMAND,
      { input: { id: params.id }, ctx },
    )
    const codeDef = getCodeWorkflow(definition.codeWorkflowId)

    await guardResult.runAfterSuccess(removed.id)

    try {
      const eventBus = container.resolve('eventBus') as
        | { emitEvent(event: string, payload: unknown, options?: unknown): Promise<void> }
        | undefined
      if (eventBus && typeof eventBus.emitEvent === 'function') {
        await eventBus.emitEvent(
          'workflows.definition.reset_to_code',
          {
            id: removed.id,
            workflowId: removed.workflowId,
            codeWorkflowId: removed.codeWorkflowId,
            tenantId: removed.tenantId,
            organizationId: removed.organizationId,
            userId: auth.sub ?? null,
          },
          { tenantId: removed.tenantId, organizationId: removed.organizationId, persistent: true },
        )
      }
    } catch (eventError) {
      reportErrorSafely(eventError, { module: 'workflows', code: 'workflows.api.definitions_by_id_reset_to_code.event_failed' })
      logger.error('Failed to emit workflows.definition.reset_to_code event', { err: eventError })
    }

    if (!codeDef) {
      return NextResponse.json({
        message: 'Workflow definition reset to code version (code definition no longer registered)',
        data: null,
      })
    }

    const syntheticId = `code:${codeDef.workflowId}`

    return NextResponse.json({
      data: serializeCodeWorkflowDefinition(codeDef, syntheticId),
      message: 'Workflow definition reset to code version',
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    logger.error('Error resetting workflow definition to code', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.definitions_by_id_reset_to_code.post' })
    return NextResponse.json(
      { error: 'Failed to reset workflow definition to code' },
      { status: 500 }
    )
  }
}

export const openApi = {
  methods: {
    POST: {
      summary: 'Reset workflow definition to code version',
      description: 'Deletes the DB override for a code-based workflow definition, reverting it to the original code registry version. Cannot be reset if there are active instances.',
      tags: ['Workflows'],
      pathParams: z.object({
        id: z.string().uuid(),
      }),
      responses: [
        {
          status: 200,
          description: 'Workflow definition reset to code version',
          schema: workflowDefinitionResetResponseSchema,
          example: {
            data: {
              id: 'code:checkout-flow',
              workflowId: 'checkout-flow',
              workflowName: 'Checkout Flow',
              description: 'Code-defined checkout workflow',
              version: 1,
              source: 'code',
              isCodeBased: true,
            },
            message: 'Workflow definition reset to code version',
          },
        },
        {
          status: 400,
          description: 'Definition is not a code-based override',
          schema: workflowErrorSchema,
          example: {
            error: 'This workflow definition is not a code-based override and cannot be reset',
          },
        },
        {
          status: 404,
          description: 'Workflow definition not found',
          schema: workflowErrorSchema,
          example: {
            error: 'Workflow definition not found',
          },
        },
        {
          status: 409,
          description: 'Cannot reset - active workflow instances exist',
          schema: workflowErrorSchema,
          example: {
            error: 'Cannot reset workflow definition with 3 active instance(s)',
          },
        },
      ],
    },
  },
}
