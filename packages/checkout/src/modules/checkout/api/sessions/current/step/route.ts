import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { updateSessionCommand, type CheckoutSessionUpdateCommandInput } from '../../../../commands/session'
import { checkoutSessionStepSchema } from '../../../../data/validators'
import { runCurrentSessionWrite } from '../../../../lib/currentSessionWrite'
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

/** §5.2 navigation: backward is always allowed; a forward move validates every step it leaves. */
export async function POST(req: Request) {
  return runCurrentSessionWrite(req, {
    schema: checkoutSessionStepSchema,
    commandId: updateSessionCommand.id,
    buildInput: ({ to }, { session, scope }): CheckoutSessionUpdateCommandInput => ({
      sessionId: session.id,
      ...scope,
      patch: {},
      step: to,
    }),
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
