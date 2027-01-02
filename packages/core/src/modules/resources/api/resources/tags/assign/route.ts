import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  resolveAuthorizedSingleOrgScope,
} from '@open-mercato/core/modules/resources/lib/authorizedOrgScope'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import type { CommandRuntimeContext, CommandBus } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  resourcesResourceTagAssignmentSchema,
  type ResourcesResourceTagAssignmentInput,
} from '../../../../data/validators'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('resources').child({ component: 'tags' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['resources.manage_resources'] },
}

async function buildContext(
  req: Request
): Promise<{
  ctx: CommandRuntimeContext
  translate: (key: string, fallback?: string) => string
  resolvedScope: { tenantId: string; organizationId: string }
}> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth) throw new CrudHttpError(401, { error: translate('resources.errors.unauthorized', 'Unauthorized') })
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const resolved = await resolveAuthorizedSingleOrgScope({
    container,
    scope,
    auth,
    request: req,
    translate,
  })
  const ctx: CommandRuntimeContext = {
    container,
    auth: resolved.scopedAuth,
    organizationScope: resolved.organizationScope,
    selectedOrganizationId: resolved.organizationId,
    organizationIds: resolved.organizationIds,
    request: req,
  }
  return {
    ctx,
    translate,
    resolvedScope: { tenantId: resolved.tenantId, organizationId: resolved.organizationId },
  }
}

function resolveActorId(ctx: CommandRuntimeContext): string {
  const auth = ctx.auth
  if (auth && typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
  if (auth && typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
  if (auth && typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  return 'system'
}

export async function POST(req: Request) {
  try {
    const { ctx, translate, resolvedScope } = await buildContext(req)
    const rawBody = await req.json().catch(() => ({}))
    const body = assertExplicitBodyScopeMatches(rawBody, resolvedScope, translate)
    let input = parseScopedCommandInput(resourcesResourceTagAssignmentSchema, body, ctx, translate)
    const actorId = resolveActorId(ctx)
    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        userId: actorId,
      },
      input: {
        resourceKind: 'resources.resourceTagAssignment',
        resourceId: input.resourceId,
        operation: 'custom',
        mutationPayload: input,
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      input = resourcesResourceTagAssignmentSchema.parse({
        ...guardResult.modifiedPayload,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        resourceId: input.resourceId,
      })
    }

    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    const { result, logEntry } = await commandBus.execute<ResourcesResourceTagAssignmentInput, { assignmentId: string }>(
      'resources.resourceTags.assign',
      { input, ctx },
    )
    await guardResult.runAfterSuccess()

    const response = NextResponse.json({ id: result?.assignmentId ?? null }, { status: 201 })
    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'resources.resourceTagAssignment',
          resourceId: logEntry.resourceId ?? result?.assignmentId ?? null,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : undefined,
        }),
      )
    }
    return response
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, {
        status: err.status,
        ...(err.headers ? { headers: err.headers } : {}),
      })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('Tag assign failed', { err })
    return NextResponse.json({ error: translate('resources.resources.tags.updateError', 'Failed to update tags.') }, { status: 400 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Resources',
  summary: 'Assign resource tag',
  methods: {
    POST: {
      summary: 'Assign resource tag',
      description: 'Assigns a tag to a resources resource.',
      requestBody: {
        contentType: 'application/json',
        schema: resourcesResourceTagAssignmentSchema,
      },
      responses: [
        { status: 201, description: 'Tag assignment created', schema: z.object({ id: z.string().uuid().nullable() }) },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 422, description: 'Invalid organization selection', schema: z.object({ error: z.string(), code: z.string().optional() }) },
      ],
    },
  },
}
