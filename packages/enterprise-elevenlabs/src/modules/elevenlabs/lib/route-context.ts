import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest, type OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { ELEVENLABS_BINDING_RESOURCE_KIND, ELEVENLABS_INTEGRATION_ID } from './constants'
import { isElevenLabsEnterpriseEnabled } from './enterprise'
import { isElevenLabsApiError } from './client'
import { isElevenLabsNotConfiguredError, type ElevenLabsClientFactory, type ElevenLabsCredentialsStore } from './credentials'
import {
  buildCrudErrorResponse,
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
} from './authorizedOrgScope'

const logger = createLogger('elevenlabs').child({ component: 'routes' })

type AuthContext = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>

export type ElevenLabsRouteContext = {
  auth: AuthContext
  container: AwilixContainer
  scope: IntegrationScope
  organizationScope: OrganizationScope
  organizationIds: string[]
  em: EntityManager
  credentialsService: ElevenLabsCredentialsStore
  clientFactory: ElevenLabsClientFactory
  translate: (key: string, fallback: string, params?: Record<string, string | number>) => string
}

type IntegrationStateServiceLike = {
  isEnabled: (integrationId: string, scope: IntegrationScope) => Promise<boolean>
}

export function jsonError(status: number, code: string, error: string, extra: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json({ ok: false, code, error, ...extra }, { status })
}

export async function resolveElevenLabsRouteContext(
  req: Request,
  options: { requireIntegrationEnabled?: boolean } = {},
): Promise<{ ok: true; ctx: ElevenLabsRouteContext } | { ok: false; response: Response }> {
  const { translate } = await resolveTranslations()
  if (!isElevenLabsEnterpriseEnabled()) {
    return {
      ok: false,
      response: jsonError(404, 'enterprise_disabled', translate('elevenlabs.errors.enterpriseDisabled', 'ElevenLabs voice agents are not available.')),
    }
  }
  const auth = await getAuthFromRequest(req)
  if (!auth || !normalizeScopeId(auth.sub)) {
    return { ok: false, response: jsonError(401, 'unauthorized', translate('elevenlabs.errors.unauthorized', 'Unauthorized')) }
  }

  const container = (await createRequestContainer()) as AwilixContainer
  let authorized: Awaited<ReturnType<typeof resolveAuthorizedSingleOrgScope>>
  try {
    const rawScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    authorized = await resolveAuthorizedSingleOrgScope({
      container,
      scope: rawScope,
      auth,
      request: req,
      translate,
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return { ok: false, response: buildCrudErrorResponse(error) }
    }
    throw error
  }

  const scope: IntegrationScope = { tenantId: authorized.tenantId, organizationId: authorized.organizationId }
  if (options.requireIntegrationEnabled !== false) {
    const stateService = container.resolve('integrationStateService') as IntegrationStateServiceLike
    const enabled = await stateService.isEnabled(ELEVENLABS_INTEGRATION_ID, scope)
    if (!enabled) {
      return {
        ok: false,
        response: jsonError(409, 'integration_disabled', translate('elevenlabs.errors.integrationDisabled', 'Enable the ElevenLabs integration first.')),
      }
    }
  }
  return {
    ok: true,
    ctx: {
      auth: authorized.scopedAuth,
      container,
      scope,
      organizationScope: authorized.organizationScope,
      organizationIds: authorized.organizationIds,
      em: container.resolve('em') as EntityManager,
      credentialsService: container.resolve('integrationCredentialsService') as ElevenLabsCredentialsStore,
      clientFactory: container.resolve('elevenLabsClientFactory') as ElevenLabsClientFactory,
      translate,
    },
  }
}

export function buildCommandContext(ctx: ElevenLabsRouteContext, req: Request): CommandRuntimeContext {
  return {
    container: ctx.container,
    auth: ctx.auth,
    organizationScope: ctx.organizationScope,
    selectedOrganizationId: ctx.scope.organizationId,
    organizationIds: [...ctx.organizationIds],
    request: req,
  } as CommandRuntimeContext
}

/**
 * Maps known failures to stable codes. ElevenLabs messages are never forwarded verbatim; the
 * upstream status and retry hint are enough for the UI and nothing about the key leaks.
 */
export function handleElevenLabsRouteError(
  error: unknown,
  translate: ElevenLabsRouteContext['translate'],
  operation: string,
): Response {
  if (isCrudHttpError(error)) {
    return buildCrudErrorResponse(error)
  }
  if (isElevenLabsNotConfiguredError(error)) {
    return jsonError(409, 'not_configured', translate('elevenlabs.errors.notConfigured', 'Add the ElevenLabs API key in the Credentials tab first.'))
  }
  if (isElevenLabsApiError(error)) {
    if (error.code === 'rate_limited') {
      return jsonError(429, 'rate_limited', translate('elevenlabs.errors.rateLimited', 'ElevenLabs is rate limiting requests. Try again shortly.'), {
        retryAfter: error.retryAfterSeconds,
      })
    }
    if (error.code === 'not_found') {
      return jsonError(404, 'remote_not_found', translate('elevenlabs.errors.remoteNotFound', 'The ElevenLabs agent or resource no longer exists.'))
    }
    if (error.code === 'unauthorized' || error.code === 'forbidden') {
      return jsonError(502, 'remote_unauthorized', translate('elevenlabs.errors.remoteUnauthorized', 'ElevenLabs rejected the API key.'))
    }
    logger.warn('ElevenLabs request failed', { operation, code: error.code, status: error.status, detailCode: error.detailCode })
    return jsonError(502, 'remote_error', translate('elevenlabs.errors.remoteError', 'ElevenLabs request failed. Try again later.'), {
      upstreamCode: error.code,
      detailCode: error.detailCode,
    })
  }
  logger.error('ElevenLabs route failed', { operation, err: error })
  getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: `elevenlabs.${operation}_failed` })
  return jsonError(500, 'internal_error', translate('elevenlabs.errors.internal', 'Something went wrong. Try again.'))
}

