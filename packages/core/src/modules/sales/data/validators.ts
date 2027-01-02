import { DEFAULT_QUOTE_VALID_FOR_DAYS, MAX_QUOTE_VALID_FOR_DAYS } from '../lib/quoteValidity'
import { z } from 'zod'
import { amountComparisonTolerance, withDecimalCaps, resolveExactDecimal, toDecimal } from '@open-mercato/shared/lib/decimal'
import { moneySnapshotSchema } from '@open-mercato/shared/lib/money'
import {
  createDictionaryEntrySchema,
  updateDictionaryEntrySchema,
} from '@open-mercato/core/modules/dictionaries/data/validators'
import { getPaymentProvider, getShippingProvider } from '../lib/providers'
import { recurrenceInputSchema } from '../lib/recurrenceInput'

export {
  SALES_RECURRENCE_MAX_PERIOD_COUNT,
  recurrenceInputSchema,
  type RecurrenceInput,
} from '../lib/recurrenceInput'
import { canonicalizeUnitCode, isValidReferenceUnitCode } from '@open-mercato/shared/lib/units/unitCodes'
import { isValidPhoneNumber } from '@open-mercato/shared/lib/phone'
import { addressCustomValuesSchema } from '@open-mercato/core/modules/entities/lib/addressCustomValuesSchema'

export const SALES_PHONE_INVALID_MESSAGE_KEY = 'customers.people.form.primaryPhone.invalid'

export const SALES_AMOUNT_INVALID_MESSAGE_KEY = 'sales.errors.amount_invalid'

const workflowStatusValuesSchema = z.array(z.string().trim().min(1).max(120)).max(100)

export const salesDocumentWorkflowPolicySchema = z.object({
  allowedOrderStatuses: z.object({
    return: workflowStatusValuesSchema,
    shipment: workflowStatusValuesSchema,
    invoice: workflowStatusValuesSchema,
  }),
  returnableShipmentStatuses: workflowStatusValuesSchema,
})

const optionalPhoneField = (max = 50) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((val) => isValidPhoneNumber(val), { message: SALES_PHONE_INVALID_MESSAGE_KEY })
    .optional()

const optionalNullablePhoneField = (max = 50) =>
  z
    .union([
      z
        .string()
        .trim()
        .max(max)
        .refine((val) => isValidPhoneNumber(val), { message: SALES_PHONE_INVALID_MESSAGE_KEY }),
      z.literal(''),
      z.null(),
    ])
    .optional()

export const customerSnapshotSchema = z
  .object({
    customer: z
      .object({
        primaryPhone: optionalNullablePhoneField(),
      })
      .passthrough()
      .nullable()
      .optional(),
    contact: z.unknown().optional(),
  })
  .passthrough()

const uuid = () => z.string().uuid()

const scoped = z.object({
  organizationId: uuid(),
  tenantId: uuid(),
})

const currencyCode = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, 'currency code must be a three-letter ISO code')

const decimal = (opts?: { min?: number; max?: number; message?: string; intMessage?: string }) => {
  let schema = z.coerce.number()
  if (typeof opts?.min === 'number') schema = schema.min(opts.min)
  if (typeof opts?.max === 'number') schema = schema.max(opts.max, opts.message)
  if (opts?.intMessage) schema = schema.int(opts.intMessage)
  return withDecimalCaps(schema, SALES_AMOUNT_INVALID_MESSAGE_KEY)
}

const MAX_QUANTITY = 999_999_999

const percentage = () => decimal({ min: 0, max: 100 })

const jsonRecord = z.record(z.string(), z.unknown())

const metadata = jsonRecord.optional()
const providerSettings = jsonRecord.optional()

const channelCodeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9\-_]+$/)
  .max(120)

const numberFormatSchema = z.string().trim().min(1).max(191)
const statusListSchema = z
  .array(z.string().trim().min(1).max(120))
  .max(200)
  .optional()
  .nullable()

export const quoteValidityDaysSchema = z.coerce.number().int().min(1).max(MAX_QUOTE_VALID_FOR_DAYS)
export const quoteValiditySettingsSchema = z.object({ defaultQuoteValidityDays: quoteValidityDaysSchema })
export const quoteValiditySettingsResponseSchema = quoteValiditySettingsSchema.extend({ updatedAt: z.string().nullable() })
export type QuoteValiditySettings = z.infer<typeof quoteValiditySettingsResponseSchema>
export const quoteValiditySettingsSaveSchema = scoped.extend(quoteValiditySettingsSchema.shape)
export type QuoteValiditySettingsSaveInput = z.infer<typeof quoteValiditySettingsSaveSchema>

export const buyerPriceQuerySchema = z.object({
  kind: z.enum(['order', 'quote']),
  customerId: uuid(),
  channelId: uuid().optional(),
  currencyCode,
  productId: uuid(),
  variantId: uuid().optional(),
  quantity: z.coerce.number().positive().max(1_000_000_000),
})
export type BuyerPriceQuery = z.infer<typeof buyerPriceQuerySchema>
export const buyerPriceResponseSchema = z.object({
  price: z.object({ priceId: z.string().uuid(), priceMode: z.enum(['net', 'gross']) }).nullable(),
})
export type BuyerPriceResponse = z.infer<typeof buyerPriceResponseSchema>

export const salesSettingsUpsertSchema = scoped.extend({
  orderNumberFormat: numberFormatSchema,
  quoteNumberFormat: numberFormatSchema,
  orderNextNumber: z.coerce.number().int().min(1).max(1_000_000_000).optional(),
  quoteNextNumber: z.coerce.number().int().min(1).max(1_000_000_000).optional(),
  orderCustomerEditableStatuses: statusListSchema,
  orderAddressEditableStatuses: statusListSchema,
})

export type SalesSettingsUpsertInput = z.infer<typeof salesSettingsUpsertSchema>

export const salesEditingSettingsSchema = scoped.extend({
  orderNumberFormat: numberFormatSchema.optional(),
  quoteNumberFormat: numberFormatSchema.optional(),
  orderCustomerEditableStatuses: statusListSchema,
  orderAddressEditableStatuses: statusListSchema,
})

export type SalesEditingSettingsInput = z.infer<typeof salesEditingSettingsSchema>

export const channelCreateSchema = scoped.extend({
  name: z.string().trim().min(1).max(255),
  code: channelCodeSchema,
  description: z.string().trim().max(2000).nullable().optional(),
  statusEntryId: uuid().optional(),
  websiteUrl: z.string().trim().url().max(300).optional(),
  contactEmail: z.string().trim().email().max(320).optional(),
  contactPhone: optionalPhoneField(),
  addressLine1: z.string().trim().max(255).optional(),
  addressLine2: z.string().trim().max(255).optional(),
  city: z.string().trim().max(120).optional(),
  region: z.string().trim().max(120).optional(),
  postalCode: z.string().trim().max(30).optional(),
  country: z.string().trim().max(2).optional(),
  latitude: decimal().optional(),
  longitude: decimal().optional(),
  isActive: z.boolean().optional(),
  metadata,
})

export const channelUpdateSchema = z
  .object({
    id: uuid(),
    code: channelCodeSchema,
  })
  .merge(channelCreateSchema.omit({ code: true }).partial())

// Base schema without refinements (used for .partial() in update schema)
const shippingMethodBaseSchema = scoped.extend({
  name: z.string().trim().min(1).max(255),
  code: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9\-_]+$/)
    .max(120),
  description: z.string().trim().max(2000).nullable().optional(),
  carrierCode: z.string().trim().max(120).optional(),
  providerKey: z.string().trim().max(120).optional(),
  serviceLevel: z.string().trim().max(120).optional(),
  estimatedTransitDays: z.coerce.number().int().min(0).max(365).optional(),
  baseRateNet: decimal({ min: 0 }).optional(),
  baseRateGross: decimal({ min: 0 }).optional(),
  currencyCode: currencyCode.optional(),
  isActive: z.boolean().optional(),
  providerSettings,
  metadata,
})

// Refinement for provider settings validation
const shippingMethodRefine = (value: { providerKey?: string; providerSettings?: Record<string, unknown> }, ctx: z.RefinementCtx) => {
  if (value.providerKey) {
    const provider = getShippingProvider(value.providerKey)
    const schema = provider?.settings?.schema
    if (schema) {
      const parsed = schema.safeParse(value.providerSettings ?? {})
      if (!parsed.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: parsed.error.issues?.[0]?.message ?? 'Invalid provider configuration',
          path: ['providerSettings'],
        })
      }
    }
  }
}

