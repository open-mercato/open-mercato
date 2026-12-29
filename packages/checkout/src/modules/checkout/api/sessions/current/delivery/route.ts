import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { updateSessionCommand, type CheckoutSessionUpdateCommandInput } from '../../../../commands/session'
import { checkoutSessionDeliverySelectSchema } from '../../../../data/validators'
import { runCurrentSessionWrite } from '../../../../lib/currentSessionWrite'
import { loadPricingInput, priceDelivery, toStoredShippingMethod } from '../../../../lib/deliveryPricing'
import { deliveryUnavailableError } from '../../../../lib/deliveryRateQuote'
import { resolveSessionDeliveryOptions } from '../../../../lib/sessionDeliveryOptions'
import { checkoutTag } from '../../../openapi'
import {
  buyerWriteErrorDocs,
  checkoutSessionErrorDocSchema,
  checkoutSessionResponseDocSchema,
  checkoutSessionTokenHeadersDocSchema,
} from '../../openapi'

export const metadata = {
  path: '/checkout/sessions/current/delivery',
  POST: { requireAuth: false },
}

/**
 * §5.3/§5.4: the buyer names a method code; the price comes from the options just offered and
 * from `sales` and `promotions`, never from the body. Pricing runs before the command's row lock;
 * the command refuses it with `409` when the session changed in between.
 */
export async function POST(req: Request) {
  return runCurrentSessionWrite(req, {
    schema: checkoutSessionDeliverySelectSchema,
    commandId: updateSessionCommand.id,
    buildInput: async ({ deliveryMethodCode }, resolved, container): Promise<CheckoutSessionUpdateCommandInput> => {
      const { session, scope } = resolved
      const options = await resolveSessionDeliveryOptions(container, resolved)
      const option = options.find((candidate) => candidate.deliveryMethodCode === deliveryMethodCode)
      if (!option) throw deliveryUnavailableError()
      const pricingInput = await loadPricingInput(container, scope, session.cartId)
      const now = new Date()
      const price = await priceDelivery(container, {
        pricingInput,
        option,
        currency: option.cost.currency,
        scope: { ...scope, sessionId: session.id },
        now,
      })
      const { translate } = await resolveTranslations()
      const label = option.labelKey ? translate(option.labelKey, option.labelKey) : option.label
      return {
        sessionId: session.id,
        ...scope,
        patch: {},
        delivery: {
          shippingMethod: toStoredShippingMethod(option, label, now),
          quotedTotals: price.quotedTotals,
          pricedAgainstUpdatedAt: (session.updatedAt ?? now).toISOString(),
        },
      }
    },
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Checkout session delivery selection',
  methods: {
    POST: {
      summary: 'Select a delivery method for the current checkout session',
      description:
        'The body names a `deliveryMethodCode` from the current delivery options; the price, the delivery promotion and `quotedTotals` are computed on the server. `deliveryWindowId` is not accepted yet.',
      headers: checkoutSessionTokenHeadersDocSchema,
      requestBody: { schema: checkoutSessionDeliverySelectSchema },
      responses: [{ status: 200, description: 'The session with the selected method and its quoted totals', schema: checkoutSessionResponseDocSchema }],
      errors: buyerWriteErrorDocs([
        { status: 422, description: 'The code is not one of the current delivery options (delivery_unavailable)', schema: checkoutSessionErrorDocSchema },
      ]),
    },
  },
}