export type RouteParams = { params?: Promise<Record<string, string | undefined>> | Record<string, string | undefined> }

export async function readRouteParam(routeCtx: RouteParams | undefined, name: string): Promise<string | null> {
  const raw = routeCtx?.params
  const params = raw && typeof (raw as Promise<unknown>).then === 'function'
    ? await (raw as Promise<Record<string, string | undefined>>)
    : (raw as Record<string, string | undefined> | undefined)
  const value = params?.[name]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

type CommandBusLike = {
  execute: <TInput, TResult>(commandId: string, options: { input: TInput; ctx: CommandRuntimeContext }) => Promise<{ result: TResult }>
}

/**
 * Runs a binding action command behind the route mutation guards. The guard payload names the
 * binding and the action only, never credentials.
 */
export async function runGuardedBindingCommand<TInput extends { id: string }, TResult>(params: {
  ctx: ElevenLabsRouteContext
  req: Request
  commandId: string
  input: TInput
  operation: string
}): Promise<{ ok: true; result: TResult } | { ok: false; response: Response }> {
  const { ctx, req } = params
  const guarded = await runRouteMutationGuards({
    container: ctx.container,
    req,
    auth: { userId: ctx.auth.sub, tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId },
    input: {
      resourceKind: ELEVENLABS_BINDING_RESOURCE_KIND,
      resourceId: params.input.id,
      operation: 'custom',
      mutationPayload: { action: params.operation },
    },
  })
  if (!guarded.ok) return { ok: false, response: guarded.response }
  try {
    const commandBus = ctx.container.resolve('commandBus') as CommandBusLike
    const { result } = await commandBus.execute<TInput, TResult>(params.commandId, {
      input: params.input,
      ctx: buildCommandContext(ctx, req),
    })
    return { ok: true, result }
  } catch (error) {
    const rejection = getCommandInterceptorHttpRejection(error)
    if (rejection) return { ok: false, response: NextResponse.json(rejection.body, { status: rejection.status }) }
    return { ok: false, response: handleElevenLabsRouteError(error, ctx.translate, params.operation) }
  }
}