export const shippingMethodCreateSchema = shippingMethodBaseSchema.superRefine(shippingMethodRefine)

export const shippingMethodUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(shippingMethodBaseSchema.partial())
  .superRefine(shippingMethodRefine)

export const deliveryWindowCreateSchema = scoped.extend({
  name: z.string().trim().min(1).max(255),
  code: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9\-_]+$/)
    .max(120),
  description: z.string().trim().max(2000).nullable().optional(),
  leadTimeDays: z.coerce.number().int().min(0).max(365).optional(),
  cutoffTime: z.string().trim().regex(/^\d{2}:\d{2}$/).optional(),
  timezone: z.string().trim().max(120).optional(),
  isActive: z.boolean().optional(),
  metadata,
})

export const deliveryWindowUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(deliveryWindowCreateSchema.partial())

// Base schema without refinements (used for .partial() in update schema)
const paymentMethodBaseSchema = scoped.extend({
  name: z.string().trim().min(1).max(255),
  code: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9\-_]+$/)
    .max(120),
  description: z.string().trim().max(2000).nullable().optional(),
  providerKey: z.string().trim().max(120).optional(),
  terms: z.string().trim().max(4000).optional(),
  isActive: z.boolean().optional(),
  providerSettings,
  metadata,
})

// Refinement for provider settings validation
const paymentMethodRefine = (value: { providerKey?: string; providerSettings?: Record<string, unknown> }, ctx: z.RefinementCtx) => {
  if (value.providerKey) {
    const provider = getPaymentProvider(value.providerKey)
    const schema = provider?.settings?.schema
    if (schema) {
      const parsed = schema.safeParse(value.providerSettings ?? {})
      if (!parsed.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: parsed.error.issues?.[0]?.message ?? 'Invalid provider configuration',
          path: ['providerSettings'],
        })
      }
    }
  }
}

export const paymentMethodCreateSchema = paymentMethodBaseSchema.superRefine(paymentMethodRefine)

export const paymentMethodUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(paymentMethodBaseSchema.partial())
  .superRefine(paymentMethodRefine)

export const salesTagCreateSchema = scoped.extend({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9_-]+$/, 'Slug must be lowercase and may contain dashes or underscores'),
  label: z.string().trim().min(1).max(120),
  color: z.string().trim().max(30).nullable().optional(),
  description: z.string().trim().max(400).nullable().optional(),
})

export const salesTagUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(salesTagCreateSchema.partial())

export const taxRateCreateSchema = scoped.extend({
  name: z.string().trim().min(1).max(255),
  code: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9\-_]+$/)
    .max(120),
  rate: percentage(),
  countryCode: z.string().trim().length(2).optional(),
  regionCode: z.string().trim().max(6).optional(),
  postalCode: z.string().trim().max(30).optional(),
  city: z.string().trim().max(120).optional(),
  customerGroupId: uuid().optional(),
  productCategoryId: uuid().optional(),
  channelId: uuid().optional(),
  priority: z.coerce.number().int().min(0).max(10).optional(),
  isCompound: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  metadata,
  startsAt: z.coerce.date().optional(),
  endsAt: z.coerce.date().optional(),
})

export const taxRateUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(taxRateCreateSchema.partial())
  .extend({ customerGroupId: taxRateCreateSchema.shape.customerGroupId.nullable() })

const statusDictionaryEntryCreateSchema = z.object({
  value: createDictionaryEntrySchema.shape.value,
  label: z.string().trim().min(1).max(150).optional(),
  color: createDictionaryEntrySchema.shape.color,
  icon: createDictionaryEntrySchema.shape.icon,
})

const statusDictionaryEntryUpdateFieldsSchema = z.object({
  value: updateDictionaryEntrySchema.shape.value,
  label: z.string().trim().min(1).max(150).optional(),
  color: updateDictionaryEntrySchema.shape.color,
  icon: updateDictionaryEntrySchema.shape.icon,
})

const validateStatusDictionaryUpdate = (
  payload: z.infer<typeof statusDictionaryEntryUpdateFieldsSchema>,
) => Object.values(payload).some((value) => value !== undefined)

const statusDictionaryEntryUpdateSchema = statusDictionaryEntryUpdateFieldsSchema.refine(
  validateStatusDictionaryUpdate,
  { message: 'Provide at least one field to update.' },
)

export const statusDictionaryCreateSchema = scoped.merge(statusDictionaryEntryCreateSchema)

export const statusDictionaryUpdateSchema = scoped
  .merge(statusDictionaryEntryUpdateFieldsSchema)
  .safeExtend({ id: uuid() })
  .refine(validateStatusDictionaryUpdate, { message: 'Provide at least one field to update.' })

const lineKindSchema = z.enum(['product', 'service', 'shipping', 'discount', 'adjustment'])

const adjustmentKindSchema = z.string().trim().min(1).max(150)

export const amountsModeSchema = z.enum(['computed', 'external'])

// Numeric line fields keep `z.coerce.number()`'s `null` → `0` coercion on every
// entry point, document creation included: an existing caller sending
// `discountAmount: null` or `unitPriceNet: null` still means zero. A
// SalesLineSnapshot, where `null` means "no value", goes through
// `omitNullLineNumerics` (lib/lineSnapshotInput.ts) first.
const linePricingSchema = z.object({
  quantity: decimal({ min: 0, max: MAX_QUANTITY, message: 'Quantity is too large.' }),
  // Nullable: entity-to-snapshot mappers (e.g. toCartTotalsLineSnapshot) emit an
  // explicit `null` rather than omitting these when a line has no value for them —
  // see SalesLineSnapshot's own nullability — and checkout's document creation
  // spreads that snapshot verbatim into this schema.
  quantityUnit: z.string().trim().max(25).nullable().optional(),
  normalizedQuantity: decimal({ min: 0, max: MAX_QUANTITY, message: 'Quantity is too large.' }).optional(),
  normalizedUnit: z.string().trim().max(25).nullable().optional(),
  unitPriceNet: decimal({ min: 0 }).optional(),
  unitPriceGross: decimal({ min: 0 }).optional(),
  priceId: uuid().optional(),
  priceMode: z.enum(['net', 'gross']).optional(),
  taxRateId: uuid().optional(),
  discountAmount: decimal({ min: 0 }).optional(),
  // How to read a supplied `discountAmount`. Omitting it reproduces the meaning
  // the API has always documented — per unit — so no existing caller changes.
  discountAmountBasis: z.enum(['unit', 'line']).nullable().optional(),
  discountPercent: percentage().optional(),
  taxRate: percentage().optional(),
  taxAmount: decimal({ min: 0 }).optional(),
  totalNetAmount: decimal({ min: 0 }).optional(),
  totalGrossAmount: decimal({ min: 0 }).optional(),
  // Omitted (or `null`) inherits the document's mode; defaulting to `computed` would
  // make an external order mixed. Order lines only — quote commands reject a value.
  amountsMode: amountsModeSchema.nullable().optional(),
})

const uomSnapshotSchema = z.object({
  version: z.literal(1),
  productId: z.string().nullable(),
  productVariantId: z.string().nullable(),
  baseUnitCode: z.string().nullable(),
  enteredUnitCode: z.string().nullable(),
  enteredQuantity: z.string(),
  toBaseFactor: z.string(),
  normalizedQuantity: z.string(),
  rounding: z.object({
    mode: z.enum(['half_up', 'down', 'up']),
    scale: z.number().int(),
  }),
  source: z.object({
    conversionId: z.string().nullable(),
    resolvedAt: z.string(),
  }),
  unitPriceReference: z.object({
    enabled: z.boolean(),
    referenceUnitCode: z
      .string()
      .trim()
      .min(1)
      .max(50)
      .transform((value) => canonicalizeUnitCode(value) ?? value.toLowerCase())
      .refine((value) => isValidReferenceUnitCode(value))
      .nullable(),
    baseQuantity: z.string().nullable(),
    grossPerReference: z.string().nullable().optional(),
    netPerReference: z.string().nullable().optional(),
  }).optional(),
}).nullable().optional()

