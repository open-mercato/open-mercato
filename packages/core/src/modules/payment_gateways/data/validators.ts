import { z } from 'zod'
import { moneyInputSchema, moneySnapshotSchema } from '@open-mercato/shared/lib/money'
import { decimalToNumber, decimalToString, isDecimalInput, toDecimal } from '@open-mercato/shared/lib/decimal'

/**
 * A positive amount sent as a JSON number or as a decimal string. The parsed value stays a
 * `number` (float copy); routes keep the exact digits through `withExactAmounts`.
 */
const positiveAmountSchema = z
  .union([z.number(), z.string()], { error: 'payment_gateways.errors.amountInvalid' })
  .superRefine((value, ctx) => {
    if (!isDecimalInput(value)) {
      ctx.addIssue({ code: 'custom', message: 'payment_gateways.errors.amountInvalid' })
      return
    }
    if (!toDecimal(value).gt(0)) {
      ctx.addIssue({ code: 'custom', message: 'payment_gateways.errors.amountMustBePositive' })
      return
    }
    if (!(decimalToNumber(value) > 0)) {
      ctx.addIssue({ code: 'custom', message: 'payment_gateways.errors.amountInvalid' })
    }
  })
  .transform((value) => decimalToNumber(value))

const unifiedPaymentStatusSchema = z.enum([
  'pending',
  'authorized',
  'captured',
  'partially_captured',
  'refunded',
  'partially_refunded',
  'cancelled',
  'failed',
  'expired',
  'unknown',
])

export const createSessionSchema = z.object({
  providerKey: z.string().min(1),
  paymentMethodId: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  amount: positiveAmountSchema,
  currencyCode: z.string().min(3).max(3),
  captureMethod: z.enum(['automatic', 'manual']).default('automatic'),
  description: z.string().max(500).optional(),
  successUrl: z.string().url().optional(),
  cancelUrl: z.string().url().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  presentation: z.object({
    mode: z.enum(['auto', 'embedded', 'redirect']).optional(),
    rendererKey: z.string().min(1).optional(),
    rendererSettings: z.record(z.string(), z.unknown()).optional(),
  }).optional(),
})

export type CreateSessionPayload = z.infer<typeof createSessionSchema>

export const captureSchema = z.object({
  transactionId: z.string().uuid(),
  amount: positiveAmountSchema.optional(),
  operationId: z.string().trim().min(1).max(200).optional(),
})

export type CapturePayload = z.infer<typeof captureSchema>

export const refundSchema = z.object({
  transactionId: z.string().uuid(),
  amount: positiveAmountSchema.optional(),
  reason: z.string().max(200).optional(),
  operationId: z.string().trim().min(1).max(200).optional(),
})

export type RefundPayload = z.infer<typeof refundSchema>

export const cancelSchema = z.object({
  transactionId: z.string().uuid(),
  reason: z.string().max(200).optional(),
  operationId: z.string().trim().min(1).max(200).optional(),
})

export type CancelPayload = z.infer<typeof cancelSchema>

export const getStatusSchema = z.object({
  transactionId: z.string().uuid(),
})

export type GetStatusPayload = z.infer<typeof getStatusSchema>

export const listTransactionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(200).optional(),
  providerKey: z.string().trim().min(1).max(100).optional(),
  status: unifiedPaymentStatusSchema.optional(),
  sortField: z.enum(['createdAt', 'updatedAt', 'unifiedStatus', 'amount', 'providerKey']).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
})

export type ListTransactionsQuery = z.infer<typeof listTransactionsQuerySchema>

const positiveMoneyAmountSchema = z
  .string({ error: 'payment_gateways.errors.amountInvalid' })
  .superRefine((value, ctx) => {
    if (!isDecimalInput(value)) {
      ctx.addIssue({ code: 'custom', message: 'payment_gateways.errors.amountInvalid' })
      return
    }
    if (!toDecimal(value).gt(0)) {
      ctx.addIssue({ code: 'custom', message: 'payment_gateways.errors.amountMustBePositive' })
    }
  })
  .transform((value) => decimalToString(value))

const positiveMoneyInputSchema = moneyInputSchema.extend({
  amount: positiveMoneyAmountSchema,
})

export const reconciliationResolutionSchema = z.object({
  refundReference: z.string().trim().min(1).max(200),
  refund: positiveMoneyInputSchema,
  confirmedAt: z.string().datetime(),
  confirmed: z.literal(true),
})

export const reconciliationStateSchema = z.object({
  version: z.literal(1),
  status: z.enum(['required', 'resolved']),
  detectedAt: z.string().datetime(),
  observedStatus: z.enum(['cancelled', 'failed', 'expired']),
  resolution: reconciliationResolutionSchema.extend({
    refund: moneySnapshotSchema,
    actorUserId: z.string().min(1),
    recordedAt: z.string().datetime(),
  }).nullable(),
})

export const reconciliationRecordSchema = reconciliationStateSchema.extend({
  capture: positiveMoneyInputSchema,
})

export const listReconciliationsSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['required', 'resolved']).default('required'),
})

export type ReconciliationResolution = z.infer<typeof reconciliationResolutionSchema>
export type ReconciliationState = z.infer<typeof reconciliationStateSchema>
export type ReconciliationRecord = z.infer<typeof reconciliationRecordSchema>
