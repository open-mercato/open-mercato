import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { readCheckoutSessionToken, resolveCurrentSession } from '../../../../lib/currentSessionRoute'
import { checkoutSessionRateLimitMessage } from '../../../../lib/currentSessionWrite'
import { listSessionPaymentMethods } from '../../../../lib/paymentMethods'
import {
  buildCheckoutSessionScopedRateLimitKey,
  checkoutSessionOtherGetRateLimitConfig,
  enforceCheckoutRateLimit,
} from '../../../../lib/rateLimiter'
import { checkoutSessionNotFoundResponse, toCheckoutSessionErrorResponse } from '../../../../lib/sessionRouteErrors'
import { hashCheckoutSessionToken } from '../../../../lib/sessionToken'
import { checkoutTag } from '../../../openapi'
import {
  checkoutPaymentMethodsResponseDocSchema,
  checkoutSessionErrorDocSchema,
  checkoutSessionTokenHeadersDocSchema,
} from '../../openapi'

const OTHER_GET_NAMESPACE = 'checkout-session-other-get'

export const metadata = {
  path: '/checkout/sessions/current/payment-methods',
  GET: { requireAuth: false },
}

/** §5.5, §13: 120/min per session, fail-open; binding and scope checked by `resolveCurrentSession`. */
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
    const { session, scope } = await resolveCurrentSession(container, req, token)
    const methods = await listSessionPaymentMethods(container, scope, session)
    return NextResponse.json({ methods })
  } catch (error) {
    return toCheckoutSessionErrorResponse(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Payment methods for the current checkout session',
  methods: {
    GET: {
      summary: 'List the payment methods the current session can use',
      description:
        'Every configured payment gateway of the organization that supports the session currency; a pay-link session lists only its link\'s provider. `on_account` and `request_quote` are not offered yet.',
      headers: checkoutSessionTokenHeadersDocSchema,
      responses: [{ status: 200, description: 'The payment methods', schema: checkoutPaymentMethodsResponseDocSchema }],
      errors: [
        { status: 404, description: 'Unknown token, binding mismatch, cart gone or another tenant (one body)', schema: checkoutSessionErrorDocSchema },
        { status: 429, description: 'Too many checkout session requests', schema: rateLimitErrorSchema },
        { status: 503, description: 'Checkout sessions are unavailable', schema: checkoutSessionErrorDocSchema },
      ],
    },
  },
}