const lineSharedSchema = z.object({
  kind: lineKindSchema.optional(),
  statusEntryId: uuid().optional(),
  // Nullable: see linePricingSchema's comment above — SalesLineSnapshot declares
  // these as `| null`, and checkout's document creation spreads a snapshot straight
  // into this schema, so `null` must be as acceptable as omitting the field.
  productId: uuid().nullable().optional(),
  productVariantId: uuid().nullable().optional(),
  serviceId: uuid().nullable().optional(),
  name: z.string().trim().max(255).nullable().optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  comment: z.string().trim().max(2000).nullable().optional(),
  currencyCode,
  configuration: z.record(z.string(), z.unknown()).nullable().optional(),
  promotionCode: z.string().trim().max(120).nullable().optional(),
  promotionSnapshot: z.record(z.string(), z.unknown()).optional(),
  uomSnapshot: uomSnapshotSchema,
  metadata: jsonRecord.nullable().optional(),
  customFieldSetId: uuid().nullable().optional(),
  customFields: z.record(z.string(), z.unknown()).nullable().optional(),
})

export const orderLineCreateSchema = scoped.extend({
  orderId: uuid(),
  lineNumber: z.coerce.number().int().min(0).optional(),
  ...lineSharedSchema.shape,
  ...linePricingSchema.shape,
  catalogSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
})

export const orderLineUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(orderLineCreateSchema.partial())

/**
 * Translation keys for the bulk-line schema refusals. The schema runs outside a
 * request, so it cannot translate; it tags each issue with its key in `params`
 * and the HTTP boundary resolves it. The English text stays here as the
 * fallback and as the message a non-HTTP caller sees.
 */
export const SALES_ORDER_LINE_BULK_ISSUE_KEYS = {
  empty: 'sales.documents.items.bulk.errorEmptyBatch',
  duplicate: 'sales.documents.items.bulk.errorDuplicateId',
  upsertDeleteConflict: 'sales.documents.items.bulk.errorUpsertDeleteConflict',
} as const

export const SALES_ORDER_LINE_BULK_EMPTY_MESSAGE =
  'Provide at least one line to upsert or delete.'
export const SALES_ORDER_LINE_BULK_DUPLICATE_MESSAGE =
  'The same line id appears more than once in lines.'
export const SALES_ORDER_LINE_BULK_UPSERT_DELETE_CONFLICT_MESSAGE =
  'A line id cannot be upserted and deleted in the same request.'

/**
 * One entry of a bulk line write. Identical to what the per-line upsert accepts,
 * minus the scope and parent keys the envelope already carries: `id` present
 * updates that line, `id` absent appends a new one.
 */
export const orderLineBulkUpsertEntrySchema = orderLineCreateSchema
  .omit({ organizationId: true, tenantId: true, orderId: true })
  .extend({ id: uuid().optional() })

export const orderLineBulkUpsertSchema = scoped
  .extend({
    orderId: uuid(),
    orderTotals: z.lazy(() => orderHeaderTotalsSchema).optional(),
    lines: z.array(orderLineBulkUpsertEntrySchema).default([]),
    deleteIds: z.array(uuid()).default([]),
  })
  .superRefine((value, ctx) => {
    if (!value.lines.length && !value.deleteIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['lines'],
        message: SALES_ORDER_LINE_BULK_EMPTY_MESSAGE,
        params: { omKey: SALES_ORDER_LINE_BULK_ISSUE_KEYS.empty },
      })
    }
    const seen = new Set<string>()
    value.lines.forEach((line, index) => {
      if (!line.id) return
      if (seen.has(line.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['lines', index, 'id'],
          message: SALES_ORDER_LINE_BULK_DUPLICATE_MESSAGE,
          params: { omKey: SALES_ORDER_LINE_BULK_ISSUE_KEYS.duplicate },
        })
        return
      }
      seen.add(line.id)
    })
    value.deleteIds.forEach((id, index) => {
      if (!seen.has(id)) return
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['deleteIds', index],
        message: SALES_ORDER_LINE_BULK_UPSERT_DELETE_CONFLICT_MESSAGE,
        params: { omKey: SALES_ORDER_LINE_BULK_ISSUE_KEYS.upsertDeleteConflict },
      })
    })
  })

export type OrderLineBulkUpsertInput = z.infer<typeof orderLineBulkUpsertSchema>

export const quoteLineCreateSchema = scoped.extend({
  quoteId: uuid(),
  lineNumber: z.coerce.number().int().min(0).optional(),
  ...lineSharedSchema.shape,
  ...linePricingSchema.shape,
  catalogSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
})

export const quoteLineUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(quoteLineCreateSchema.partial())

// Each adjustment kind has an intrinsic sign convention so the grand total
// stays semantically correct regardless of operator input. The calculation
// engine normalizes signs defensively, but the API edge rejects values that
// would invert the kind's meaning so bad data never reaches storage.
//
// - `return`: non-positive — returns reduce the total (see #1705).
// - `discount`: non-negative — discounts reduce the total.
// - `surcharge`/`shipping`/`tax`: non-negative — they add to the total.
// - `custom` and unknown kinds: unconstrained (operator-controlled).
//
// See #1905.
export const RETURN_ADJUSTMENT_POSITIVE_NET_MESSAGE =
  'Return adjustments must use a non-positive amountNet (returns reduce the total).'
export const RETURN_ADJUSTMENT_POSITIVE_GROSS_MESSAGE =
  'Return adjustments must use a non-positive amountGross (returns reduce the total).'
export const RETURN_ADJUSTMENT_ZERO_MESSAGE =
  'Return adjustments must use a non-zero amount. Create the return through the Returns tab instead of recording a zero-value Return adjustment.'
export const DISCOUNT_ADJUSTMENT_NEGATIVE_NET_MESSAGE =
  'Discount adjustments must use a non-negative amountNet (discounts reduce the total).'
export const DISCOUNT_ADJUSTMENT_NEGATIVE_GROSS_MESSAGE =
  'Discount adjustments must use a non-negative amountGross (discounts reduce the total).'
export const SURCHARGE_ADJUSTMENT_NEGATIVE_NET_MESSAGE =
  'Surcharge adjustments must use a non-negative amountNet (surcharges add to the total).'
export const SURCHARGE_ADJUSTMENT_NEGATIVE_GROSS_MESSAGE =
  'Surcharge adjustments must use a non-negative amountGross (surcharges add to the total).'
export const SHIPPING_ADJUSTMENT_NEGATIVE_NET_MESSAGE =
  'Shipping adjustments must use a non-negative amountNet (shipping adds to the total).'
export const SHIPPING_ADJUSTMENT_NEGATIVE_GROSS_MESSAGE =
  'Shipping adjustments must use a non-negative amountGross (shipping adds to the total).'
export const TAX_ADJUSTMENT_NEGATIVE_NET_MESSAGE =
  'Tax adjustments must use a non-negative amountNet (taxes add to the total).'
export const TAX_ADJUSTMENT_NEGATIVE_GROSS_MESSAGE =
  'Tax adjustments must use a non-negative amountGross (taxes add to the total).'

type AdjustmentSignInput = {
  kind?: string
  amountNet?: number
  amountGross?: number
}

const NON_NEGATIVE_SIGN_MESSAGES: Record<string, { net: string; gross: string }> = {
  discount: {
    net: DISCOUNT_ADJUSTMENT_NEGATIVE_NET_MESSAGE,
    gross: DISCOUNT_ADJUSTMENT_NEGATIVE_GROSS_MESSAGE,
  },
  surcharge: {
    net: SURCHARGE_ADJUSTMENT_NEGATIVE_NET_MESSAGE,
    gross: SURCHARGE_ADJUSTMENT_NEGATIVE_GROSS_MESSAGE,
  },
  shipping: {
    net: SHIPPING_ADJUSTMENT_NEGATIVE_NET_MESSAGE,
    gross: SHIPPING_ADJUSTMENT_NEGATIVE_GROSS_MESSAGE,
  },
  tax: {
    net: TAX_ADJUSTMENT_NEGATIVE_NET_MESSAGE,
    gross: TAX_ADJUSTMENT_NEGATIVE_GROSS_MESSAGE,
  },
}

