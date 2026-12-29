import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { runCustomRouteAfterInterceptors } from '@open-mercato/shared/lib/crud/custom-route-interceptor'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  assertCommandFeatures,
  type CommandFeatureRequirement,
} from '../../commands/featureGuard'

const logger = createLogger('wms')
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type ResourceDescriptor = {
  resourceKind: string
  resourceId: string
}

type PreResolvedWmsRouteContext = {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
  ctx: CommandRuntimeContext
  featureCheckDone?: boolean
}

type ExecuteWmsCustomPostRouteOptions<TInput, TResult> = {
  request: Request
  routePath: string
  inputSchema: z.ZodType<TInput>
  stampAuthenticatedActor?: boolean
  commandId: string
  describeResource: (input: TInput) => ResourceDescriptor
  mapSuccess: (result: TResult) => Record<string, unknown>
  requiredFeatureSets?: CommandFeatureRequirement
  resolvedContext?: PreResolvedWmsRouteContext
  bindPerformedByToActor?: boolean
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
    const resolved = options.resolvedContext
    const container = resolved ? resolved.container : await createRequestContainer()
    const auth = resolved ? resolved.auth : await getAuthFromRequest(options.request)
    const { translate } = await resolveTranslations()
    if (!auth || !auth.tenantId) {
      throw new CrudHttpError(401, { error: translate('wms.errors.unauthorized', 'Unauthorized') })
    }
    const ctx: CommandRuntimeContext = resolved
      ? resolved.ctx
      : await (async () => {
          const organizationScope = await resolveOrganizationScopeForRequest({
            container,
            auth,
            request: options.request,
          })
          return {
            container,
            auth,
            organizationScope,
            selectedOrganizationId: resolveSingleOrganizationIdOrDeny(organizationScope, auth) ?? null,
            organizationIds: organizationScope?.filterIds ?? (auth.orgId ? [auth.orgId] : null),
            request: options.request,
          }
        })()
    const body = (await readJsonSafe<Record<string, unknown>>(options.request, {})) ?? {}
    const sessionOrganizationId = ctx.selectedOrganizationId ?? auth.orgId ?? null
    const bodyOrganizationId = resolveBodyOrganizationId(body)
    const organizationId = bodyOrganizationId ?? sessionOrganizationId
    if (options.requiredFeatureSets?.length) {
      // Enforce route-level OR feature floor before schema parsing, mutation
      // guards, or command record lookups so unauthorized roles always fail
      // closed with 403 regardless of whether a target id exists.
      let featureOrganizationId = sessionOrganizationId
      if (bodyOrganizationId && UUID_PATTERN.test(bodyOrganizationId)) {
        ensureOrganizationScope(ctx, bodyOrganizationId)
        featureOrganizationId = bodyOrganizationId
      }
      const alreadyCheckedForScope =
        resolved?.featureCheckDone === true && featureOrganizationId === sessionOrganizationId
      if (!alreadyCheckedForScope) {
        await assertCommandFeatures(ctx, options.requiredFeatureSets, {
          tenantId: auth.tenantId,
          organizationId: featureOrganizationId,
        })
      }
    }
    if (!organizationId) {
      throw new CrudHttpError(400, { error: 'organization_scope_required' })
    }
    ensureOrganizationScope(ctx, organizationId)
    const actorFields =
      options.bindPerformedByToActor || options.stampAuthenticatedActor
        ? { performedBy: auth.isApiKey && auth.keyId ? auth.keyId : auth.sub }
        : null
    const scopedBody = {
      ...body,
      tenantId: auth.tenantId,
      organizationId,
      ...(options.bindPerformedByToActor && actorFields ? actorFields : {}),
    }
    const parsed = options.inputSchema.parse(scopedBody)
    const mutationPayload = actorFields ? { ...parsed, ...actorFields } : parsed
    const resource = options.describeResource(mutationPayload)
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
        mutationPayload: mutationPayload as Record<string, unknown>,
      },
    })
    if (!guardResult.ok) {
      return NextResponse.json(guardResult.errorBody, { status: guardResult.errorStatus })
    }
    const guardedInput = (guardResult.modifiedPayload as TInput | undefined) ?? mutationPayload
    const commandInput = actorFields ? { ...guardedInput, ...actorFields } : guardedInput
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
    return NextResponse.json(intercepted.body, { status: intercepted.statusCode, headers: intercepted.headers })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation failed', details: error.issues }, { status: 400 })
    }
    logger.error('custom route failed', { routePath: options.routePath, commandId: options.commandId, err: error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
