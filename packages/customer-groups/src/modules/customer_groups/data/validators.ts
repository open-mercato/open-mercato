import { z } from 'zod'
import { isDecimalInput, isNegativeDecimal, withDecimalCaps } from '@open-mercato/shared/lib/decimal'
import { moneyInputSchema as sharedMoneyInputSchema } from '@open-mercato/shared/lib/money'
import { isUuidListParam, splitIdListParam } from '@open-mercato/shared/lib/crud/ids'

const uuid = () => z.string().uuid()

const emptyStringToNull = (value: unknown): unknown => {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

// Plain optional string fields that map to nullable columns: blanking a previously-set
// value on edit must transmit null to clear it, not be silently dropped. Mirrors
// `clearableStringSchema` in `customers/data/validators.ts`.
const clearableStringSchema = (max: number) =>
  z.preprocess(emptyStringToNull, z.string().trim().max(max).nullable().optional())

const clearableDateSchema = z.preprocess(
  emptyStringToNull,
  z.coerce.date().nullable().optional(),
)

const clearableUuidSchema = z.preprocess(emptyStringToNull, uuid().nullable().optional())

const clearableMetadataSchema = z.preprocess(
  (value) => (value === '' ? null : value),
  z.record(z.string(), z.unknown()).nullable().optional(),
)

// Slug-safe identifier used as the stable code across imports and rules (spec §5.1:
// "stable identifier used in imports and rules"). Mirrors the `tagCreateSchema.slug`
// pattern in `customers/data/validators.ts`.
const codeSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9_-]+$/, 'Code must be lowercase and may contain dashes or underscores')

const nameSchema = z.string().trim().min(1).max(200)

// Spec §5.1: a group's ancestor chain (the group itself plus every parent up to the
// root) is capped at 5 levels. Also the walk limit of `customerGroupsService`'s
// ancestor resolution — anything deeper would silently lose inherited terms.
export const CUSTOMER_GROUP_MAX_ANCESTOR_DEPTH = 5

// Column bounds: without them an out-of-range value reaches Postgres and fails as a raw
// numeric-overflow 500 instead of a 400. `int4` is the `int` column type of `priority`
// and `payment_terms_days`; `numeric(16,2)` holds at most 14 integer digits.
const INT4_MAX = 2147483647
// Priorities are floored well above `int4`'s minimum: reorder parks rows below the
// tenant's lowest priority and adopt places placeholders 10 below it, and both must stay
// inside `int4` or they fail as a raw overflow 500.
const PRIORITY_MIN = -1000000000

export const customerGroupKindValues = ['b2c', 'b2b', 'internal', 'partner'] as const
export const customerGroupKindSchema = z.enum(customerGroupKindValues)

export const customerGroupMembershipSourceValues = ['manual', 'import', 'rule', 'onboarding'] as const
export const customerGroupMembershipSourceSchema = z.enum(customerGroupMembershipSourceValues)

// Release 5 (D-R5-1): no `either` value — see `CustomerGroupTerms.approvalPolicy`.
export const customerGroupApprovalPolicyValues = ['buyer', 'merchant', 'both'] as const
export const customerGroupApprovalPolicySchema = z.enum(customerGroupApprovalPolicyValues)

export const customerCreditLedgerEntryTypeValues = ['reserve', 'release', 'settle', 'adjust'] as const
export const customerCreditLedgerEntryTypeSchema = z.enum(customerCreditLedgerEntryTypeValues)

export const customerCreditLedgerSourceTypeValues = ['checkout', 'order', 'invoice', 'payment', 'manual'] as const
export const customerCreditLedgerSourceTypeSchema = z.enum(customerCreditLedgerSourceTypeValues)

export const customerCreditLedgerActorTypeValues = ['staff_user', 'system'] as const
export const customerCreditLedgerActorTypeSchema = z.enum(customerCreditLedgerActorTypeValues)