export const enforceAdjustmentSign = (
  value: AdjustmentSignInput,
  ctx: z.RefinementCtx
) => {
  if (!value.kind) return
  if (value.kind === 'return') {
    const netIsPositive = typeof value.amountNet === 'number' && value.amountNet > 0
    const grossIsPositive = typeof value.amountGross === 'number' && value.amountGross > 0
    if (netIsPositive) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: RETURN_ADJUSTMENT_POSITIVE_NET_MESSAGE,
        path: ['amountNet'],
      })
    }
    if (grossIsPositive) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: RETURN_ADJUSTMENT_POSITIVE_GROSS_MESSAGE,
        path: ['amountGross'],
      })
    }
    if (!netIsPositive && !grossIsPositive) {
      const netIsNegative = typeof value.amountNet === 'number' && value.amountNet < 0
      const grossIsNegative = typeof value.amountGross === 'number' && value.amountGross < 0
      if (!netIsNegative && !grossIsNegative) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: RETURN_ADJUSTMENT_ZERO_MESSAGE,
          path: ['amountNet'],
        })
      }
    }
    return
  }
  const messages = NON_NEGATIVE_SIGN_MESSAGES[value.kind]
  if (!messages) return
  if (typeof value.amountNet === 'number' && value.amountNet < 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: messages.net,
      path: ['amountNet'],
    })
  }
  if (typeof value.amountGross === 'number' && value.amountGross < 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: messages.gross,
      path: ['amountGross'],
    })
  }
}

/**
 * @deprecated Use `enforceAdjustmentSign` — it enforces the sign convention
 * for every adjustment kind, not just `return`. Kept for backward compatibility
 * with third-party code that imported the original helper.
 */
export const enforceReturnAdjustmentSign = enforceAdjustmentSign

export const RETURN_ADJUSTMENT_EXCEEDS_REMAINING_NET_MESSAGE =
  'Return adjustment amountNet exceeds the remaining grand total. Reduce the amount or remove existing returns first.'
export const RETURN_ADJUSTMENT_EXCEEDS_REMAINING_GROSS_MESSAGE =
  'Return adjustment amountGross exceeds the remaining grand total. Reduce the amount or remove existing returns first.'

export type ReturnAdjustmentRemainingCheck = {
  kind?: string | null
  amountNet?: number | null
  amountNetExact?: string | null
  amountGross?: number | null
  amountGrossExact?: string | null
  remainingNet: number
  remainingNetExact?: string | null
  remainingGross: number
  remainingGrossExact?: string | null
  amountDecimalPlaces?: number
}

export type ReturnAdjustmentRemainingIssue = {
  path: 'amountNet' | 'amountGross'
  message: string
}

// Inclusive: abs(amount) === remaining is allowed. Tiny epsilon absorbs
// floating-point rounding from upstream tax/rate adjustments.
function exactOrZero(exact: unknown, legacy: unknown) {
  return toDecimal(resolveExactDecimal(exact, typeof legacy === 'number' ? legacy : null) ?? '0')
}

export const validateReturnAdjustmentWithinRemaining = (
  value: ReturnAdjustmentRemainingCheck
): ReturnAdjustmentRemainingIssue[] => {
  if (value.kind !== 'return') return []
  const tolerance = amountComparisonTolerance(value.amountDecimalPlaces)
  const absNet = exactOrZero(value.amountNetExact, value.amountNet).abs()
  const absGross = exactOrZero(value.amountGrossExact, value.amountGross).abs()
  const remainingNet = exactOrZero(value.remainingNetExact, value.remainingNet)
  const remainingGross = exactOrZero(value.remainingGrossExact, value.remainingGross)
  const issues: ReturnAdjustmentRemainingIssue[] = []
  if (absGross.gt(remainingGross.plus(tolerance))) {
    issues.push({ path: 'amountGross', message: RETURN_ADJUSTMENT_EXCEEDS_REMAINING_GROSS_MESSAGE })
  }
  if (absNet.gt(remainingNet.plus(tolerance))) {
    issues.push({ path: 'amountNet', message: RETURN_ADJUSTMENT_EXCEEDS_REMAINING_NET_MESSAGE })
  }
  return issues
}

export const orderAdjustmentCreateSchema = scoped.extend({
  orderId: uuid(),
  orderLineId: uuid().optional(),
  scope: z.enum(['order', 'line']).optional(),
  kind: adjustmentKindSchema.optional(),
  code: z.string().trim().max(120).optional(),
  label: z.string().trim().max(255).optional(),
  calculatorKey: z.string().trim().max(120).optional(),
  promotionId: uuid().optional(),
  rate: percentage().optional(),
  amountNet: decimal().optional(),
  amountGross: decimal().optional(),
  currencyCode: currencyCode.optional(),
  metadata,
  customFields: z.record(z.string(), z.unknown()).optional(),
  position: z.coerce.number().int().min(0).optional(),
})

export const orderAdjustmentUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(orderAdjustmentCreateSchema.partial())

export const quoteAdjustmentCreateSchema = scoped.extend({
  quoteId: uuid(),
  quoteLineId: uuid().optional(),
  scope: z.enum(['order', 'line']).optional(),
  kind: adjustmentKindSchema.optional(),
  code: z.string().trim().max(120).optional(),
  label: z.string().trim().max(255).optional(),
  calculatorKey: z.string().trim().max(120).optional(),
  promotionId: uuid().optional(),
  rate: percentage().optional(),
  amountNet: decimal().optional(),
  amountGross: decimal().optional(),
  currencyCode: currencyCode.optional(),
  metadata,
  customFields: z.record(z.string(), z.unknown()).optional(),
  position: z.coerce.number().int().min(0).optional(),
})

export const quoteAdjustmentUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(quoteAdjustmentCreateSchema.partial())

export const ORDER_PAYMENT_LEDGER_FIELDS = [
  'paidTotalAmount',
  'refundedTotalAmount',
  'outstandingAmount',
] as const

export type OrderPaymentLedgerField = (typeof ORDER_PAYMENT_LEDGER_FIELDS)[number]

export const ORDER_PAYMENT_LEDGER_WARNING_CODE =
  'sales.order.payment_ledger_input_deprecated' as const

export type OrderPaymentLedgerWarning = {
  code: typeof ORDER_PAYMENT_LEDGER_WARNING_CODE
  fields: OrderPaymentLedgerField[]
}

export function resolveSuppliedOrderPaymentLedgerFields(value: unknown): OrderPaymentLedgerField[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  return ORDER_PAYMENT_LEDGER_FIELDS.filter((field) =>
    Object.prototype.hasOwnProperty.call(value, field),
  )
}

const orderPaymentLedgerShape = {
  /** @deprecated Derived from recorded payments. Use sales.payments.create or POST /api/sales/payments. */
  paidTotalAmount: decimal({ min: 0 }).optional(),
  /** @deprecated Derived from recorded payments. Use sales.payments.create or POST /api/sales/payments. */
  refundedTotalAmount: decimal({ min: 0 }).optional(),
  /** @deprecated Derived from recorded payments. Use sales.payments.create or POST /api/sales/payments. */
  outstandingAmount: decimal().optional(),
}

const orderTotalsSchema = z.object({
  subtotalNetAmount: decimal({ min: 0 }).optional(),
  subtotalGrossAmount: decimal({ min: 0 }).optional(),
  discountTotalAmount: decimal({ min: 0 }).optional(),
  taxTotalAmount: decimal({ min: 0 }).optional(),
  shippingNetAmount: decimal({ min: 0 }).optional(),
  shippingGrossAmount: decimal({ min: 0 }).optional(),
  surchargeTotalAmount: decimal({ min: 0 }).optional(),
  grandTotalNetAmount: decimal({ min: 0 }).optional(),
  grandTotalGrossAmount: decimal({ min: 0 }).optional(),
  lineItemCount: z.coerce.number().int().min(0).optional(),
})

// `lineItemCount` is core's count of the rows it persisted, not one of the amounts
// a caller owns; asserting it could make a document disagree with its own lines.
export const orderHeaderTotalsSchema = orderTotalsSchema.omit({ lineItemCount: true })

const quoteTotalsSchema = z.object({
  subtotalNetAmount: decimal({ min: 0 }).optional(),
  subtotalGrossAmount: decimal({ min: 0 }).optional(),
  discountTotalAmount: decimal({ min: 0 }).optional(),
  taxTotalAmount: decimal({ min: 0 }).optional(),
  grandTotalNetAmount: decimal({ min: 0 }).optional(),
  grandTotalGrossAmount: decimal({ min: 0 }).optional(),
  lineItemCount: z.coerce.number().int().min(0).optional(),
})

