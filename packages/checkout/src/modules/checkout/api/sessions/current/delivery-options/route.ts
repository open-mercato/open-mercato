import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { serializeMoney, type MoneyInput } from '@open-mercato/shared/lib/money'
import type { CheckoutSessionAddress } from '../../../../data/validators'
import { readCheckoutSessionToken, resolveCurrentSession } from '../../../../lib/currentSessionRoute'
import { checkoutSessionRateLimitMessage } from '../../../../lib/currentSessionWrite'
import { hashCarrierAddress, hashCartForDeliveryCache, toCarrierAddress } from '../../../../lib/deliveryAddress'
import { getOrComputeDeliveryOptions } from '../../../../lib/deliveryRateCache'
import { computeDeliveryOptions, type QuotedDeliveryOption } from '../../../../lib/deliveryRateQuote'
import {
  buildCheckoutSessionScopedRateLimitKey,
  checkoutDeliveryOptionsRateLimitConfig,
  enforceCheckoutRateLimit,
} from '../../../../lib/rateLimiter'
import { checkoutSessionNotFoundResponse, toCheckoutSessionErrorResponse } from '../../../../lib/sessionRouteErrors'
import { hashCheckoutSessionToken } from '../../../../lib/sessionToken'
import { checkoutTag } from '../../../openapi'
import {
  checkoutDeliveryOptionsResponseDocSchema,
  checkoutSessionErrorDocSchema,
  checkoutSessionTokenHeadersDocSchema,
} from '../../openapi'

const DELIVERY_OPTIONS_NAMESPACE = 'checkout-delivery-options'

export const metadata = {
  path: '/checkout/sessions/current/delivery-options',
  GET: { requireAuth: false },
}

type DeliveryOptionResponse = Omit<QuotedDeliveryOption, 'labelKey' | 'taxRate' | 'cost'> & { cost: MoneyInput; currencyCode: string }

function toResponseOption(option: QuotedDeliveryOption, translate: (key: string, fallback?: string) => string): DeliveryOptionResponse {
  return {
    deliveryMethodCode: option.deliveryMethodCode,
    providerKey: option.providerKey,
    serviceCode: option.serviceCode,
    label: option.labelKey ? translate(option.labelKey, option.labelKey) : option.label,
    cost: serializeMoney(option.cost),
    currencyCode: option.cost.currency.code,
    estimatedDays: option.estimatedDays,
    source: option.source,
  }
}

function toCartVersion(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

/** §5.3, §13: 30/min per session (keyed by the token hash), fail-closed; binding and scope checked by `resolveCurrentSession`. */
export async function GET(req: Request) {
  try {
    const container = await createRequestContainer()
    const token = readCheckoutSessionToken(req)
    if (!token) return checkoutSessionNotFoundResponse()
    const limited = await enforceCheckoutRateLimit({
      req,
      container,
      config: checkoutDeliveryOptionsRateLimitConfig,
      namespace: DELIVERY_OPTIONS_NAMESPACE,
      errorMessage: await checkoutSessionRateLimitMessage(),
      posture: 'fail-closed',
      keyOverride: buildCheckoutSessionScopedRateLimitKey(DELIVERY_OPTIONS_NAMESPACE, hashCheckoutSessionToken(token)),
    })
    if (limited) return limited
    const { session, scope, view, storeContext } = await resolveCurrentSession(container, req, token)
    const shippingAddress = (session.shippingAddress as CheckoutSessionAddress | null | undefined) ?? null
    const destination = toCarrierAddress(shippingAddress)
    const addressHash = destination ? hashCarrierAddress(destination) : null
    const cartHash = hashCartForDeliveryCache({ cartId: session.cartId, updatedAt: toCartVersion(view.updatedAt) })
    const options = await getOrComputeDeliveryOptions(
      container,
      { ...scope, sessionId: session.id },
      addressHash,
      cartHash,
      () =>
        computeDeliveryOptions(container, {
          session: {
            id: session.id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            storeId: session.storeId ?? null,
            currencyCode: session.currencyCode,
            shippingAddress,
          },
          storeContext,
        }),
    )
    const { translate } = await resolveTranslations()
    return NextResponse.json({
      options: options.map((option) => toResponseOption(option, translate)),
      evaluatedAt: new Date().toISOString(),
    })
  } catch (error) {
    return toCheckoutSessionErrorResponse(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Delivery options for the current checkout session',
  methods: {
    GET: {
      summary: 'Quote delivery rates for the current address and cart',
      description:
        'Carrier rates from the organization\'s enabled shipping integrations (primary warehouse origin, one default parcel), otherwise the store flat rate. Each `cost` is a net money amount (`{ amount, currencyCode }`) in the session currency; precision comes from /api/currencies/currencies.',
      headers: checkoutSessionTokenHeadersDocSchema,
      responses: [{ status: 200, description: 'The delivery options', schema: checkoutDeliveryOptionsResponseDocSchema }],
      errors: [
        { status: 404, description: 'Unknown token, binding mismatch, cart gone or another tenant (one body)', schema: checkoutSessionErrorDocSchema },
        { status: 422, description: 'No carrier rate and no flat rate for this session (delivery_unavailable)', schema: checkoutSessionErrorDocSchema },
        { status: 429, description: 'Too many delivery rate requests', schema: rateLimitErrorSchema },
        { status: 503, description: 'Checkout sessions are unavailable, or rate limiting could not be enforced', schema: checkoutSessionErrorDocSchema },
      ],
    },
  },
}