// Default-free field set shared by the create and update schemas. Zod v4's `.partial()`
// keeps an inner `.default()`, so deriving the update schema from the create schema
// injected `isDefault: false` / `isActive: true` into every partial update and silently
// overwrote stored values. Defaults live on the create schema only.
const customerGroupBaseShape = {
  organizationId: uuid().nullable().optional(),
  tenantId: uuid(),
  code: codeSchema,
  name: nameSchema,
  description: clearableStringSchema(4000),
  kind: customerGroupKindSchema,
  parentId: clearableUuidSchema,
  // Not floored at 0: reconcile adopt places orphan placeholders below the tenant's
  // lowest priority (spec §8.2: "priority at the bottom"), which can be negative, and the
  // edit form must still be able to save such a group.
  priority: z.number().int().min(PRIORITY_MIN).max(INT4_MAX),
  isDefault: z.boolean(),
  isActive: z.boolean(),
  metadata: clearableMetadataSchema,
}

export const customerGroupCreateSchema = z.object({
  ...customerGroupBaseShape,
  isDefault: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
})

export type CustomerGroupCreateInput = z.infer<typeof customerGroupCreateSchema>

export const customerGroupUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(z.object(customerGroupBaseShape).partial())

export type CustomerGroupUpdateInput = z.infer<typeof customerGroupUpdateSchema>

export const customerGroupDeleteSchema = z.object({
  id: uuid(),
})

export type CustomerGroupDeleteInput = z.infer<typeof customerGroupDeleteSchema>

const customerGroupMembershipCreateBaseSchema = z.object({
  organizationId: uuid().nullable().optional(),
  tenantId: uuid(),
  groupId: uuid(),
  customerId: uuid(),
  source: customerGroupMembershipSourceSchema.optional().default('manual'),
  validFrom: clearableDateSchema,
  validUntil: clearableDateSchema,
  assignedByUserId: clearableUuidSchema,
  notes: clearableStringSchema(2000),
})

// Server-owned fields: the tenant comes from the session, the organization from the
// referenced customer, and `assignedByUserId` from the acting user.
const membershipServerOwnedFields = { organizationId: true, tenantId: true, assignedByUserId: true } as const

export const customerGroupMembershipCreateRequestSchema =
  customerGroupMembershipCreateBaseSchema.omit(membershipServerOwnedFields)

export const customerGroupMembershipCreateSchema = customerGroupMembershipCreateBaseSchema
  .refine(
    (payload) =>
      !payload.validFrom || !payload.validUntil || payload.validFrom <= payload.validUntil,
    {
      message: 'validFrom must be before or equal to validUntil',
      path: ['validUntil'],
    },
  )

export type CustomerGroupMembershipCreateInput = z.infer<typeof customerGroupMembershipCreateSchema>

const customerGroupMembershipUpdateBaseSchema = z
  .object({
    id: uuid(),
  })
  .merge(
    z.object({
      organizationId: uuid().nullable().optional(),
      tenantId: uuid(),
      groupId: uuid().optional(),
      customerId: uuid().optional(),
      source: customerGroupMembershipSourceSchema.optional(),
      validFrom: clearableDateSchema,
      validUntil: clearableDateSchema,
      assignedByUserId: clearableUuidSchema,
      notes: clearableStringSchema(2000),
    }),
  )

export const customerGroupMembershipUpdateRequestSchema =
  customerGroupMembershipUpdateBaseSchema.omit(membershipServerOwnedFields)

export const customerGroupMembershipUpdateSchema = customerGroupMembershipUpdateBaseSchema.refine(
  (payload) =>
    !payload.validFrom || !payload.validUntil || payload.validFrom <= payload.validUntil,
  {
    message: 'validFrom must be before or equal to validUntil',
    path: ['validUntil'],
  },
)

export type CustomerGroupMembershipUpdateInput = z.infer<typeof customerGroupMembershipUpdateSchema>

export const customerGroupMembershipDeleteSchema = z.object({
  id: uuid(),
})

export type CustomerGroupMembershipDeleteInput = z.infer<typeof customerGroupMembershipDeleteSchema>

// Drag-reorder payload for the admin group list (Step 1.7): an ordered array of
// `CustomerGroup` ids. A full ordering renumbers `priority` in gaps of 10; a partial
// one permutes the listed groups' existing priorities — see commands/reorderGroups.ts.
export const customerGroupReorderSchema = z.object({
  tenantId: uuid(),
  ids: z.array(uuid()).min(1),
})

export type CustomerGroupReorderInput = z.infer<typeof customerGroupReorderSchema>