export const SALES_ORDER_LINES_REQUIRED_MESSAGE_KEY = 'sales.orders.linesRequired'

export const primaryAddressCustomFields = {
  billingAddressCustomValues: addressCustomValuesSchema.optional(),
  shippingAddressCustomValues: addressCustomValuesSchema.optional(),
  copyBillingAddressCustomValues: z.boolean().optional(),
  copyShippingAddressCustomValues: z.boolean().optional(),
}

const documentCreationKey = z.string().trim().min(1).max(191)

const documentCreationKeyInput = documentCreationKey
  .nullish()
  .describe('Opt-in idempotency key, unique per tenant and organization and reserved for life. A replay answers the existing document id with duplicate: true; a key whose document was removed or retired answers 409 document_creation_key_retired; a key used for the other document kind answers 409 document_creation_key_conflict. Omitted or null: no key.')

export const orderCreateSchema = scoped.extend({
  recurrence: recurrenceInputSchema.nullable().optional(),
  orderNumber: z.string().trim().min(1).max(191).optional(),
  creationKey: documentCreationKeyInput,
  suppressStaffNotification: z
    .boolean()
    .optional()
    .describe('When true and the order is not created as confirmed, the sales.order.created staff notification is sent at the first confirmation instead of at create.'),
  externalReference: z.string().trim().max(191).optional(),
  customerReference: z.string().trim().max(191).optional(),
  customerEntityId: uuid().optional(),
  customerContactId: uuid().optional(),
  customerSnapshot: customerSnapshotSchema.optional(),
  billingAddressId: uuid().optional(),
  shippingAddressId: uuid().optional(),
  billingAddressSnapshot: jsonRecord.optional(),
  shippingAddressSnapshot: jsonRecord.optional(),
  ...primaryAddressCustomFields,
  currencyCode,
  exchangeRate: decimal({ min: 0 }).optional(),
  statusEntryId: uuid().optional(),
  fulfillmentStatusEntryId: uuid().optional(),
  paymentStatusEntryId: uuid().optional(),
  taxStrategyKey: z.string().trim().max(120).optional(),
  discountStrategyKey: z.string().trim().max(120).optional(),
  taxInfo: jsonRecord.optional(),
  shippingMethodId: uuid().optional(),
  shippingMethodCode: z.string().trim().max(120).optional(),
  deliveryWindowId: uuid().optional(),
  deliveryWindowCode: z.string().trim().max(120).optional(),
  paymentMethodId: uuid().optional(),
  paymentMethodCode: z.string().trim().max(120).optional(),
  channelId: uuid().optional(),
  placedAt: z.coerce.date().optional(),
  expectedDeliveryAt: z.coerce.date().optional(),
  dueAt: z.coerce.date().optional(),
  comments: z.string().trim().max(4000).optional(),
  internalNotes: z.string().trim().max(4000).optional(),
  shippingMethodSnapshot: jsonRecord.optional(),
  deliveryWindowSnapshot: jsonRecord.optional(),
  paymentMethodSnapshot: jsonRecord.optional(),
  metadata,
  customFieldSetId: uuid().optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  lines: z
    .array(orderLineCreateSchema.omit({ organizationId: true, tenantId: true, orderId: true }), {
      error: SALES_ORDER_LINES_REQUIRED_MESSAGE_KEY,
    })
    .min(1, SALES_ORDER_LINES_REQUIRED_MESSAGE_KEY),
  adjustments: z.array(orderAdjustmentCreateSchema.omit({ organizationId: true, tenantId: true, orderId: true })).optional(),
  tags: z.array(uuid()).optional(),
  totalsMode: amountsModeSchema.optional(),
  ...orderTotalsSchema.shape,
  ...orderPaymentLedgerShape,
})

// A document's creation key and the staff-notification deferral are set once, at create.
export const orderUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(orderCreateSchema.omit({ creationKey: true, suppressStaffNotification: true }).partial())

export const quoteCreateSchema = scoped.extend({
  recurrence: recurrenceInputSchema.nullable().optional(),
  quoteNumber: z.string().trim().min(1).max(191).optional(),
  creationKey: documentCreationKeyInput,
  // Mirrors orderCreateSchema's pair; the SalesQuote entity already carries both
  // columns. Both are plain references (checkout writes its documentRef and the
  // buyer's PO number); idempotency is the creationKey, never externalReference.
  externalReference: z.string().trim().max(191).optional(),
  customerReference: z.string().trim().max(191).optional(),
  statusEntryId: uuid().optional(),
  customerEntityId: uuid().optional(),
  customerContactId: uuid().optional(),
  channelId: uuid().optional(),
  customerSnapshot: customerSnapshotSchema.optional(),
  billingAddressId: uuid().optional(),
  shippingAddressId: uuid().optional(),
  billingAddressSnapshot: jsonRecord.optional(),
  shippingAddressSnapshot: jsonRecord.optional(),
  ...primaryAddressCustomFields,
  currencyCode,
  validFrom: z.coerce.date().optional(),
  validUntil: z.coerce.date().optional(),
  comments: z.string().trim().max(4000).optional(),
  taxInfo: jsonRecord.optional(),
  shippingMethodId: uuid().optional(),
  shippingMethodCode: z.string().trim().max(120).optional(),
  deliveryWindowId: uuid().optional(),
  deliveryWindowCode: z.string().trim().max(120).optional(),
  paymentMethodId: uuid().optional(),
  paymentMethodCode: z.string().trim().max(120).optional(),
  shippingMethodSnapshot: jsonRecord.optional(),
  deliveryWindowSnapshot: jsonRecord.optional(),
  paymentMethodSnapshot: jsonRecord.optional(),
  metadata,
  customFieldSetId: uuid().optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  lines: z
    .array(quoteLineCreateSchema.omit({ organizationId: true, tenantId: true, quoteId: true }))
    .optional(),
  adjustments: z
    .array(quoteAdjustmentCreateSchema.omit({ organizationId: true, tenantId: true, quoteId: true }))
    .optional(),
  tags: z.array(uuid()).optional(),
  ...quoteTotalsSchema.shape,
})

export const quoteApprovalClaimSchema = z.object({
  required: z.boolean(),
  approvalId: z.string().uuid().nullable(),
})

export const quoteApprovalRequirementSchema = z.object({
  required: z.boolean(),
  approvalId: z.string().uuid().nullable(),
  approvalSubjectType: z.string().nullable(),
  approvalSubjectId: z.string().uuid().nullable(),
  approvalCustomerId: z.string().uuid().nullable(),
  buyerCustomerEntityId: z.string().uuid().nullable(),
  quotedShippingGross: moneySnapshotSchema.nullable().optional(),
  recordedAt: z.string(),
})

export const quoteUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(quoteCreateSchema.omit({ creationKey: true }).partial())

export const documentCreationKeyRetireSchema = z.object({
  tenantId: uuid(),
  organizationId: uuid(),
  creationKey: documentCreationKey,
  documentKind: z.enum(['order', 'quote']),
})

const documentKind = z.enum(['order', 'quote'])

const documentAddressFields = {
  documentId: uuid(),
  documentKind,
  customerAddressId: uuid().optional(),
  customValues: addressCustomValuesSchema.optional(),
  copyCustomerAddressCustomValues: z.boolean().optional(),
  name: z.string().trim().max(255).nullable().optional(),
  purpose: z.string().trim().max(120).nullable().optional(),
  companyName: z.string().trim().max(255).nullable().optional(),
  addressLine1: z.string().trim().min(1).max(255),
  addressLine2: z.string().trim().max(255).nullable().optional(),
  city: z.string().trim().max(120).nullable().optional(),
  region: z.string().trim().max(120).nullable().optional(),
  postalCode: z.string().trim().max(60).nullable().optional(),
  country: z.string().trim().max(2).nullable().optional(),
  buildingNumber: z.string().trim().max(60).nullable().optional(),
  flatNumber: z.string().trim().max(60).nullable().optional(),
  latitude: z.coerce.number().optional().nullable(),
  longitude: z.coerce.number().optional().nullable(),
}

