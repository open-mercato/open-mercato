/**
 * Retry Workflow Instance API
 *
 * Endpoint:
 * - POST /api/workflows/instances/[id]/retry - Retry a failed workflow instance
 */

import { NextRequest, NextResponse } from 'next/server'
import { raw } from '@mikro-orm/core'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { WorkflowInstance } from '../../../../data/entities'
import * as workflowExecutor from '../../../../lib/workflow-executor'
import { isRetryableRunOutcome } from '../../../../lib/run-outcome'
import { workflowInstanceResponseSchema, workflowExecutionResultSchema } from '../../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
<<<<<<< HEAD
=======
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  WorkflowBusinessKeyHeldError,
  WorkflowInstanceStatusChangedError,
  reopenWorkflowInstance,
} from '../../../../lib/business-key-ownership'
import { reportErrorSafely } from '../../../../lib/report-error-safely'
>>>>>>> caa6b1a5dc (fix(workflows): prevent parallel retries from reopening a run twice (#13993) (#14519))

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.instances.retry'],
}

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

/**
 * POST /api/workflows/instances/[id]/retry
 *
 * Retry a failed workflow instance
 */
export async function POST(
  request: NextRequest,
  context: RouteContext
) {
  try {
    const params = await context.params
    const container = await createRequestContainer()
    const em = container.resolve('em')
    const auth = await getAuthFromRequest(request)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth)

    if (!tenantId || !organizationId) {
      return NextResponse.json(
        { error: 'Missing tenant or organization context' },
        { status: 400 }
      )
    }

    // Check retry permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.instances.retry'],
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

    const instance = await findOneWithDecryption(em, WorkflowInstance, {
      id: params.id,
      tenantId,
      organizationId,
    })

    if (!instance) {
      return NextResponse.json(
        { error: 'Workflow instance not found' },
        { status: 404 }
      )
    }

    // A `partial_failure` reached END: replaying the graph would re-run every
    // part that already succeeded in order to re-attempt the parts that did
    // not (maintainer decision, 2026-07-30). Its status is COMPLETED, so the
    // status guard below already refuses it — this runs FIRST so the operator
    // gets the actionable remedy instead of the generic status message.
    if (instance.outcome != null && !isRetryableRunOutcome(instance.outcome)) {
      return NextResponse.json(
        {
          error: `Cannot retry a run whose outcome is ${instance.outcome}. Rerun the specific failed step instead.`,
          code: 'WORKFLOW_RUN_OUTCOME_NOT_RETRYABLE',
        },
        { status: 400 }
      )
    }

    // Check if instance can be retried
    if (instance.status !== 'FAILED') {
      return NextResponse.json(
        {
          error: `Cannot retry workflow in ${instance.status} status. Only FAILED workflows can be retried.`,
        },
        { status: 400 }
      )
    }

    const previousErrorMessage = instance.errorMessage
    const previousErrorDetails = instance.errorDetails

<<<<<<< HEAD
    instance.status = 'RUNNING'
    instance.retryCount = (instance.retryCount || 0) + 1
    instance.errorMessage = null
    instance.errorDetails = null
    instance.updatedAt = new Date()

    await em.flush()
=======
    await reopenWorkflowInstance(em, instance, {
      expectedStatus: 'FAILED',
      reopen: () => {
        instance.status = 'RUNNING'
        instance.retryCount = (instance.retryCount || 0) + 1
        instance.errorMessage = null
        instance.errorDetails = null
        instance.updatedAt = new Date()
      },
    })
>>>>>>> caa6b1a5dc (fix(workflows): prevent parallel retries from reopening a run twice (#13993) (#14519))

    let result
    try {
      result = await workflowExecutor.executeWorkflow(em, container, instance.id)
    } catch (executionError) {
      // Only revert if the run is still RUNNING from this exact retry claim
      // (pinned by retryCount); never overwrite a concurrent CANCELLED/COMPLETED
      // transition, a newer FAILED verdict, or a subsequent retry attempt.
      const revertTimestamp = new Date()
      try {
        // Fork a clean EM when available so a tainted execution EM never blocks the revert write.
        const revertEm = typeof em.fork === 'function' ? em.fork() : em
        const reverted = await revertEm.nativeUpdate(
          WorkflowInstance,
          {
            id: instance.id,
            tenantId,
            organizationId,
            status: 'RUNNING',
            deletedAt: null,
            ...(typeof instance.retryCount === 'number' ? { retryCount: instance.retryCount } : {}),
          },
          {
            status: 'FAILED',
            errorMessage: previousErrorMessage ?? null,
            errorDetails: previousErrorDetails ?? null,
            updatedAt: revertTimestamp,
            waitVersion: raw('wait_version + 1'),
          },
        )
        if (reverted > 0) {
          instance.status = 'FAILED'
          instance.errorMessage = previousErrorMessage
          instance.errorDetails = previousErrorDetails
          instance.updatedAt = revertTimestamp
        }
      } catch (revertError) {
        logger.error('Failed to revert workflow instance status after retry error', {
          instanceId: instance.id,
          err: revertError,
        })
        reportErrorSafely(revertError, {
          module: 'workflows',
          code: 'workflows.retry.revert_failed',
        })
      }
      throw executionError
    }

    await em.refresh(instance)

    return NextResponse.json({
      data: {
        instance,
        execution: result,
      },
      message: 'Workflow retry initiated successfully',
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
<<<<<<< HEAD
=======
    if (error instanceof WorkflowInstanceStatusChangedError) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate(
            'workflows.instances.errors.statusChanged',
            'This workflow instance is no longer in a retryable state because another request already updated it.',
          ),
          code: error.code,
        },
        { status: 409 }
      )
    }
    if (error instanceof WorkflowBusinessKeyHeldError) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate(
            'workflows.instances.businessKey.errors.heldByOpenRun',
            'Another open run holds this business key. Finish or cancel that run, then try again.',
          ),
          code: error.code,
          holderInstanceId: error.holderInstanceId,
        },
        { status: 409 }
      )
    }
