import { NextResponse } from 'next/server'
import type { ZodType } from 'zod'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CHECKOUT_SESSION_RESOURCE_KIND } from '../commands/session'
import type { CheckoutSession } from '../data/entities'
import {
  readCheckoutSessionToken,
  resolveCurrentSession,
  type CheckoutSessionScope,
  type ResolvedCurrentSession,
} from './currentSessionRoute'
import {
  buildCheckoutSessionScopedRateLimitKey,
  checkoutSessionMutateIpRateLimitConfig,
  checkoutSessionMutateSessionRateLimitConfig,
  enforceCheckoutRateLimit,
} from './rateLimiter'
import { checkoutSessionNotFoundResponse, toCheckoutSessionErrorResponse } from './sessionRouteErrors'
import { hashCheckoutSessionToken } from './sessionToken'
import { toCheckoutSessionView } from './sessionView'

const MUTATE_SESSION_NAMESPACE = 'checkout-session-mutate'
const MUTATE_IP_NAMESPACE = 'checkout-session-mutate-ip'

export type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>

/** Buyer routes carry no staff auth; the command context is scoped to the session's organization. */
export function buildBuyerCommandContext(
  container: RequestContainer,
  request: Request,
  scope: CheckoutSessionScope,
): CommandRuntimeContext {
  return {
    container,
    auth: null,
    tenantId: scope.tenantId,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
    request,
  }
}

export async function checkoutSessionRateLimitMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('checkout.sessions.errors.rate_limited', 'checkout.sessions.errors.rate_limited')
}

/** §13: every `/current` write takes the per-session bucket (keyed by the token hash), then the per-IP one; both fail closed. */
export async function enforceCurrentSessionWriteLimits(
  request: Request,
  container: RequestContainer,
  tokenHash: string,
): Promise<NextResponse | null> {
  const errorMessage = await checkoutSessionRateLimitMessage()
  const perSession = await enforceCheckoutRateLimit({
    req: request,
    container,
    config: checkoutSessionMutateSessionRateLimitConfig,
    namespace: MUTATE_SESSION_NAMESPACE,
    errorMessage,
    posture: 'fail-closed',
    keyOverride: buildCheckoutSessionScopedRateLimitKey(MUTATE_SESSION_NAMESPACE, tokenHash),
  })
  if (perSession) return perSession
  return enforceCheckoutRateLimit({
    req: request,
    container,
    config: checkoutSessionMutateIpRateLimitConfig,
    namespace: MUTATE_IP_NAMESPACE,
    errorMessage,
    posture: 'fail-closed',
    noClientIpKey: buildCheckoutSessionScopedRateLimitKey(MUTATE_IP_NAMESPACE, tokenHash),
  })
}

/**
 * The order of every `/current` write (§9, §13): the limits, the session and its live-cart
 * binding, the strict body, the mutation guards, the input (where a route prices outside the
 * command's row lock), the command, the guards' after-success hooks.
 */
export async function runCurrentSessionWrite<TBody, TInput>(
  request: Request,
  options: {
    schema: ZodType<TBody>
    commandId: string
    buildInput: (body: TBody, resolved: ResolvedCurrentSession, container: RequestContainer) => TInput | Promise<TInput>
  },
): Promise<Response> {
  try {
    const container = await createRequestContainer()
    const token = readCheckoutSessionToken(request)
    if (!token) return checkoutSessionNotFoundResponse()

    const limited = await enforceCurrentSessionWriteLimits(request, container, hashCheckoutSessionToken(token))
    if (limited) return limited

    const resolved = await resolveCurrentSession(container, request, token)
    const body = options.schema.parse(await readJsonSafe<unknown>(request, {}))

    const guarded = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        userId: resolved.view.customerUserId ?? 'anonymous',
        tenantId: resolved.scope.tenantId,
        organizationId: resolved.scope.organizationId,
        userFeatures: [],
      },
      input: {
        resourceKind: CHECKOUT_SESSION_RESOURCE_KIND,
        resourceId: resolved.session.id,
        operation: 'update',
        mutationPayload: body && typeof body === 'object' ? (body as Record<string, unknown>) : null,
      },
    })
    if (!guarded.ok) return guarded.response

    const input = await options.buildInput(body, resolved, container)
    const commandBus = container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<TInput, { session: CheckoutSession }>(options.commandId, {
      input,
      ctx: buildBuyerCommandContext(container, request, resolved.scope),
    })
    await guarded.runAfterSuccess()
    return NextResponse.json({ session: toCheckoutSessionView(result.session, { includePii: true }) })
  } catch (error) {
    return toCheckoutSessionErrorResponse(error)
  }
}