// Mirrors @open-mercato/shared/lib/crud/custom-fields's splitCustomFieldPayload so a
// nested shipment-item/payment-allocation entry can carry its custom fields as
// `customFields` (object or {key,value}[]), `customValues`, or `cf_*`/`cf:*` keys — the
// same forms the route layer already normalizes at the parent level (#8068). Duplicated
// locally rather than imported: that module pulls in MikroORM entity classes which must
// not reach this validators file (imported by a client-bundled document page).
function splitChildCustomFieldPayload(raw: Record<string, unknown>): {
  base: Record<string, unknown>
  custom: Record<string, unknown>
  // True once a `customFields` entries-array was recognized, even if every entry
  // was invalid or the array was empty — distinguishes "normalize this key to an
  // empty record" from "this key was never in the entries-array shape at all",
  // which must stay untouched so a malformed scalar payload still fails validation.
  sawCustomFieldsEntriesArray: boolean
} {
  const base: Record<string, unknown> = {}
  const custom: Record<string, unknown> = {}
  let sawCustomFieldsEntriesArray = false
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'customFields') {
      if (Array.isArray(value)) {
        sawCustomFieldsEntriesArray = true
        value.forEach((entry) => {
          if (!entry || typeof entry !== 'object') return
          const record = entry as Record<string, unknown>
          const entryKey = typeof record.key === 'string' ? record.key.trim() : ''
          if (!entryKey) return
          custom[entryKey] = record.value
        })
        continue
      }
      if (value && typeof value === 'object') {
        for (const [ck, cv] of Object.entries(value as Record<string, unknown>)) {
          const normalizedKey = typeof ck === 'string' ? ck.trim() : ''
          if (!normalizedKey) continue
          custom[normalizedKey] = cv
        }
        continue
      }
    }
    if (key === 'customValues' && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [ck, cv] of Object.entries(value as Record<string, unknown>)) {
        custom[String(ck)] = cv
      }
      continue
    }
    if (key.startsWith('cf_')) {
      custom[key.slice(3)] = value
      continue
    }
    if (key.startsWith('cf:')) {
      custom[key.slice(3)] = value
      continue
    }
    base[key] = value
  }
  return { base, custom, sawCustomFieldsEntriesArray }
}

function normalizeChildCustomFieldsInput(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const { base, custom, sawCustomFieldsEntriesArray } = splitChildCustomFieldPayload(raw as Record<string, unknown>)
  // A recognized entries-array normalizes to its (possibly empty) record even when
  // it contributed no keys, so `customFields: []` reaches z.record as `{}` instead
  // of surviving as an array — the same representation that already worked when
  // nonempty. A scalar `customFields` value (never recognized here) is left as-is
  // so the schema still rejects it.
  return (Object.keys(custom).length || sawCustomFieldsEntriesArray) ? { ...base, customFields: custom } : raw
}

export const documentAddressCreateSchema = scoped.extend(documentAddressFields)

export const documentAddressUpdateSchema = scoped.extend({
  id: uuid(),
  ...documentAddressFields,
  customerAddressId: uuid().nullable().optional(),
  addressLine1: documentAddressFields.addressLine1.optional(),
}).refine(
  (input) => input.addressLine1 !== undefined || input.customValues !== undefined || input.copyCustomerAddressCustomValues === true,
  { path: ['addressLine1'], message: 'sales.documents.detail.addresses.line1Required' },
)

export const documentAddressDeleteSchema = scoped.extend({
  id: uuid(),
  documentId: uuid(),
  documentKind,
})

export const shipmentCreateSchema = scoped.extend({
  orderId: uuid(),
  shipmentNumber: z.string().trim().max(191).optional(),
  shippingMethodId: uuid().optional(),
  statusEntryId: uuid().optional(),
  documentStatusEntryId: uuid().optional(),
  lineStatusEntryId: uuid().optional(),
  carrierName: z.string().trim().max(191).optional(),
  trackingNumbers: z.array(z.string().trim().max(191)).optional(),
  shippedAt: z.coerce.date().optional(),
  deliveredAt: z.coerce.date().optional(),
  weightValue: decimal({ min: 0 }).optional(),
  weightUnit: z.string().trim().max(25).optional(),
  declaredValueNet: decimal({ min: 0 }).optional(),
  declaredValueGross: decimal({ min: 0 }).optional(),
  currencyCode: currencyCode.optional(),
  notes: z.string().trim().max(4000).optional(),
  metadata,
  shipmentAddressSnapshot: jsonRecord.optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  items: z
    .array(
      z.preprocess(
        normalizeChildCustomFieldsInput,
        z.object({
          orderLineId: uuid(),
          quantity: decimal({
            min: 0,
            max: MAX_QUANTITY,
            message: 'Quantity is too large.',
            intMessage: 'Quantity must be a whole number.',
          }),
          metadata,
          customFields: z.record(z.string(), z.unknown()).optional(),
        })
      )
    )
    .optional(),
})

export const shipmentUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(shipmentCreateSchema.partial())

const returnLineQuantitySchema = z.coerce
  .number()
  .int('Return quantity must be a whole number.')
  .min(1, 'Return quantity must be at least 1.')
  .max(MAX_QUANTITY, 'Quantity is too large.')

export const RETURN_DATE_IN_FUTURE_MESSAGE = 'Return date cannot be in the future.'

// A return records when goods physically came back to the seller, so a future
// date is not yet a fact. Evaluate "now" at parse time (not module-load time)
// so a long-running server never rejects legitimate same-day returns.
const returnedAtSchema = z.coerce
  .date()
  .refine((value) => value.getTime() <= Date.now(), {
    message: RETURN_DATE_IN_FUTURE_MESSAGE,
  })
  .optional()

export const returnCreateSchema = scoped.extend({
  orderId: uuid(),
  reason: z.string().trim().max(4000).optional(),
  notes: z.string().trim().max(4000).optional(),
  returnedAt: returnedAtSchema,
  lines: z
    .array(
      z.object({
        orderLineId: uuid(),
        quantity: returnLineQuantitySchema,
      })
    )
    .min(1),
})

export const returnUpdateSchema = scoped.extend({
  id: uuid(),
  orderId: uuid(),
  reason: z.string().trim().max(4000).optional(),
  notes: z.string().trim().max(4000).optional(),
  returnedAt: returnedAtSchema,
})

export const returnDeleteSchema = scoped.extend({
  id: uuid(),
  orderId: uuid(),
})

export const INVOICE_NEGATIVE_LINE_TOTALS_REQUIRED_MESSAGE_KEY = 'sales.invoices.errors.negativeLineTotalsRequired'
export const INVOICE_NEGATIVE_NET_POSITIVE_GROSS_MESSAGE_KEY = 'sales.invoices.errors.negativeNetPositiveGross'
export const INVOICE_REPLACE_LINES_REQUIRES_LINES_MESSAGE_KEY = 'sales.invoices.errors.replaceLinesRequiresLines'
export const INVOICE_REPLACE_LINES_REQUIRES_TOTALS_MESSAGE_KEY = 'sales.invoices.errors.replaceLinesRequiresTotals'

/**
 * Invoice line amounts that may be negative. Invoice commands store amounts as sent:
 * an accounting integration stores a discount, deposit or correction line as the
 * source system reports it, on any line `kind`. `quantity` and `discountAmount`
 * stay non-negative.
 */
const INVOICE_LINE_SIGNED_AMOUNT_KEYS = [
  'unitPriceNet',
  'unitPriceGross',
  'taxAmount',
  'totalNetAmount',
  'totalGrossAmount',
] as const

const invoiceLineInputSchema = z
  .object({
    orderLineId: uuid().optional(),
    lineNumber: z.coerce.number().int().min(0).optional(),
    kind: lineKindSchema.optional(),
    serviceId: uuid().nullable().optional(),
    name: z.string().trim().max(500).optional(),
    sku: z.string().trim().max(191).optional(),
    description: z.string().trim().max(4000).optional(),
    quantity: decimal({ min: 0, max: MAX_QUANTITY, message: 'Quantity is too large.' }),
    quantityUnit: z.string().trim().max(25).optional(),
    normalizedQuantity: decimal({ min: 0, max: MAX_QUANTITY, message: 'Quantity is too large.' }).optional(),
    normalizedUnit: z.string().trim().max(25).nullable().optional(),
    uomSnapshot: uomSnapshotSchema,
    currencyCode,
    unitPriceNet: decimal().optional(),
    unitPriceGross: decimal().optional(),
    discountAmount: decimal({ min: 0 }).optional(),
    discountPercent: percentage().optional(),
    taxRate: percentage().optional(),
    taxAmount: decimal().optional(),
    totalNetAmount: decimal().optional(),
    totalGrossAmount: decimal().optional(),
    metadata,
  })

