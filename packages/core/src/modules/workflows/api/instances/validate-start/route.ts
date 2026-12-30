import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { readBoundedRequestBody, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks/body'
/**
 * Workflow Start Validation API
 *
 * POST /api/workflows/instances/validate-start
 *
 * Validates if a workflow can be started with the given context.
 * Evaluates pre-conditions defined on the START step and returns
 * validation errors with localized messages if any fail.
 */

import { NextRequest, NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId } from '../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import * as startValidator from '../../../lib/start-validator'
import { resolveIssueMessage } from '../../../lib/definition-error-body'
import {
  validateStartInputSchema,
  WORKFLOW_VALIDATE_START_BODY_MAX_BYTES,
} from '../../../data/validators'
import {
  workflowsTag,
  validateStartRequestSchema,
  validateStartResponseSchema,
  workflowErrorSchema,
} from '../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { reportErrorSafely } from '../../../lib/report-error-safely'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.instances.view'],
}

/**
 * POST /api/workflows/instances/validate-start
 *
 * Validates if a workflow can be started with the given context.
 * Returns 200 with validation result (canStart: true/false, errors, validatedRules)
 */
export async function POST(request: NextRequest, routeContext?: WorkflowRouteAuth) {
  try {
    const container = await createRequestContainer()
    const em = container.resolve('em')
    const auth = await workflowRouteAuth(request, routeContext)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = await resolveWorkflowOrganizationId(scope, auth)

    if (!tenantId || !organizationId) {
      return NextResponse.json(
        { error: 'Missing tenant or organization context' },
        { status: 400 }
      )
    }

    let rawBody: string
    try {
      rawBody = await readBoundedRequestBody(request, {
        maxBytes: WORKFLOW_VALIDATE_START_BODY_MAX_BYTES,
      })
    } catch (error) {
      if (error instanceof WebhookBodyTooLargeError) {
        const { translate } = await resolveTranslations()
        return NextResponse.json(
          {
            error: translate(
              'workflows.validation.startBodyTooLarge',
              'Start validation request body exceeds 128 KiB',
            ),
          },
          { status: 413 },
        )
      }
      throw error
    }

    const body = await readJsonSafe(rawBody)
    const validation = validateStartInputSchema.safeParse(body)

    if (!validation.success) {
      const { translate } = await resolveTranslations()
      const details = validation.error.issues.map((issue) => {
        const message = resolveIssueMessage(issue, translate)
        if ('params' in issue) {
          const { params: _params, ...rest } = issue
          return { ...rest, message }
        }
        return { ...issue, message }
      })
      return NextResponse.json(
        { error: 'Validation failed', details },
        { status: 400 }
      )
    }

    const { workflowId, version, context, locale } = validation.data

    // Validate start pre-conditions
    const result = await startValidator.validateWorkflowStart(em, {
      workflowId,
      version,
      context,
      locale,
      tenantId,
      organizationId,
    }, { container, skipActions: true })

    // Always return 200 with the validation result
    // The client can check canStart to determine if workflow can proceed
    return NextResponse.json({
      canStart: result.canStart,
      workflowId,
      errors: result.errors.length > 0 ? result.errors : undefined,
      validatedRules: result.validatedRules.length > 0 ? result.validatedRules : undefined,
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    logger.error('Error validating workflow start', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.start_validation_failed' })
    return NextResponse.json(
      { error: 'Failed to validate workflow start' },
      { status: 500 }
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Validate workflow start',
  methods: {
    POST: {
      summary: 'Validate if workflow can be started',
      description: 'Evaluates pre-conditions defined on the START step and returns validation errors with localized messages if any fail. Returns canStart: true/false with details.',
      requestBody: {
        contentType: 'application/json',
        schema: validateStartRequestSchema,
      },
      responses: [
        { status: 200, description: 'Validation result (canStart, errors, validatedRules)', schema: validateStartResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid request body or missing context', schema: workflowErrorSchema },
        { status: 401, description: 'Unauthorized', schema: workflowErrorSchema },
        { status: 413, description: 'Request body exceeds maximum size (128 KiB)', schema: workflowErrorSchema },
        { status: 500, description: 'Internal server error', schema: workflowErrorSchema },
      ],
    },
  },
}
