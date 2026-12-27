import { z } from 'zod'

const uuid = () => z.string().uuid()

const scopedSchema = z.object({
  organizationId: uuid(),
  tenantId: uuid(),
})

// The policy integer columns are Postgres `integer`; a larger value would reach the
// database and fail there as a 500 instead of a field error.
export const AVAILABILITY_POLICY_INTEGER_MAX = 2147483647
export const AVAILABILITY_POLICY_INTEGER_TOO_LARGE_MESSAGE_KEY = 'availability.policies.errors.integerTooLarge'

const boundedInt = (min: number) =>
  z.number().int().min(min).max(AVAILABILITY_POLICY_INTEGER_MAX, { message: AVAILABILITY_POLICY_INTEGER_TOO_LARGE_MESSAGE_KEY })
const nonNegativeInt = () => boundedInt(0)
const positiveInt = () => boundedInt(1)

const policyFieldsSchema = z.object({
  storeId: uuid().nullable().optional(),
  productId: uuid().nullable().optional(),
  variantId: uuid().nullable().optional(),
  isStockManaged: z.boolean().nullable().optional(),
  allowBackorder: z.boolean().optional(),
  backorderLeadTimeDays: nonNegativeInt().nullable().optional(),
  preorderReleaseAt: z.coerce.date().nullable().optional(),
  lowStockThreshold: nonNegativeInt().nullable().optional(),
  minOrderQuantity: nonNegativeInt().nullable().optional(),
  maxOrderQuantity: nonNegativeInt().nullable().optional(),
  quantityIncrement: positiveInt().nullable().optional(),
  hideWhenOutOfStock: z.boolean().optional(),
  isActive: z.boolean().optional(),
})

export const AVAILABILITY_POLICY_VARIANT_REQUIRES_PRODUCT_MESSAGE_KEY =
  'availability.policies.errors.variantRequiresProduct'
export const AVAILABILITY_POLICY_BACKORDER_REQUIRES_LEAD_TIME_MESSAGE_KEY =
  'availability.policies.errors.backorderRequiresLeadTime'
export const AVAILABILITY_POLICY_MAX_BELOW_MIN_MESSAGE_KEY = 'availability.policies.errors.maxBelowMin'

type PolicyConstraintFields = {
  productId?: string | null
  variantId?: string | null
  allowBackorder?: boolean
  backorderLeadTimeDays?: number | null
  minOrderQuantity?: number | null
  maxOrderQuantity?: number | null
}

function refinePolicyConstraints<T extends z.ZodType<PolicyConstraintFields>>(schema: T) {
  return schema
    .refine((val) => !(val.variantId && !val.productId), {
      message: AVAILABILITY_POLICY_VARIANT_REQUIRES_PRODUCT_MESSAGE_KEY,
      path: ['variantId'],
    })
    .refine((val) => !(val.allowBackorder && val.backorderLeadTimeDays == null), {
      message: AVAILABILITY_POLICY_BACKORDER_REQUIRES_LEAD_TIME_MESSAGE_KEY,
      path: ['backorderLeadTimeDays'],
    })
    .refine(
      (val) =>
        !(val.minOrderQuantity != null && val.maxOrderQuantity != null && val.maxOrderQuantity < val.minOrderQuantity),
      { message: AVAILABILITY_POLICY_MAX_BELOW_MIN_MESSAGE_KEY, path: ['maxOrderQuantity'] },
    )
}

export const availabilityPolicyCreateSchema = refinePolicyConstraints(
  scopedSchema.extend(policyFieldsSchema.shape),
)

// Cross-field constraints (variant requires product, backorder requires lead time, max >= min)
// are NOT re-checked here at the zod layer: a partial update payload may touch only one side of
// a constraint while the other side's value already satisfies it in the stored row. The update
// command (commands/policies.ts) re-validates the same constraints against the merged
// (existing-row + patch) record, where the full picture is available.
export const availabilityPolicyUpdateSchema = z
  .object({ id: uuid() })
  .merge(scopedSchema.extend(policyFieldsSchema.shape).partial())

export const availabilityPolicyDeleteSchema = scopedSchema.extend({ id: uuid() })

/** Re-applies the create-time cross-field constraints to a merged (existing + patch) record. Used by the update command. */
export const availabilityPolicyMergedConstraintsSchema = refinePolicyConstraints(policyFieldsSchema)

export type AvailabilityPolicyCreateInput = z.infer<typeof availabilityPolicyCreateSchema>
export type AvailabilityPolicyUpdateInput = z.infer<typeof availabilityPolicyUpdateSchema>

/** Scale of the `wms` quantity columns (`numeric(16,4)`); hold quantities use the same scale (§4.1 "Validation"). */
export const AVAILABILITY_QUANTITY_DECIMAL_PLACES = 4

