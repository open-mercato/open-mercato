import { resolveCurrency, restoreMoney } from '@open-mercato/shared/lib/money'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { updateSessionCommand, type CheckoutSessionUpdateCommandInput } from '../../../../commands/session'
import { checkoutSessionStepSchema } from '../../../../data/validators'
import type { ResolvedCurrentSession } from '../../../../lib/currentSessionRoute'
import { runCurrentSessionWrite, type RequestContainer } from '../../../../lib/currentSessionWrite'
import { loadPricingInput, priceDelivery, toPricedOption } from '../../../../lib/deliveryPricing'
import { validateStepMove } from '../../../../lib/sessionSteps'
import { readStoredShippingMethod } from '../../../../lib/sessionView'
import { checkoutTag } from '../../../openapi'
import {
  buyerWriteErrorDocs,
  checkoutSessionErrorDocSchema,
  checkoutSessionResponseDocSchema,
  checkoutSessionTokenHeadersDocSchema,
} from '../../openapi'

export const metadata = {
  path: '/checkout/sessions/current/step',
  POST: { requireAuth: false },
}

/**
 * §5.2 review entry: the totals are re-priced from the STORED method (the rate is not re-quoted;
 * submit re-validates it), so a cart change since the selection shows up before the buyer
 * confirms. Without a stored method or with an incomplete earlier step the command answers 422.
 */
async function repriceForReview(
  container: RequestContainer,
  { session, scope }: ResolvedCurrentSession,
): Promise<CheckoutSessionUpdateCommandInput['quotedTotals']> {
  const stored = readStoredShippingMethod(session.shippingMethod)
  if (!stored || validateStepMove(session, 'review').incomplete.length > 0) return undefined
  const currency = typeof stored.cost === 'string'
    ? await resolveCurrency(container, { code: session.currencyCode, ...scope })
    : restoreMoney(stored.cost).currency
  const pricingInput = await loadPricingInput(container, scope, session.cartId)
  const price = await priceDelivery(container, {
    pricingInput,
    option: toPricedOption(stored, currency),
    currency,
    scope: { ...scope, sessionId: session.id },
  })
  if (!price.quotedTotals) return undefined
  return { value: price.quotedTotals, pricedAgainstUpdatedAt: (session.updatedAt ?? new Date()).toISOString() }
}

/** §5.2 navigation: backward is always allowed; a forward move validates every step it leaves. */
export async function POST(req: Request) {
  return runCurrentSessionWrite(req, {
    schema: checkoutSessionStepSchema,
    commandId: updateSessionCommand.id,
    buildInput: async ({ to }, resolved, container): Promise<CheckoutSessionUpdateCommandInput> => {
      const quotedTotals = to === 'review' ? await repriceForReview(container, resolved) : undefined
      return {
        sessionId: resolved.session.id,
        ...resolved.scope,
        patch: {},
        step: to,
        ...(quotedTotals ? { quotedTotals } : {}),
      }
    },
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Checkout session step navigation',
  methods: {
    POST: {
      summary: 'Move the current checkout session to another step',
      headers: checkoutSessionTokenHeadersDocSchema,
      requestBody: { schema: checkoutSessionStepSchema },
      responses: [{ status: 200, description: 'The session at its new step', schema: checkoutSessionResponseDocSchema }],
      errors: buyerWriteErrorDocs([
        { status: 422, description: 'A step before the target is incomplete (steps_incomplete, details.steps)', schema: checkoutSessionErrorDocSchema },
      ]),
    },
  },
}