// Optional/nullable non-negative number field (payment days, credit/order thresholds):
// blanking a previously-set value on edit must transmit null to clear it (same rationale
// as `clearableStringSchema` above), and negative input is rejected server-side to match
// the UI's inline validation (spec acceptance criterion: "Numeric fields... reject
// negative input inline").
const clearableNonNegativeIntSchema = z.preprocess(
  emptyStringToNull,
  z.coerce.number().int().min(0).max(INT4_MAX).nullable().optional(),
)

const moneyInputSchema = <T extends z.ZodType>(schema: T) => withDecimalCaps(schema)

const clearableNonNegativeNumberSchema = z.preprocess(
  emptyStringToNull,
  moneyInputSchema(z.coerce.number().min(0)).nullable().optional(),
)

const currencyCodeSchema = clearableStringSchema(4)

// Release 5 (spec §5.3): the terms currency must be an ISO 4217 code of three uppercase
// letters, so `eur` is refused instead of sending every cart to approval. Blank or null
// clears the value back to inheriting.
const isoCurrencyCodeSchema = z.preprocess(
  emptyStringToNull,
  z.string().regex(/^[A-Z]{3}$/).nullable().optional(),
)

export const assortmentScopeSchema = z
  .object({
    categoryIds: z.array(uuid()).optional(),
    tagIds: z.array(uuid()).optional(),
    excludeProductIds: z.array(uuid()).optional(),
    excludeCategoryIds: z.array(uuid()).optional(),
    excludeTagIds: z.array(uuid()).optional(),
  })
  .strict()
  .nullable()

export type AssortmentScopeInput = z.infer<typeof assortmentScopeSchema>

// Default-free, for the same reason as `customerGroupBaseShape` above.
const customerGroupTermsBaseShape = {
  organizationId: uuid().nullable().optional(),
  tenantId: uuid(),
  groupId: uuid(),
  priceKindId: clearableUuidSchema,
  paymentTermsDays: clearableNonNegativeIntSchema,
  allowPurchaseOnAccount: z.boolean().nullable().optional(),
  defaultCreditLimit: clearableNonNegativeNumberSchema,
  creditCurrencyCode: currencyCodeSchema,
  approvalRequiredAbove: clearableNonNegativeNumberSchema,
  minOrderValue: clearableNonNegativeNumberSchema,
  termsCurrencyCode: isoCurrencyCodeSchema,
  approvalPolicy: customerGroupApprovalPolicySchema.nullable().optional(),
  allowQuoteRequests: z.boolean().nullable().optional(),
  requiresPoNumber: z.boolean().nullable().optional(),
  assortmentScope: assortmentScopeSchema.optional(),
  metadata: clearableMetadataSchema,
}

export const customerGroupTermsCreateSchema = z.object(customerGroupTermsBaseShape)

export type CustomerGroupTermsCreateInput = z.infer<typeof customerGroupTermsCreateSchema>

export const customerGroupTermsUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(z.object(customerGroupTermsBaseShape).partial())

export type CustomerGroupTermsUpdateInput = z.infer<typeof customerGroupTermsUpdateSchema>

export const customerGroupTermsDeleteSchema = z.object({
  id: uuid(),
})

export type CustomerGroupTermsDeleteInput = z.infer<typeof customerGroupTermsDeleteSchema>

// Entity-shape validators for `CustomerCreditAccount` (spec §5.4). The credit limit is a
// `MoneyInput` (decimal-string amount, never a JSON number) and the account currency is
// an ISO 4217 code that the limit's currency must match. The account currency and the
// customer are the account's identity and fixed at create, so the update schema omits them;
// the update command compares a new limit against the stored account currency.
const ISO_CURRENCY_CODE = /^[A-Z]{3}$/
const creditAccountCurrencyCodeSchema = z.string().trim().toUpperCase().regex(ISO_CURRENCY_CODE)

const nonNegativeCreditLimitSchema = sharedMoneyInputSchema.refine(
  (value) => !isDecimalInput(value.amount) || !isNegativeDecimal(value.amount),
  { message: 'creditLimit must not be negative', path: ['amount'] },
)

export const creditAccountHoldReasonRequiredWhenOnHold = (payload: {
  isOnHold?: boolean
  holdReason?: string | null
}) => !payload.isOnHold || !!payload.holdReason

