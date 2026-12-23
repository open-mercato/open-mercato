import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { updateSessionCommand, type CheckoutSessionUpdateCommandInput } from '../../../../commands/session'
import { checkoutSessionPaymentSelectSchema } from '../../../../data/validators'
import { runCurrentSessionWrite } from '../../../../lib/currentSessionWrite'
import { listSessionPaymentMethods, paymentMethodCode } from '../../../../lib/paymentMethods'
import { checkoutTag } from '../../../openapi'
import {
  buyerWriteErrorDocs,
  checkoutSessionErrorDocSchema,
  checkoutSessionResponseDocSchema,
  checkoutSessionTokenHeadersDocSchema,
} from '../../openapi'

export const metadata = {
  path: '/checkout/sessions/current/payment',
  POST: { requireAuth: false },
}

function paymentMethodUnavailableError(): CrudHttpError {
  return new CrudHttpError(422, {
    error: '[internal] the payment method is not offered to this checkout session',
    code: 'payment_method_unavailable',
  })
}

/** §5.5: the code must be one the session lists right now; a change clears the quoted totals. */
export async function POST(req: Request) {
  return runCurrentSessionWrite(req, {
    schema: checkoutSessionPaymentSelectSchema,
    commandId: updateSessionCommand.id,
    buildInput: async ({ paymentMethodCode: code }, { session, scope }, container): Promise<CheckoutSessionUpdateCommandInput> => {
      const methods = await listSessionPaymentMethods(container, scope, session)
      if (!methods.some((method) => paymentMethodCode(method) === code)) throw paymentMethodUnavailableError()
      return { sessionId: session.id, ...scope, patch: {}, paymentMethodCode: code }
    },
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Checkout session payment selection',
  methods: {
    POST: {
      summary: 'Select a payment method for the current checkout session',
      description: 'The body names a `paymentMethodCode` from GET /payment-methods (a gateway provider key). A change clears `quotedTotals`.',
      headers: checkoutSessionTokenHeadersDocSchema,
      requestBody: { schema: checkoutSessionPaymentSelectSchema },
      responses: [{ status: 200, description: 'The session with the selected payment method', schema: checkoutSessionResponseDocSchema }],
      errors: buyerWriteErrorDocs([
        { status: 422, description: 'The method is not offered to this session (payment_method_unavailable)', schema: checkoutSessionErrorDocSchema },
      ]),
    },
  },
}
