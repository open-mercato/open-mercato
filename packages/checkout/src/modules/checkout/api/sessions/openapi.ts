import { z } from 'zod'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { OpenApiResponseDoc } from '@open-mercato/shared/lib/openapi/types'
import { checkoutSessionAddressSchema } from '../../data/validators'
import { CHECKOUT_SESSION_STEPS } from '../../lib/sessionSteps'

const stepSchema = z.enum(CHECKOUT_SESSION_STEPS)
const statusSchema = z.enum(['open', 'awaiting_approval', 'submitting', 'awaiting_payment', 'completed', 'failed', 'canceled', 'expired'])

export const checkoutSessionViewDocSchema = z.object({
  id: z.uuid(),
  status: statusSchema,
  step: stepSchema,
  channel: z.string(),
  cartId: z.uuid(),
  storeId: z.uuid().nullable(),
  linkId: z.uuid().nullable(),
  currencyCode: z.string(),
  locale: z.string().nullable(),
  customerId: z.uuid().nullable(),
  customerUserId: z.uuid().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  shippingAddress: checkoutSessionAddressSchema.nullable(),
  billingAddress: checkoutSessionAddressSchema.nullable(),
  billingSameAsShipping: z.boolean(),
  shippingMethod: z.record(z.string(), z.unknown()).nullable(),
  quotedTotals: z.record(z.string(), z.unknown()).nullable(),
  paymentMethodCode: z.string().nullable(),
  purchaseOrderNumber: z.string().nullable(),
  requiredSteps: z.array(stepSchema),
  completedSteps: z.array(stepSchema),
  availableTransitions: z.array(stepSchema),
  invalidation: z.object({ reason: z.enum(['address_changed', 'cart_changed']) }).nullable(),
  submitAttempt: z.number().int(),
  submitProgress: z.string().nullable(),
  outcomeKind: z.enum(['order', 'quote']).nullable(),
  salesOrderId: z.uuid().nullable(),
  salesQuoteId: z.uuid().nullable(),
  failureCode: z.string().nullable(),
  termsAcceptedAt: z.string().nullable(),
  consentFlags: z.record(z.string(), z.boolean()).nullable(),
  expiresAt: z.string(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const checkoutSessionResponseDocSchema = z.object({ session: checkoutSessionViewDocSchema })

export const checkoutSessionErrorDocSchema = z.object({
  error: z.string(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
})

export const checkoutSessionTokenHeadersDocSchema = z.object({
  'X-Checkout-Session-Token': z.string(),
})

/** The refusals every buyer write documents (§9.2, §13). */
export function buyerWriteErrorDocs(extra: OpenApiResponseDoc[] = []): OpenApiResponseDoc[] {
  return [
    { status: 400, description: 'The body fails its schema (invalid_request)', schema: checkoutSessionErrorDocSchema },
    { status: 404, description: 'Unknown token, binding mismatch, cart gone or another tenant (one body)', schema: checkoutSessionErrorDocSchema },
    { status: 409, description: 'The session is not open, or the optimistic-lock token is stale', schema: checkoutSessionErrorDocSchema },
    ...extra,
    { status: 429, description: 'Too many checkout session requests', schema: rateLimitErrorSchema },
    { status: 503, description: 'Checkout sessions are unavailable, or rate limiting could not be enforced', schema: checkoutSessionErrorDocSchema },
  ]
}
