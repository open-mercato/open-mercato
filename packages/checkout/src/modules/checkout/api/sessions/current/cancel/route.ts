import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { cancelSessionCommand, type CheckoutSessionCancelCommandInput } from '../../../../commands/session'
import { checkoutSessionCancelSchema } from '../../../../data/validators'
import { runCurrentSessionWrite } from '../../../../lib/currentSessionWrite'
import { checkoutTag } from '../../../openapi'
import { buyerWriteErrorDocs, checkoutSessionResponseDocSchema, checkoutSessionTokenHeadersDocSchema } from '../../openapi'

export const metadata = {
  path: '/checkout/sessions/current/cancel',
  POST: { requireAuth: false },
}

/** Cancels an `open` or `awaiting_approval` session; nothing is held, and the cart keeps its approval (X6). */
export async function POST(req: Request) {
  return runCurrentSessionWrite(req, {
    schema: checkoutSessionCancelSchema,
    commandId: cancelSessionCommand.id,
    buildInput: (_body, { session, scope }): CheckoutSessionCancelCommandInput => ({
      sessionId: session.id,
      ...scope,
      reason: 'buyer',
    }),
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Cancel the checkout session',
  methods: {
    POST: {
      summary: 'Cancel the current checkout session',
      headers: checkoutSessionTokenHeadersDocSchema,
      requestBody: { schema: checkoutSessionCancelSchema },
      responses: [{ status: 200, description: 'The canceled session', schema: checkoutSessionResponseDocSchema }],
      errors: buyerWriteErrorDocs(),
    },
  },
}
