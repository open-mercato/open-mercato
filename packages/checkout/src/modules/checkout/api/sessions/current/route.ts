import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { updateSessionCommand, type CheckoutSessionUpdateCommandInput } from '../../../commands/session'
import { checkoutSessionUpdateSchema } from '../../../data/validators'
import { readCheckoutSessionToken, resolveCurrentSession } from '../../../lib/currentSessionRoute'
import { releaseStaleCartHolder } from '../../../lib/staleCartHolder'
import { checkoutSessionRateLimitMessage, runCurrentSessionWrite } from '../../../lib/currentSessionWrite'
import { clearQuotedTotalsAfterCartChange } from '../../../lib/quotedTotalsInvalidation'
import {
  buildCheckoutSessionScopedRateLimitKey,
  checkoutSessionOtherGetRateLimitConfig,
  enforceCheckoutRateLimit,
} from '../../../lib/rateLimiter'
import { checkoutSessionNotFoundResponse, toCheckoutSessionErrorResponse } from '../../../lib/sessionRouteErrors'
import { hashCheckoutSessionToken } from '../../../lib/sessionToken'
import { toCheckoutSessionView } from '../../../lib/sessionView'
import { checkoutTag } from '../../openapi'
import {
  buyerWriteErrorDocs,
  checkoutSessionErrorDocSchema,
  checkoutSessionResponseDocSchema,
  checkoutSessionTokenHeadersDocSchema,
} from '../openapi'

const OTHER_GET_NAMESPACE = 'checkout-session-other-get'

export const metadata = {
  path: '/checkout/sessions/current',
  GET: { requireAuth: false },
  PATCH: { requireAuth: false },
}

/**
 * §13: 120/min per session, fail-open; the session's own PII is returned to its buyer. Quoted
 * totals priced against an older cart version are cleared first (§5.2 cart change).
 */
export async function GET(req: Request) {
  try {
    const container = await createRequestContainer()
    const token = readCheckoutSessionToken(req)
    if (!token) return checkoutSessionNotFoundResponse()
    const limited = await enforceCheckoutRateLimit({
      req,
      container,
      config: checkoutSessionOtherGetRateLimitConfig,
      namespace: OTHER_GET_NAMESPACE,
      errorMessage: await checkoutSessionRateLimitMessage(),
      posture: 'fail-open',
      keyOverride: buildCheckoutSessionScopedRateLimitKey(OTHER_GET_NAMESPACE, hashCheckoutSessionToken(token)),
    })
    if (limited) return limited
    const { session, scope, view: read } = await resolveCurrentSession(container, req, token)
    const view = await releaseStaleCartHolder(container, { cartId: session.cartId, view: read }, scope)
    const em = container.resolve('em') as EntityManager
    const current = await clearQuotedTotalsAfterCartChange(em, session, view.updatedAt)
    return NextResponse.json({ session: toCheckoutSessionView(current, { includePii: true }) })
  } catch (error) {
    return toCheckoutSessionErrorResponse(error)
  }
}

export async function PATCH(req: Request) {
  return runCurrentSessionWrite(req, {
    schema: checkoutSessionUpdateSchema,
    commandId: updateSessionCommand.id,
    buildInput: (patch, { session, scope }): CheckoutSessionUpdateCommandInput => ({
      sessionId: session.id,
      ...scope,
      patch,
    }),
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Current checkout session',
  methods: {
    GET: {
      summary: 'Read the current checkout session',
      headers: checkoutSessionTokenHeadersDocSchema,
      responses: [{ status: 200, description: 'The session', schema: checkoutSessionResponseDocSchema }],
      errors: [
        { status: 404, description: 'Unknown token, binding mismatch, cart gone or another tenant (one body)', schema: checkoutSessionErrorDocSchema },
        { status: 429, description: 'Too many checkout session requests' },
        { status: 503, description: 'Checkout sessions are unavailable', schema: checkoutSessionErrorDocSchema },
      ],
    },
    PATCH: {
      summary: 'Update contact, addresses, consent and terms',
      headers: checkoutSessionTokenHeadersDocSchema,
      requestBody: { schema: checkoutSessionUpdateSchema },
      responses: [{ status: 200, description: 'The updated session', schema: checkoutSessionResponseDocSchema }],
      errors: buyerWriteErrorDocs(),
    },
  },
}