>>>>>>> caa6b1a5dc (fix(workflows): prevent parallel retries from reopening a run twice (#13993) (#14519))
    logger.error('Error retrying workflow instance', { err: error })

    // Handle specific errors
    if (error instanceof workflowExecutor.WorkflowExecutionError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400 }
      )
    }

    return NextResponse.json(
      { error: 'Failed to retry workflow instance' },
      { status: 500 }
    )
  }
}

export const openApi = {
  methods: {
    POST: {
      summary: 'Retry failed workflow instance',
      description: 'Retry a failed workflow instance from its current step. The workflow will be reset to RUNNING status and execution will continue.',
      tags: ['Workflows'],
      params: z.object({
        id: z.string().uuid(),
      }),
      responses: [
        {
          status: 200,
          description: 'Workflow retry initiated successfully',
          schema: z.object({
            data: z.object({
              instance: workflowInstanceResponseSchema,
              execution: workflowExecutionResultSchema,
            }),
            message: z.string(),
          }),
        },
        {
          status: 400,
          description: 'Bad request - Workflow cannot be retried in its current status or with its current outcome, or execution error',
          schema: z.object({ error: z.string(), code: z.string().optional() }),
        },
        {
          status: 401,
          description: 'Unauthorized',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 403,
          description: 'Forbidden - Insufficient permissions',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 404,
          description: 'Workflow instance not found',
          schema: z.object({ error: z.string() }),
        },
        {
<<<<<<< HEAD
=======
          status: 409,
          description: 'The workflow instance is no longer in FAILED status (e.g. a concurrent retry already claimed it), or another open run holds its business key',
          schema: z.object({
            error: z.string(),
            code: z.enum(['WORKFLOW_BUSINESS_KEY_HELD', 'WORKFLOW_INSTANCE_STATUS_CHANGED']),
            holderInstanceId: z.string().uuid().nullable().optional(),
          }),
        },
        {
>>>>>>> caa6b1a5dc (fix(workflows): prevent parallel retries from reopening a run twice (#13993) (#14519))
          status: 500,
          description: 'Internal server error',
          schema: z.object({ error: z.string() }),
        },
      ],
    },
  },
}
