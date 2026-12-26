import { NextResponse } from 'next/server'
import { runRouteMutationGuards, type RouteMutationGuardOperation } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { resolveErrorTranslate } from '../lib/errorTranslate'
import { checkRateLimit } from '../lib/rateLimiter'
import type { RequestContext } from './routeHelpers'

export function guardInboxMutation(
  req: Request,
  ctx: RequestContext,
  entity: 'inbox_email' | 'inbox_proposal' | 'inbox_proposal_action' | 'inbox_settings',
  resourceId: string | null,
  operation: RouteMutationGuardOperation = 'custom',
) {
  return runRouteMutationGuards({
    container: ctx.container,
    req,
    auth: { ...ctx.scope, userId: ctx.userId },
    input: { resourceKind: `inbox_ops:${entity}`, resourceId, operation },
    legacyOperation: operation,
  })
}

export async function limitInboxGeneration(ctx: RequestContext) {
  const limiter = tryResolve<RateLimiterService>(ctx.container, 'rateLimiterService')
  const result = await checkRateLimit(null, `generation:${ctx.tenantId}:${ctx.organizationId}:${ctx.userId}`,
    ctx.tenantId, undefined, limiter)
  if (result.allowed) return null
  const translate = await resolveErrorTranslate()
  return NextResponse.json({ error: translate('inbox_ops.errors.rateLimitExceeded', 'Rate limit exceeded') }, {
    status: 429, headers: { 'Retry-After': String(result.retryAfterSeconds ?? 60) },
  })
}
