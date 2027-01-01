import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import type { CommandRuntimeContext, CommandBus } from '@open-mercato/shared/lib/commands'
import { tagAssignmentSchema, type TagAssignmentInput } from '../../../data/validators'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { withScopedPayload } from '../../utils'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  normalizeScopeId,
  readExplicitBodyOrganizationId,
  resolveAuthorizedSingleOrgScope,
  type AuthorizedSingleOrgScope,
} from '../../../lib/authorizedOrgScope'

const logger = createLogger('customers')

const TAG_ASSIGNMENT_RESOURCE_KIND = 'customers.tagAssignment'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['customers.activities.manage'] },
}

async function buildContext(
  req: Request,
  options?: { requestedOrganizationId?: string },
): Promise<{ ctx: CommandRuntimeContext; resolved: AuthorizedSingleOrgScope; translate: (key: string, fallback?: string) => string }> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, { error: translate('customers.errors.unauthorized', 'Unauthorized') })
  }
  const scope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
    ...(options?.requestedOrganizationId !== undefined ? { selectedId: options.requestedOrganizationId } : {}),
  })
  const resolved = await resolveAuthorizedSingleOrgScope({
    container,
    scope,
    auth,
    request: req,
    requestedOrganizationId: options?.requestedOrganizationId,
    translate,
  })
  const ctx = buildScopedCommandContext({ container, resolved, request: req })
  return { ctx, resolved, translate }
}

export async function POST(req: Request) {
  try {
    const rawBody = await req.json().catch(() => ({}))
    const requestedOrganizationId = readExplicitBodyOrganizationId(rawBody)
    const { ctx, resolved, translate } = await buildContext(req, { requestedOrganizationId })
    const { tenantId, organizationId } = resolved
    const body = assertExplicitBodyScopeMatches(rawBody, resolved, translate) as Record<string, unknown>
    const scoped = withScopedPayload(body, ctx, translate)
    let input = tagAssignmentSchema.parse(scoped)

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: resolved.scopedAuth.sub },
      input: {
        resourceKind: TAG_ASSIGNMENT_RESOURCE_KIND,
        resourceId: input.entityId,
        operation: 'custom',
        mutationPayload: input,
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      input = tagAssignmentSchema.parse({
        ...guardResult.modifiedPayload,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        entityId: input.entityId,
      })
    }

    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    const { result, logEntry } = await commandBus.execute<TagAssignmentInput, { assignmentId: string | null }>(
    'customers.tags.unassign',
    { input, ctx },
  )
    await guardResult.runAfterSuccess()
    const response = NextResponse.json({ id: result?.assignmentId ?? null })
    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'customers.tagAssignment',
          resourceId: logEntry.resourceId ?? result?.assignmentId ?? null,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : undefined,
        })
      )
    }
    return response
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('customers.tags.unassign failed', { err })
    return NextResponse.json({ error: translate('customers.errors.unassign_failed', 'Failed to unassign tag') }, { status: 400 })
  }
}

const tagUnassignResponseSchema = z.object({
  id: z.string().uuid().nullable(),
})

const tagUnassignErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Unassign customer tag',
  methods: {
    POST: {
      summary: 'Remove tag from customer entity',
      description: 'Detaches a tag from a customer entity within the validated tenant / organization scope.',
      requestBody: {
        contentType: 'application/json',
        schema: tagAssignmentSchema,
      },
      responses: [
        { status: 200, description: 'Tag unassigned from customer', schema: tagUnassignResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Validation or unassignment failed', schema: tagUnassignErrorSchema },
        { status: 401, description: 'Unauthorized', schema: tagUnassignErrorSchema },
        { status: 403, description: 'Insufficient tenant/organization access', schema: tagUnassignErrorSchema },
      ],
    },
  },
}
