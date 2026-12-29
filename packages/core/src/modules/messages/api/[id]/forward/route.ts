import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { forwardMessageSchema } from '../../../data/validators'
import { attachOperationMetadataHeader, OperationLogEntryLike } from '../../../lib/operationMetadata'
import { canUseMessageEmailFeature, parseRequestBodySafe, resolveMessageContext } from '../../../lib/routeHelpers'
import { resolveUserFeatures, runMessageMutationGuardAfterSuccess, runMessageMutationGuards } from '../../guards'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { errorResponseSchema, forwardResponseSchema, forwardMessageSchema as forwardSchema } from '../../openapi'
import { MessageCommandExecuteResult } from '../../../commands/shared'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getExternalEmailBudgetErrorResponse } from '../../../lib/externalEmailBudget'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['messages.compose'] },
}

export async function POST(req: Request, { params }: { params: { id: string } }) {
  const { ctx, scope } = await resolveMessageContext(req, params.id)
  const commandBus = ctx.container.resolve('commandBus') as CommandBus
  const body = await parseRequestBodySafe(req)
  const input = forwardMessageSchema.parse(body)
  if (input.sendViaEmail && !(await canUseMessageEmailFeature(ctx, scope))) {
    return Response.json({ error: 'Missing feature: messages.email' }, { status: 403 })
  }

  const guardResult = await runMessageMutationGuards(
    ctx.container,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      resourceKind: 'messages.message',
      resourceId: null,
      operation: 'create',
      requestMethod: req.method,
      requestHeaders: req.headers,
      mutationPayload: input as Record<string, unknown>,
    },
    resolveUserFeatures(ctx.auth),
  )
  if (!guardResult.ok) {
    return Response.json(
      guardResult.errorBody ?? { error: 'Operation blocked by guard' },
      { status: guardResult.errorStatus ?? 422 },
    )
  }

  let commandResult: { result: MessageCommandExecuteResult; logEntry: unknown }
  try {
    commandResult = await commandBus.execute<unknown, MessageCommandExecuteResult>('messages.messages.forward', {
      input: {
        ...input,
        messageId: params.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: scope.userId,
      },
      ctx: {
        container: ctx.container,
        auth: ctx.auth ?? null,
        organizationScope: null,
        selectedOrganizationId: scope.organizationId,
        organizationIds: scope.organizationId ? [scope.organizationId] : null,
        request: req,
      },
    })
  } catch (error) {
    const budgetResponse = getExternalEmailBudgetErrorResponse(error)
    if (budgetResponse) return budgetResponse
<<<<<<< HEAD
=======
    const policyResponse = getOutboundPolicyErrorResponse(error)
    if (policyResponse) return policyResponse
    if (isCrudHttpError(error)) {
      return Response.json(error.body, { status: error.status })
    }
>>>>>>> 12b9a3de39 (fix(messages): enforce tenant-scoped recipient validation and user lookups (#14638) (#14707))
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return Response.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    if (error instanceof Error) {
      if (error.message === 'Message not found') {
        return Response.json({ error: 'Message not found' }, { status: 404 })
      }
      if (error.message === 'Access denied') {
        return Response.json({ error: 'Access denied' }, { status: 403 })
      }
      if (error.message === 'Forward is not allowed for this message type') {
        return Response.json({ error: 'Forward is not allowed for this message type' }, { status: 409 })
      }
      if (error.message === 'Forward body exceeds maximum length') {
        return Response.json({ error: 'Forward body exceeds maximum length' }, { status: 413 })
      }
    }
    throw error
  }
  const newMessageId = commandResult.result.id

  const response = Response.json({ id: newMessageId }, { status: 201 })
  attachOperationMetadataHeader(response, commandResult.logEntry as OperationLogEntryLike, {
    resourceKind: 'messages.message',
    resourceId: newMessageId,
  })
  await runMessageMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: scope.userId,
    resourceKind: 'messages.message',
    resourceId: newMessageId,
    operation: 'create',
    requestMethod: req.method,
    requestHeaders: req.headers,
  })
  return response
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Messages',
  methods: {
    POST: {
      summary: 'Forward a message and optionally include attachments from the forwarded conversation slice',
      requestBody: { schema: forwardSchema },
      responses: [
        {
          status: 201,
          description: 'Message forwarded',
          schema: forwardResponseSchema,
        },
        { status: 400, description: 'Forward payload failed validation (including invalid recipients)', schema: errorResponseSchema },
        { status: 403, description: 'Access denied' },
        { status: 404, description: 'Message not found' },
        { status: 409, description: 'Forward not allowed for message type' },
        { status: 413, description: 'Forward body exceeds maximum length' },
        { status: 429, description: 'External email rate or recipient budget exceeded', schema: errorResponseSchema },
        { status: 503, description: 'External email budget enforcement is temporarily unavailable', schema: errorResponseSchema },
      ],
    },
  },
}