const creditAccountLimitMatchesCurrency = (payload: {
  currencyCode?: string
  creditLimit?: { currencyCode: string }
}) =>
  !payload.currencyCode ||
  !payload.creditLimit ||
  !ISO_CURRENCY_CODE.test(payload.currencyCode) ||
  !ISO_CURRENCY_CODE.test(payload.creditLimit.currencyCode) ||
  payload.creditLimit.currencyCode === payload.currencyCode

export const customerCreditAccountCreateBaseSchema = z.object({
  organizationId: uuid(),
  tenantId: uuid(),
  customerId: uuid(),
  currencyCode: creditAccountCurrencyCodeSchema,
  creditLimit: nonNegativeCreditLimitSchema,
  isOnHold: z.boolean().optional().default(false),
  holdReason: clearableStringSchema(2000),
  updatedByUserId: clearableUuidSchema,
})

export const customerCreditAccountCreateSchema = customerCreditAccountCreateBaseSchema
  .refine(creditAccountHoldReasonRequiredWhenOnHold, {
    message: 'holdReason is required when isOnHold is true',
    path: ['holdReason'],
  })
  .refine(creditAccountLimitMatchesCurrency, {
    message: 'creditLimit currency must match the account currency',
    path: ['creditLimit', 'currencyCode'],
  })

export type CustomerCreditAccountCreateInput = z.infer<typeof customerCreditAccountCreateSchema>

export const customerCreditAccountUpdateBaseSchema = z
  .object({
    id: uuid(),
  })
  .merge(
    z.object({
      organizationId: uuid().optional(),
      tenantId: uuid().optional(),
      creditLimit: nonNegativeCreditLimitSchema.optional(),
      isOnHold: z.boolean().optional(),
      holdReason: clearableStringSchema(2000),
      updatedByUserId: clearableUuidSchema,
    }),
  )

export const customerCreditAccountUpdateSchema = customerCreditAccountUpdateBaseSchema
  .refine(creditAccountHoldReasonRequiredWhenOnHold, {
    message: 'holdReason is required when isOnHold is true',
    path: ['holdReason'],
  })

export type CustomerCreditAccountUpdateInput = z.infer<typeof customerCreditAccountUpdateSchema>

// Staff request schemas for the credit-account routes (spec §9). The account currency is
// `creditLimit.currencyCode` on create and the stored account currency on update; scope,
// customer and currency fields are never taken from a request body.
export const creditLimitInputSchema = nonNegativeCreditLimitSchema

const creditAccountRequestHoldShape = {
  isOnHold: z.boolean().optional(),
  holdReason: clearableStringSchema(2000),
}

export const customerCreditAccountCreateRequestBaseSchema = z
  .object({
    customerId: uuid(),
    creditLimit: creditLimitInputSchema,
    ...creditAccountRequestHoldShape,
  })
  .strict()

export const customerCreditAccountCreateRequestSchema = customerCreditAccountCreateRequestBaseSchema.refine(
  creditAccountHoldReasonRequiredWhenOnHold,
  { message: 'holdReason is required when isOnHold is true', path: ['holdReason'] },
)

export type CustomerCreditAccountCreateRequest = z.infer<typeof customerCreditAccountCreateRequestSchema>

export const customerCreditAccountUpdateRequestSchema = z.object({
  id: uuid(),
  creditLimit: creditLimitInputSchema.optional(),
  ...creditAccountRequestHoldShape,
})

export type CustomerCreditAccountUpdateRequest = z.infer<typeof customerCreditAccountUpdateRequestSchema>

const CREDIT_ACCOUNT_IDS_FILTER_MAX = 100

const creditAccountIdsFilterSchema = z
  .string()
  .refine(isUuidListParam, { message: 'ids must be a comma-separated list of UUIDs' })
  .refine((value) => splitIdListParam(value).length <= CREDIT_ACCOUNT_IDS_FILTER_MAX, {
    message: `ids accepts at most ${CREDIT_ACCOUNT_IDS_FILTER_MAX} values`,
  })

export const customerCreditAccountListQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
    id: uuid().optional(),
    customerId: uuid().optional(),
    currencyCode: creditAccountCurrencyCodeSchema.optional(),
    isOnHold: z.string().optional(),
    ids: creditAccountIdsFilterSchema.optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

