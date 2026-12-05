import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { runCustomRouteAfterInterceptors } from '@open-mercato/shared/lib/crud/custom-route-interceptor'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('wms')

type ResourceDescriptor = {
  resourceKind: string
  resourceId: string
}

type ExecuteWmsCustomPostRouteOptions<TInput, TResult> = {
  request: Request
  routePath: string
  inputSchema: z.ZodType<TInput>
  commandId: string
  describeResource: (input: TInput) => ResourceDescriptor
  mapSuccess: (result: TResult) => Record<string, unknown>
}

type OperationLogEntry = {
  id?: string | null
  undoToken?: string | null
  commandId?: string | null
  actionLabel?: string | null
  resourceKind?: string | null
  resourceId?: string | null
  createdAt?: Date | string | null
}

function attachOperationHeader(response: NextResponse, logEntry: OperationLogEntry | null | undefined): NextResponse {
  if (!logEntry?.id || !logEntry.undoToken || !logEntry.commandId) return response
  const executedAt = logEntry.createdAt instanceof Date
    ? logEntry.createdAt.toISOString()
    : typeof logEntry.createdAt === 'string' && logEntry.createdAt.trim().length > 0
      ? logEntry.createdAt
      : new Date().toISOString()
  response.headers.set('x-om-operation', serializeOperationMetadata({
    id: logEntry.id,
    undoToken: logEntry.undoToken,
    commandId: logEntry.commandId,
    actionLabel: logEntry.actionLabel ?? null,
    resourceKind: logEntry.resourceKind ?? null,
    resourceId: logEntry.resourceId ?? null,
    executedAt,
  }))
  return response
}

function resolveBodyOrganizationId(body: Record<string, unknown>): string | null {
  const raw = body.organizationId
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Shared POST helper for WMS custom write routes.
 *
 * Organization scoping:
 * - When the body includes `organizationId`, pass it through and validate with
 *   `ensureOrganizationScope` (allowed org ids / Pattern C). Do not silently
 *   overwrite with the session-selected org — that mis-routes multi-org writes.
 * - When the body omits `organizationId`, default to the session selected/auth org.
 * - `tenantId` is always taken from auth (never from the body).
 *
 * Intentional session-only exception: barcode scan resolve/receive/putaway routes
 * force session org onto the request body *before* calling this helper so resolve
 * lookups cannot probe another org. That pre-scope policy stays on those routes.
 */
export async function executeWmsCustomPostRoute<TInput, TResult>(
  options: ExecuteWmsCustomPostRouteOptions<TInput, TResult>,
) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(options.request)
    const { translate } = await resolveTranslations()
    if (!auth || !auth.tenantId) {
      throw new CrudHttpError(401, { error: translate('wms.errors.unauthorized', 'Unauthorized') })
    }
    const organizationScope = await resolveOrganizationScopeForRequest({
      container,
      auth,
      request: options.request,
    })
    const ctx: CommandRuntimeContext = {
      container,
      auth,
      organizationScope,
      selectedOrganizationId: resolveSingleOrganizationIdOrDeny(organizationScope, auth) ?? null,
      organizationIds: organizationScope?.filterIds ?? (auth.orgId ? [auth.orgId] : null),
      request: options.request,
    }
    const body = (await readJsonSafe<Record<string, unknown>>(options.request, {})) ?? {}
    const sessionOrganizationId = ctx.selectedOrganizationId ?? auth.orgId ?? null
    const organizationId = resolveBodyOrganizationId(body) ?? sessionOrganizationId
    if (!organizationId) {
      throw new CrudHttpError(400, { error: 'organization_scope_required' })
    }
    ensureOrganizationScope(ctx, organizationId)
    const scopedBody = {
      ...body,
      tenantId: auth.tenantId,
      organizationId,
    }
    const parsed = options.inputSchema.parse(scopedBody)
    const resource = options.describeResource(parsed)
    const guardResult = await runRouteMutationGuards({
      container,
      req: options.request,
      auth: {
        userId: auth.sub,
        tenantId: auth.tenantId,
        organizationId,
      },
      input: {
        resourceKind: resource.resourceKind,
        resourceId: resource.resourceId,
        operation: 'custom',
        mutationPayload: parsed as Record<string, unknown>,
      },
    })
    if (!guardResult.ok) {
      return NextResponse.json(guardResult.errorBody, { status: guardResult.errorStatus })
    }
    const commandInput = (guardResult.modifiedPayload as TInput | undefined) ?? parsed
    const commandBus = container.resolve('commandBus') as CommandBus
    const execution = await commandBus.execute<TInput, TResult>(options.commandId, {
      input: commandInput,
      ctx,
    })
    await guardResult.runAfterSuccess()
    const responseBody = options.mapSuccess(execution.result)
    const intercepted = await runCustomRouteAfterInterceptors({
      routePath: options.routePath,
      method: 'POST',
      request: {
        method: 'POST',
        url: options.request.url,
        body: commandInput as Record<string, unknown>,
        headers: Object.fromEntries(options.request.headers.entries()),
      },
      response: {
        statusCode: 200,
        body: responseBody,
        headers: {},
      },
      context: {
        em: container.resolve('em'),
        container,
        userId: auth.sub,
        organizationId,
        tenantId: auth.tenantId,
      },
    })
    if (!intercepted.ok) {
      return NextResponse.json(intercepted.body, { status: intercepted.statusCode })
    }
    return attachOperationHeader(
      NextResponse.json(intercepted.body, { status: intercepted.statusCode }),
      execution.logEntry as OperationLogEntry | null,
    )
  } catch (error) {
    if (error instanceof CrudHttpError) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation failed', details: error.issues }, { status: 400 })
    }
    logger.error('custom route failed', { routePath: options.routePath, commandId: options.commandId, err: error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