/**
 * The negative-line rule sits on the array, not on the line object, so the line
 * object stays unrefined and `.partial()` / `.pick()` on it keep working. A line
 * with a negative amount sends both totals, and its net may not be <= 0 under a
 * positive gross: `deriveLineNetFromGross` would rewrite that net, so the stored
 * line would not match what the caller sent. Such lines were rejected before,
 * so the rule narrows nothing.
 */
const invoiceLinesInputSchema = z.array(invoiceLineInputSchema).superRefine((lines, ctx) => {
  lines.forEach((line, index) => {
    const hasNegativeAmount = INVOICE_LINE_SIGNED_AMOUNT_KEYS.some((key) => {
      const value = line[key]
      return typeof value === 'number' && value < 0
    })
    if (!hasNegativeAmount) return
    if (line.totalNetAmount === undefined || line.totalGrossAmount === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: INVOICE_NEGATIVE_LINE_TOTALS_REQUIRED_MESSAGE_KEY,
        path: [index, line.totalNetAmount === undefined ? 'totalNetAmount' : 'totalGrossAmount'],
      })
      return
    }
    if (line.totalNetAmount <= 0 && line.totalGrossAmount > 0) {
      ctx.addIssue({
        code: 'custom',
        message: INVOICE_NEGATIVE_NET_POSITIVE_GROSS_MESSAGE_KEY,
        path: [index, 'totalNetAmount'],
      })
    }
  })
})

export const invoiceCreateSchema = scoped.extend({
  orderId: uuid().optional(),
  invoiceNumber: z.string().trim().min(1).max(191).optional(),
  statusEntryId: uuid().optional(),
  issueDate: z.coerce.date().optional(),
  dueDate: z.coerce.date().optional(),
  currencyCode,
  metadata,
  customFieldSetId: uuid().optional(),
  customFields: z.unknown().optional(),
  lines: invoiceLinesInputSchema.optional(),
  subtotalNetAmount: decimal().optional(),
  subtotalGrossAmount: decimal({ min: 0 }).optional(),
  discountTotalAmount: decimal({ min: 0 }).optional(),
  taxTotalAmount: decimal().optional(),
  grandTotalNetAmount: decimal().optional(),
  grandTotalGrossAmount: decimal({ min: 0 }).optional(),
  paidTotalAmount: decimal({ min: 0 }).optional(),
  outstandingAmount: decimal().optional(),
})

/**
 * Only `replaceLines: true` replaces the lines. Any other value used to be
 * stripped and accepted, so it keeps passing and leaves the lines alone.
 */
export const invoiceUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(invoiceCreateSchema.partial())
  .extend({
    replaceLines: z.unknown().optional(),
  })

/** Header totals a line replacement must send, because nothing recomputes them. */
export const INVOICE_REPLACE_LINES_REQUIRED_TOTAL_KEYS = [
  'subtotalNetAmount',
  'subtotalGrossAmount',
  'taxTotalAmount',
  'grandTotalNetAmount',
  'grandTotalGrossAmount',
] as const

const INVOICE_NEGATIVE_LINE_REQUIRED_TOTAL_KEYS = ['totalNetAmount', 'totalGrossAmount'] as const

function arrayAmountText(value: unknown[]): string {
  try {
    return String(value)
  } catch {
    return 'unreadable'
  }
}

const isSentAmount = (value: unknown): boolean => {
  if (value === null || value === undefined || typeof value === 'boolean') return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return arrayAmountText(value).trim().length > 0
  return true
}

function coercesBelowZero(value: unknown): boolean {
  try {
    return Number(value) < 0
  } catch {
    return false
  }
}

const isInputRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * `z.coerce.number()` reads `null`, a blank string, `false` and an array that
 * reads as blank (`[]`, `[null]`, `['']`) as 0, and `true` as 1, so a total the
 * caller must send would pass as an amount nobody sent. Dropping such a key
 * before parsing lets the required-total rules see it as missing. Every other
 * value stays for zod to coerce or reject, and negative amounts are found with
 * the same `Number()` coercion, which may throw on an object zod would reject.
 */
function withoutUnsentAmounts(input: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const next = { ...input }
  for (const key of keys) {
    if (key in next && !isSentAmount(next[key])) delete next[key]
  }
  return next
}

function withoutUnsentNegativeLineTotals(input: unknown): unknown {
  if (!isInputRecord(input) || !Array.isArray(input.lines)) return input
  const lines = input.lines.map((line: unknown) => {
    if (!isInputRecord(line)) return line
    const hasNegativeAmount = INVOICE_LINE_SIGNED_AMOUNT_KEYS.some((key) => coercesBelowZero(line[key]))
    return hasNegativeAmount ? withoutUnsentAmounts(line, INVOICE_NEGATIVE_LINE_REQUIRED_TOTAL_KEYS) : line
  })
  return { ...input, lines }
}

function withoutUnsentReplaceLinesTotals(input: unknown): unknown {
  if (!isInputRecord(input) || input.replaceLines !== true) return input
  return withoutUnsentAmounts(input, INVOICE_REPLACE_LINES_REQUIRED_TOTAL_KEYS)
}

/**
 * Invoice create input used by the route and the command. It is kept separate
 * from `invoiceCreateSchema` so the exported schema keeps its object shape for
 * consumers that derive from it.
 */
export const invoiceCreateInputSchema = z.preprocess(withoutUnsentNegativeLineTotals, invoiceCreateSchema)

/**
 * Refined invoice update input used by the route and the command. It is kept
 * separate from `invoiceUpdateSchema` so the exported schema stays unrefined and
 * its `.partial()` / `.extend()` keep working for consumers.
 */
export const invoiceUpdateInputSchema = z.preprocess(
  (input: unknown) => withoutUnsentReplaceLinesTotals(withoutUnsentNegativeLineTotals(input)),
  invoiceUpdateSchema.superRefine((input, ctx) => {
    if (input.replaceLines !== true) return
    if (!input.lines || input.lines.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: INVOICE_REPLACE_LINES_REQUIRES_LINES_MESSAGE_KEY,
        path: ['lines'],
      })
    }
    for (const key of INVOICE_REPLACE_LINES_REQUIRED_TOTAL_KEYS) {
      if (input[key] === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: INVOICE_REPLACE_LINES_REQUIRES_TOTALS_MESSAGE_KEY,
          path: [key],
        })
      }
    }
  }),
)

export const creditMemoCreateSchema = scoped.extend({
  orderId: uuid().optional(),
  invoiceId: uuid().optional(),
  creditMemoNumber: z.string().trim().min(1).max(191).optional(),
  statusEntryId: uuid().optional(),
  issueDate: z.coerce.date().optional(),
  reason: z.string().trim().max(4000).optional(),
  currencyCode,
  metadata,
  customFieldSetId: uuid().optional(),
  lines: z
    .array(
      z.object({
        orderLineId: uuid().optional(),
        lineNumber: z.coerce.number().int().min(0).optional(),
        kind: lineKindSchema.optional(),
        serviceId: uuid().nullable().optional(),
        name: z.string().trim().max(500).optional(),
        sku: z.string().trim().max(191).optional(),
        description: z.string().trim().max(4000).optional(),
        quantity: decimal({ min: 0, max: MAX_QUANTITY, message: 'Quantity is too large.' }),
        quantityUnit: z.string().trim().max(25).optional(),
        normalizedQuantity: decimal({ min: 0, max: MAX_QUANTITY, message: 'Quantity is too large.' }).optional(),
        normalizedUnit: z.string().trim().max(25).nullable().optional(),
        uomSnapshot: uomSnapshotSchema,
        currencyCode,
        unitPriceNet: decimal({ min: 0 }).optional(),
        unitPriceGross: decimal({ min: 0 }).optional(),
        taxRate: percentage().optional(),
        taxAmount: decimal({ min: 0 }).optional(),
        totalNetAmount: decimal({ min: 0 }).optional(),
        totalGrossAmount: decimal({ min: 0 }).optional(),
        metadata,
      })
    )
    .optional(),
  subtotalNetAmount: decimal({ min: 0 }).optional(),
  subtotalGrossAmount: decimal({ min: 0 }).optional(),
  taxTotalAmount: decimal({ min: 0 }).optional(),
  grandTotalNetAmount: decimal({ min: 0 }).optional(),
  grandTotalGrossAmount: decimal({ min: 0 }).optional(),
})