export type CustomerCreditAccountListQuery = z.infer<typeof customerCreditAccountListQuerySchema>

export const customerCreditLedgerListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
})

export type CustomerCreditLedgerListQuery = z.infer<typeof customerCreditLedgerListQuerySchema>

// `POST …/credit-accounts/:id/adjust` (spec §9). The amount is signed; the command checks
// the account currency, its precision and zero, so the schema never does money arithmetic.
const customerCreditAdjustBaseSchema = z.object({
  amount: sharedMoneyInputSchema,
  note: z.string().trim().min(1).max(2000),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
})

export const customerCreditAdjustRequestSchema = customerCreditAdjustBaseSchema.strict()

export type CustomerCreditAdjustRequest = z.infer<typeof customerCreditAdjustRequestSchema>

export const customerCreditAdjustCommandSchema = customerCreditAdjustBaseSchema.extend({
  creditAccountId: uuid(),
  amount: z.unknown(),
})

export type CustomerCreditAdjustCommandInput = z.infer<typeof customerCreditAdjustCommandSchema>

export const customerCreditAccountDeleteSchema = z.object({
  id: uuid(),
})

export type CustomerCreditAccountDeleteInput = z.infer<typeof customerCreditAccountDeleteSchema>

// Purchase approvals (spec §5.6): entity-shape enums. Requests and decisions arrive through
// the service (§6), never through a public create route.
export const customerPurchaseApprovalActorTypeValues = ['customer_user', 'staff_user'] as const
export const customerPurchaseApprovalActorTypeSchema = z.enum(customerPurchaseApprovalActorTypeValues)

export const customerPurchaseApprovalSubjectTypeValues = ['cart', 'quote'] as const
export const customerPurchaseApprovalSubjectTypeSchema = z.enum(customerPurchaseApprovalSubjectTypeValues)

export const customerPurchaseApprovalStatusValues = ['pending', 'approved', 'rejected', 'expired', 'withdrawn'] as const
export const customerPurchaseApprovalStatusSchema = z.enum(customerPurchaseApprovalStatusValues)

export const customerPurchaseApprovalSlotDecisionValues = ['pending', 'approved', 'rejected', 'not_required'] as const
export const customerPurchaseApprovalSlotDecisionSchema = z.enum(customerPurchaseApprovalSlotDecisionValues)

export const customerPurchaseApprovalWithdrawnReasonValues = [
  'requester',
  'cart_merged',
  'cart_expired',
  'cart_purged',
  'cart_converted_as_quote',
] as const
export const customerPurchaseApprovalWithdrawnReasonSchema = z.enum(customerPurchaseApprovalWithdrawnReasonValues)


// Purchase-approval routes (spec §9, §9.2). The decide body is shared by the staff and portal
// routes and is `.strict()`: the deciding actor, tenant, organization and company always come
// from the authenticated session, never from the body.
export const customerPurchaseApprovalDecideRequestSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    note: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()

export type CustomerPurchaseApprovalDecideRequest = z.infer<typeof customerPurchaseApprovalDecideRequestSchema>

const PURCHASE_APPROVAL_IDS_FILTER_MAX = 100

const purchaseApprovalIdsFilterSchema = z
  .string()
  .refine(isUuidListParam, { message: 'ids must be a comma-separated list of UUIDs' })
  .refine((value) => splitIdListParam(value).length <= PURCHASE_APPROVAL_IDS_FILTER_MAX, {
    message: `ids accepts at most ${PURCHASE_APPROVAL_IDS_FILTER_MAX} values`,
  })

export const customerPurchaseApprovalListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: customerPurchaseApprovalStatusSchema.optional(),
  customerId: uuid().optional(),
  subjectType: customerPurchaseApprovalSubjectTypeSchema.optional(),
  ids: purchaseApprovalIdsFilterSchema.optional(),
})

export type CustomerPurchaseApprovalListQuery = z.infer<typeof customerPurchaseApprovalListQuerySchema>

export const customerPurchaseApprovalPortalListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

export type CustomerPurchaseApprovalPortalListQuery = z.infer<typeof customerPurchaseApprovalPortalListQuerySchema>
