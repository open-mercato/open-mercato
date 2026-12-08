/**
 * Customize Code-Based Workflow Definition
 *
 * POST /api/workflows/definitions/[id]/customize
 *
 * Creates a DB override row for a code-based workflow definition, seeded from
 * the current code registry values. The id param must be of the form
 * "code:<workflowId>".
 */

import { NextRequest, NextResponse } from 'next/server'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
<<<<<<< HEAD
import { validateCrudMutationGuard, runCrudMutationGuardAfterSuccess } from '@open-mercato/shared/lib/crud/mutation-guard'
import { WorkflowDefinition } from '../../../../data/entities'
=======
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { WorkflowDefinition, type WorkflowDefinitionData } from '../../../../data/entities'
>>>>>>> 0ffa89b374 (fix(security): enforce server-side authorization and execution boundaries (#11886))
import { serializeWorkflowDefinition } from '../../serialize'
import { workflowDefinitionMutationResponseSchema, workflowErrorSchema } from '../../../openapi'
import { getCodeWorkflow } from '../../../../lib/code-registry'
import { invalidateTriggerCache } from '../../../../lib/event-trigger-service'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { authorizeWorkflowDefinitionEdit, normalizeGrantedFeatures } from '../../../../lib/definition-grant'
import { changesWorkflowExecution, changesWorkflowExecutionMetadata } from '../../../../lib/definition-edit-safety'
import { assertNoRecursiveSubWorkflow } from '../../../../lib/definition-mutation-validation'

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

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const params = await context.params
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const auth = await getAuthFromRequest(request)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth)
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

    const workflowId = params.id.slice(5)
    const codeDef = getCodeWorkflow(workflowId)
    if (!codeDef) {
      return NextResponse.json({ error: 'Workflow definition not found' }, { status: 404 })
    }

    const guardResult = await validateCrudMutationGuard(container, {
      tenantId: tenantId ?? '',
      organizationId: organizationId ?? null,
      userId: auth.sub ?? '',
      resourceKind: 'workflows.definition',
      resourceId: params.id,
      operation: 'custom',
      requestMethod: 'POST',
      requestHeaders: request.headers,
    })
    if (guardResult && !guardResult.ok) {
      return NextResponse.json(guardResult.body, { status: guardResult.status })
    }

    const updatedDefinition = codeDef.definition as WorkflowDefinitionData
    await assertNoRecursiveSubWorkflow(updatedDefinition, codeDef.workflowId)
    const saved = await em.transactional(async (transaction) => {
      const scope = { tenantId, organizationId }
      const existingOverride = await findOneWithDecryption(
        transaction,
        WorkflowDefinition,
        { workflowId: codeDef.workflowId, ...scope },
        { orderBy: { version: 'DESC' }, lockMode: LockMode.PESSIMISTIC_WRITE },
        scope,
      )
      if (existingOverride) {
        const executionChanged = changesWorkflowExecution(existingOverride.definition, updatedDefinition)
          || changesWorkflowExecutionMetadata(existingOverride.metadata, codeDef.metadata)
          || existingOverride.version !== codeDef.version
          || (!existingOverride.enabled && codeDef.enabled)
          || !!existingOverride.deletedAt
        const failure = await authorizeWorkflowDefinitionEdit(container.resolve('rbacService'), {
          userId: auth.sub,
          scope,
          current: existingOverride,
          requested: normalizeGrantedFeatures(existingOverride.grantedFeatures),
          executionChanged,
        })
        if (failure) throw new CrudHttpError(failure.status, failure.body)

        existingOverride.deletedAt = null
        existingOverride.workflowName = codeDef.workflowName
        existingOverride.description = codeDef.description
        existingOverride.version = codeDef.version
        existingOverride.definition = updatedDefinition
        existingOverride.metadata = codeDef.metadata ?? null
        existingOverride.enabled = codeDef.enabled
        existingOverride.codeWorkflowId = codeDef.workflowId
        existingOverride.updatedBy = auth.sub
        existingOverride.updatedAt = new Date()
        await transaction.flush()
        return existingOverride
      }

      const override = transaction.create(WorkflowDefinition, {
        workflowId: codeDef.workflowId,
        workflowName: codeDef.workflowName,
        description: codeDef.description,
        version: codeDef.version,
        definition: updatedDefinition,
        metadata: codeDef.metadata,
        enabled: codeDef.enabled,
        codeWorkflowId: codeDef.workflowId,
        tenantId,
        organizationId,
        createdBy: auth.sub,
        updatedBy: auth.sub,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      await transaction.persist(override).flush()
      return override
    }).catch(async (error: unknown) => {
      if (!isUniqueViolation(error)) throw error
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(409, {
        error: translate('workflows.errors.codeOverrideConflict', 'This workflow version is unavailable for customization.'),
        code: 'WORKFLOW_CODE_OVERRIDE_CONFLICT',
      })
    })

    if (saved.tenantId) invalidateTriggerCache(saved.tenantId, saved.organizationId ?? undefined)

    if (guardResult?.shouldRunAfterSuccess) {
      await runCrudMutationGuardAfterSuccess(container, {
        tenantId: tenantId ?? '',
        organizationId: organizationId ?? null,
        userId: auth.sub ?? '',
        resourceKind: 'workflows.definition',
        resourceId: String(saved.id),
        operation: 'custom',
        requestMethod: 'POST',
        requestHeaders: request.headers,
        metadata: guardResult.metadata,
      })
    }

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
      logger.error('Failed to emit workflows.definition.customized event', { err: eventError })
    }

    return NextResponse.json({
      data: serializeWorkflowDefinition(saved),
      message: 'Workflow definition customized successfully',
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    logger.error('Error customizing workflow definition', { err: error })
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
