import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isAllOrganizationsSelection } from '@open-mercato/shared/lib/scope/cookies'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { runCustomRouteAfterInterceptors } from '@open-mercato/shared/lib/crud/custom-route-interceptor'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  assertCommandFeatures,
  type CommandFeatureRequirement,
} from '../../commands/featureGuard'
import {
  WMS_UUID_PATTERN,
  assertExplicitBodyTenantId,
  buildWmsCrudErrorResponse,
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  normalizeScopeId,
  organizationScopeRequiredError,
  parseExplicitBodyOrganizationId,
  readJsonObjectBody,
  readSelectedOrganizationCookie,
  resolveAuthorizedOrganizationIdsForSelected,
  resolveAuthorizedWmsTenantId,
  resolveSuperAdminDefaultWmsScope,
  throwIfSelectionRejected,
  verifyUnrestrictedTargetOrganizationBelongsToTenant,
} from '../../lib/authorizedOrgScope'

const logger = createLogger('wms')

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

/**
 * Shared POST helper for WMS custom write routes.
 *
 * Organization scoping:
 * - Resolves organization scope fail-closed through `resolveOrganizationScopeForRequest`
 *   with zero fallback to raw `auth.orgId`.
 * - Rejects unresolved/empty/cross-tenant/feature-rejected scopes with 403, stale
 *   organization selections with 422 `organization_selection_invalid` (without clearing
 *   cookies on writes), and explicit `om_selected_org=__all__` or missing single-org
 *   scope with 400 `organization_scope_required`.
 * - Rejects explicit body `tenantId` mismatches with 403 and blank/non-string body
 *   `tenantId`/`organizationId` values with 400.
 * - When the body includes `organizationId`, validates it against the caller's allowed
 *   organization scope and enforces route-level features in that target organization.
 * - When the body omits `organizationId`, uses the authorized session-selected organization.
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
    if (!auth || !normalizeScopeId(auth.sub) || !normalizeScopeId(auth.tenantId)) {
      throw new CrudHttpError(401, { error: translate('wms.errors.unauthorized', 'Unauthorized') })
    }

    const baseOrganizationScope = resolved
      ? resolved.ctx.organizationScope
      : await resolveOrganizationScopeForRequest({
          container,
          auth,
          request: options.request,
        })

    if (!baseOrganizationScope || isUnresolvedScopeSentinel(baseOrganizationScope)) {
      throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
    }

    const tenantId = resolveAuthorizedWmsTenantId(baseOrganizationScope, auth, translate)
    throwIfSelectionRejected(baseOrganizationScope, options.request, translate)
    if (isExplicitlyEmptyOrganizationScope(baseOrganizationScope)) {
      throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
    }

    const body = readJsonObjectBody(await readJsonSafe<unknown>(options.request, {}))
    assertExplicitBodyTenantId(body, tenantId, translate)
    const bodyOrganizationId = parseExplicitBodyOrganizationId(body, translate)

    const explicitCookie = readSelectedOrganizationCookie(options.request)
    const isAllOrgsCookie = Boolean(explicitCookie && isAllOrganizationsSelection(explicitCookie))

    let effectiveScope = baseOrganizationScope
    let sessionOrganizationId: string | null = null
    if (resolved) {
      const resolvedSelectedId = normalizeScopeId(resolved.ctx.selectedOrganizationId)
      const scopeSelectedId = normalizeScopeId(baseOrganizationScope.selectedId)
      if (resolvedSelectedId && scopeSelectedId && resolvedSelectedId !== scopeSelectedId) {
        throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
      }
      sessionOrganizationId = resolvedSelectedId ?? scopeSelectedId
    } else {
      sessionOrganizationId = normalizeScopeId(baseOrganizationScope.selectedId)
    }

    if (sessionOrganizationId) {
      if (!isOrganizationAllowedByScope(effectiveScope, sessionOrganizationId)) {
        throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
      }
    } else if (!isAllOrgsCookie && !resolved) {
      const superAdminDefault = await resolveSuperAdminDefaultWmsScope({
        container,
        scope: effectiveScope,
        auth,
        tenantId,
        request: options.request,
      })
      if (superAdminDefault) {
        sessionOrganizationId = superAdminDefault.organizationId
        effectiveScope = superAdminDefault.organizationScope
      }
    }

    const bodyHasValidUuidOrg = Boolean(bodyOrganizationId && WMS_UUID_PATTERN.test(bodyOrganizationId))
    if (bodyHasValidUuidOrg && bodyOrganizationId) {
      if (!isOrganizationAllowedByScope(effectiveScope, bodyOrganizationId, { enforceFilterIds: false })) {
        throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
      }
    }

    if (isAllOrgsCookie) {
      throw organizationScopeRequiredError(translate)
    }

    if (bodyHasValidUuidOrg && bodyOrganizationId) {
      await verifyUnrestrictedTargetOrganizationBelongsToTenant({
        container,
        scope: effectiveScope,
        tenantId,
        targetOrganizationId: bodyOrganizationId,
        sessionOrganizationId,
        translate,
      })
    }

    const targetOrganizationId = bodyHasValidUuidOrg ? bodyOrganizationId : sessionOrganizationId

    if (bodyOrganizationId && !bodyHasValidUuidOrg) {
      if (options.requiredFeatureSets?.length && sessionOrganizationId) {
        const preliminaryCtx: CommandRuntimeContext = {
          ...(resolved ? resolved.ctx : { container, request: options.request }),
          auth: { ...auth, tenantId, orgId: sessionOrganizationId },
          organizationScope: effectiveScope,
          selectedOrganizationId: sessionOrganizationId,
          organizationIds: resolveAuthorizedOrganizationIdsForSelected(
            effectiveScope,
            sessionOrganizationId,
            translate,
          ),
        }
        if (resolved?.featureCheckDone !== true) {
          await assertCommandFeatures(preliminaryCtx, options.requiredFeatureSets, {
            tenantId,
            organizationId: sessionOrganizationId,
          })
        }
      }
      throw new CrudHttpError(400, {
        error: translate('wms.errors.validationFailed', 'Validation failed'),
      })
    }

    if (!targetOrganizationId) {
      throw organizationScopeRequiredError(translate)
    }

    const organizationId = targetOrganizationId
    const authorizedOrganizationIds =
      sessionOrganizationId && organizationId === sessionOrganizationId
        ? resolveAuthorizedOrganizationIdsForSelected(effectiveScope, organizationId, translate)
        : [organizationId]

    const scopedAuth = {
      ...auth,
      tenantId,
      orgId: organizationId,
    }
    const ctx: CommandRuntimeContext = resolved
      ? {
          ...resolved.ctx,
          auth: scopedAuth,
          organizationScope: effectiveScope,
          selectedOrganizationId: organizationId,
          organizationIds: authorizedOrganizationIds,
        }
      : {
          container,
          auth: scopedAuth,
          organizationScope: effectiveScope,
          selectedOrganizationId: organizationId,
          organizationIds: authorizedOrganizationIds,
          request: options.request,
        }

    ensureOrganizationScope(ctx, organizationId)

    if (options.requiredFeatureSets?.length) {
      // Enforce route-level OR feature floor before schema parsing, mutation
      // guards, or command record lookups so unauthorized roles always fail
      // closed with 403 regardless of whether a target id exists.
      const alreadyCheckedForScope =
        resolved?.featureCheckDone === true && organizationId === sessionOrganizationId
      if (!alreadyCheckedForScope) {
        await assertCommandFeatures(ctx, options.requiredFeatureSets, {
          tenantId,
          organizationId,
        })
      }
    }

    const actorFields =
      options.bindPerformedByToActor || options.stampAuthenticatedActor
        ? { performedBy: auth.isApiKey && auth.keyId ? auth.keyId : auth.sub }
        : null
    const scopedBody = {
      ...body,
      tenantId,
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
        tenantId,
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
        tenantId,
      },
    })
    return NextResponse.json(intercepted.body, { status: intercepted.statusCode, headers: intercepted.headers })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return buildWmsCrudErrorResponse(error)
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation failed', details: error.issues }, { status: 400 })
    }
    logger.error('custom route failed', { routePath: options.routePath, commandId: options.commandId, err: error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