const hasAtMostQuantityDecimalPlaces = (value: number) =>
  Number(value.toFixed(AVAILABILITY_QUANTITY_DECIMAL_PLACES)) === value

/** A finite decimal quantity with at most 4 decimal places: positive, or non-negative with `{ allowZero: true }`. */
export function availabilityDecimalQuantitySchema(options: { allowZero?: boolean } = {}) {
  const finite = z.number().finite()
  const bounded = options.allowZero ? finite.min(0) : finite.positive()
  return bounded.refine(hasAtMostQuantityDecimalPlaces)
}

export const availabilityReservationSourceTypeSchema = z.literal('checkout')
export const availabilityReservationStatusSchema = z.enum(['active', 'committed', 'released', 'expired', 'stock_lost'])
export const availabilityReservationLineOutcomeSchema = z.enum([
  'held',
  'not_tracked',
  'preorder',
  'backorder',
  'shortfall',
])

export const availabilityReservationItemSnapshotSchema = z.object({
  catalogProductId: uuid(),
  catalogVariantId: uuid().nullable(),
  requested: availabilityDecimalQuantitySchema(),
  outcome: availabilityReservationLineOutcomeSchema,
  heldQuantity: availabilityDecimalQuantitySchema({ allowZero: true }),
  backorderQuantity: availabilityDecimalQuantitySchema({ allowZero: true }),
})

export const availabilityReservationItemsSnapshotSchema = z.array(availabilityReservationItemSnapshotSchema).min(1)

export const availabilityShortfallLineSchema = z.object({
  catalogProductId: uuid(),
  catalogVariantId: uuid().nullable(),
  requested: availabilityDecimalQuantitySchema(),
  available: z.number().finite().min(0),
})

export type AvailabilityReservationSourceTypeInput = z.infer<typeof availabilityReservationSourceTypeSchema>
export type AvailabilityReservationStatusInput = z.infer<typeof availabilityReservationStatusSchema>
export type AvailabilityReservationLineOutcomeInput = z.infer<typeof availabilityReservationLineOutcomeSchema>
export type AvailabilityReservationItemSnapshotInput = z.infer<typeof availabilityReservationItemSnapshotSchema>
export type AvailabilityShortfallLine = z.infer<typeof availabilityShortfallLineSchema>

export const AVAILABILITY_RESERVATION_DUPLICATE_LINE_MESSAGE_KEY = 'availability.reservations.errors.duplicateLine'

const availabilityReserveItemInputSchema = z.object({
  catalogProductId: uuid(),
  catalogVariantId: uuid().nullable().optional(),
  quantity: availabilityDecimalQuantitySchema(),
})

const availabilityReservationKeySchema = z.string().trim().min(1).max(200)

/** `availability.reserve` input (§4.1 "Validation"). The caller sums duplicate cart lines before calling. */
export const availabilityReserveInputSchema = scopedSchema.extend({
  items: z
    .array(availabilityReserveItemInputSchema)
    .min(1)
    .superRefine((items, ctx) => {
      const seen = new Set<string>()
      items.forEach((item, index) => {
        const key = `${item.catalogProductId}:${item.catalogVariantId ?? ''}`
        if (seen.has(key)) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'catalogVariantId'],
            message: AVAILABILITY_RESERVATION_DUPLICATE_LINE_MESSAGE_KEY,
          })
        }
        seen.add(key)
      })
    }),
  sourceType: availabilityReservationSourceTypeSchema,
  sourceId: availabilityReservationKeySchema,
  idempotencyKey: availabilityReservationKeySchema,
  ttlSeconds: z.number().int().min(60).max(3600).optional().default(900),
  warehouseIds: z.array(uuid()).min(1).nullable().optional(),
  storeId: uuid().nullable().optional(),
})

/** `availability.release` input. `reason` has the bound of `wms.inventory.release`, because it is also written to the `wms` rows. */
export const availabilityReleaseInputSchema = scopedSchema.extend({
  idempotencyKey: availabilityReservationKeySchema,
  reason: z.string().trim().min(1).max(120),
})

/**
 * `availability.commit` input (§4.1). The key has the bounds of `reserve`; the order id is a uuid,
 * lowercased like Postgres returns it, so a replay matches the stored `order_id`.
 */
export const availabilityCommitInputSchema = scopedSchema.extend({
  idempotencyKey: availabilityReservationKeySchema,
  orderId: uuid().transform((value) => value.toLowerCase()),
})

export type AvailabilityReserveInput = z.infer<typeof availabilityReserveInputSchema>
export type AvailabilityReserveRawInput = z.input<typeof availabilityReserveInputSchema>
export type AvailabilityReleaseInput = z.infer<typeof availabilityReleaseInputSchema>
export type AvailabilityCommitInput = z.infer<typeof availabilityCommitInputSchema>
