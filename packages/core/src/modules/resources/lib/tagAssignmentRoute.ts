import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveWriteOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import { parseSelectedOrganizationCookie } from '@open-mercato/shared/lib/scope/cookies'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import type { CommandRuntimeContext, CommandBus } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  resourcesResourceTagAssignmentSchema,
  type ResourcesResourceTagAssignmentInput,
} from '../data/validators'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('resources').child({ component: 'tags' })

function resolveActorId(ctx: CommandRuntimeContext): string {
  const auth = ctx.auth
  if (auth && typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
  if (auth && typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
  if (auth && typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  return 'system'
}

export async function changeTagAssignment(req: Request, action: 'assign' | 'unassign') {
  const { translate } = await resolveTranslations()
  const container = await createRequestContainer()
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth) throw new CrudHttpError(401, { error: translate('resources.errors.unauthorized', 'Unauthorized') })
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const selectedOrganizationId = resolveWriteOrganizationIdOrDeny(scope, auth, {
      requestedOrganizationId: parseSelectedOrganizationCookie(req.headers.get('cookie')),
      translate,
    })
    const ctx: CommandRuntimeContext = {
      container,
      auth,
      organizationScope: scope,
      selectedOrganizationId,
      organizationIds: scope ? scope.filterIds : selectedOrganizationId ? [selectedOrganizationId] : null,
      request: req,
    }
    const body = await readJsonSafe(req, {})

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
        ...input,
        ...guardResult.modifiedPayload,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        resourceId: input.resourceId,
      })
    }

    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    const { result, logEntry } = await commandBus.execute<ResourcesResourceTagAssignmentInput, { assignmentId: string | null }>(
      action === 'assign' ? 'resources.resourceTags.assign' : 'resources.resourceTags.unassign',
      { input, ctx },
    )
    await guardResult.runAfterSuccess(input.resourceId)

    const response = NextResponse.json({ id: result?.assignmentId ?? null }, { status: action === 'assign' ? 201 : 200 })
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
      return NextResponse.json(err.body, { status: err.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: translate('resources.resources.tags.errors.invalid', 'Invalid tag payload') }, { status: 400 })
    }
    reportTelemetryError(err, { module: 'resources', code: 'resources.tag_assignment_failed' })
    logger.error('Tag assignment failed', { action, err })
    return NextResponse.json({ error: translate('resources.resources.tags.updateError', 'Failed to update tags.') }, { status: 500 })
  } finally {
    await container.dispose()
  }
}