export const creditMemoUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(creditMemoCreateSchema.partial())

export const paymentCreateSchema = scoped.extend({
  orderId: uuid().optional(),
  paymentMethodId: uuid().optional(),
  paymentReference: z.string().trim().max(191).optional(),
  operationKey: z.string().trim().min(1).max(191).nullish(),
  statusEntryId: uuid().optional(),
  documentStatusEntryId: uuid().optional(),
  lineStatusEntryId: uuid().optional(),
  amount: decimal({ min: 0 }),
  currencyCode,
  capturedAmount: decimal({ min: 0 }).optional(),
  refundedAmount: decimal({ min: 0 }).optional(),
  receivedAt: z.coerce.date().optional(),
  capturedAt: z.coerce.date().optional(),
  metadata,
  customFieldSetId: uuid().optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  allocations: z
    .array(
      z.preprocess(
        normalizeChildCustomFieldsInput,
        z.object({
          orderId: uuid().optional(),
          invoiceId: uuid().optional(),
          amount: decimal({ min: 0 }),
          currencyCode,
          metadata,
          customFields: z.record(z.string(), z.unknown()).optional(),
        })
      )
    )
    .optional(),
})

// A payment's operation key is set once, at create, and never changes.
export const paymentUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(paymentCreateSchema.omit({ operationKey: true }).partial())

export const noteCreateSchema = scoped.extend({
  contextType: z.enum(['order', 'quote', 'invoice', 'credit_memo']),
  contextId: uuid(),
  orderId: uuid().optional(),
  quoteId: uuid().optional(),
  authorUserId: uuid().optional(),
  body: z.string().trim().min(1).max(8000),
  appearanceIcon: z.string().trim().max(100).optional().nullable(),
  appearanceColor: z
    .string()
    .trim()
    .regex(/^#([0-9a-fA-F]{6})$/)
    .optional()
    .nullable(),
})

export const noteUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(
    z
      .object({
        body: z.string().trim().min(1).max(8000).optional(),
      })
      .extend({
        authorUserId: uuid().optional(),
        appearanceIcon: z.string().trim().max(100).optional().nullable(),
        appearanceColor: z
          .string()
          .trim()
          .regex(/^#([0-9a-fA-F]{6})$/)
          .optional()
          .nullable(),
      })
  )

export const documentNumberRequestSchema = scoped.extend({
  kind: z.enum(['order', 'quote', 'invoice', 'credit_memo']),
  format: numberFormatSchema.optional(),
})

export type DocumentNumberRequestInput = z.infer<typeof documentNumberRequestSchema>

export type ChannelCreateInput = z.infer<typeof channelCreateSchema>
export type ChannelUpdateInput = z.infer<typeof channelUpdateSchema>
export type ShippingMethodCreateInput = z.infer<typeof shippingMethodCreateSchema>
export type ShippingMethodUpdateInput = z.infer<typeof shippingMethodUpdateSchema>
export type DeliveryWindowCreateInput = z.infer<typeof deliveryWindowCreateSchema>
export type DeliveryWindowUpdateInput = z.infer<typeof deliveryWindowUpdateSchema>
export type PaymentMethodCreateInput = z.infer<typeof paymentMethodCreateSchema>
export type PaymentMethodUpdateInput = z.infer<typeof paymentMethodUpdateSchema>
export type TaxRateCreateInput = z.infer<typeof taxRateCreateSchema>
export type TaxRateUpdateInput = z.infer<typeof taxRateUpdateSchema>
export type DeprecatedOrderPaymentLedgerInput = {
  /** @deprecated Derived from recorded payments. Use sales.payments.create or POST /api/sales/payments. */
  paidTotalAmount?: number
  /** @deprecated Derived from recorded payments. Use sales.payments.create or POST /api/sales/payments. */
  refundedTotalAmount?: number
  /** @deprecated Derived from recorded payments. Use sales.payments.create or POST /api/sales/payments. */
  outstandingAmount?: number
}

export type OrderCreateInput = Omit<
  z.infer<typeof orderCreateSchema>,
  OrderPaymentLedgerField
> & DeprecatedOrderPaymentLedgerInput
export type OrderUpdateInput = Omit<
  z.infer<typeof orderUpdateSchema>,
  OrderPaymentLedgerField
> & DeprecatedOrderPaymentLedgerInput
export type OrderLineCreateInput = z.infer<typeof orderLineCreateSchema>
export type OrderLineUpdateInput = z.infer<typeof orderLineUpdateSchema>
export type OrderAdjustmentCreateInput = z.infer<typeof orderAdjustmentCreateSchema>
export type OrderAdjustmentUpdateInput = z.infer<typeof orderAdjustmentUpdateSchema>
export type QuoteCreateInput = z.infer<typeof quoteCreateSchema>
export type QuoteUpdateInput = z.infer<typeof quoteUpdateSchema>
export type QuoteApprovalClaim = z.infer<typeof quoteApprovalClaimSchema>
/**
 * `approvalClaim` is a command-only input, never part of the HTTP schema: `sales.quotes.create`
 * honours it only from a trusted system caller and ignores it from anyone else.
 */
export type QuoteCreateCommandInput = QuoteCreateInput & { approvalClaim?: QuoteApprovalClaim | null }
export type QuoteApprovalRequirement = z.infer<typeof quoteApprovalRequirementSchema>
export type DocumentCreationKeyRetireInput = z.infer<typeof documentCreationKeyRetireSchema>
export type QuoteLineCreateInput = z.infer<typeof quoteLineCreateSchema>
export type QuoteLineUpdateInput = z.infer<typeof quoteLineUpdateSchema>
export type QuoteAdjustmentCreateInput = z.infer<typeof quoteAdjustmentCreateSchema>
export type QuoteAdjustmentUpdateInput = z.infer<typeof quoteAdjustmentUpdateSchema>
export type ShipmentCreateInput = z.infer<typeof shipmentCreateSchema>
export type ShipmentUpdateInput = z.infer<typeof shipmentUpdateSchema>
export type ReturnCreateInput = z.infer<typeof returnCreateSchema>
export type ReturnUpdateInput = z.infer<typeof returnUpdateSchema>
export type ReturnDeleteInput = z.infer<typeof returnDeleteSchema>
export type InvoiceCreateInput = z.infer<typeof invoiceCreateSchema>
export type InvoiceUpdateInput = z.infer<typeof invoiceUpdateSchema>
export type InvoiceLineInput = z.infer<typeof invoiceLineInputSchema>
export type CreditMemoCreateInput = z.infer<typeof creditMemoCreateSchema>
export type CreditMemoUpdateInput = z.infer<typeof creditMemoUpdateSchema>
export const QUOTE_SEND_CC_LIMIT = 10

export const quoteSendCcAddressSchema = z.string().trim().email()

export const quoteSendSchema = z.object({
  quoteId: z.string().uuid(),
  validForDays: quoteValidityDaysSchema.default(DEFAULT_QUOTE_VALID_FOR_DAYS),
  cc: z.array(quoteSendCcAddressSchema).max(QUOTE_SEND_CC_LIMIT).default([]),
})

export const quoteAcceptSchema = z.object({
  token: z.string().uuid(),
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
})

export type PaymentCreateInput = z.infer<typeof paymentCreateSchema>
export type PaymentUpdateInput = z.infer<typeof paymentUpdateSchema>
export type NoteCreateInput = z.infer<typeof noteCreateSchema>
export type NoteUpdateInput = z.infer<typeof noteUpdateSchema>
export type SalesTagCreateInput = z.infer<typeof salesTagCreateSchema>
export type SalesTagUpdateInput = z.infer<typeof salesTagUpdateSchema>
export type DocumentAddressCreateInput = z.infer<typeof documentAddressCreateSchema>
export type DocumentAddressUpdateInput = z.infer<typeof documentAddressUpdateSchema>
export type DocumentAddressDeleteInput = z.infer<typeof documentAddressDeleteSchema>
export type QuoteSendInput = z.infer<typeof quoteSendSchema>
export type QuoteAcceptInput = z.infer<typeof quoteAcceptSchema>
