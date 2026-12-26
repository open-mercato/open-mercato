import { z } from 'zod'
import { isValidPhoneNumber } from '@open-mercato/shared/lib/phone'
import { isAllowedMeetingEntryPointUri, isAllowedMeetingUrl, MEETING_ENTRY_POINT_TYPES } from '@open-mercato/shared/lib/url/meetingEntryPoint'
import {
  compareDecimals,
  countDecimalPlaces,
  positiveDecimalStringSchema,
  nonNegativeDecimalStringSchema,
  withDecimalCaps,
} from '@open-mercato/shared/lib/decimal'
import { moneyInputSchema as moneyValueSchema } from '@open-mercato/shared/lib/money'
import { COORDINATE_RANGES } from '@open-mercato/shared/lib/location/coordinates'
import { dictionaryEntrySortModeSchema } from '@open-mercato/core/modules/dictionaries/lib/entrySort'
import { addressCustomValuesSchema } from '@open-mercato/core/modules/entities/lib/addressCustomValuesSchema'
import { calendarEventTypeBehaviorSchema } from '../calendar-event-types'
import { calendarDayStartInstant, calendarInstantToWallTime, calendarWallTimeToInstant, isCalendarTimezone } from '../lib/calendar/timezone'
import { PIPELINE_STAGE_COLOR_TONES } from '../lib/pipelineStageColors'
import {
  COMPANY_RELATIONSHIP_TYPE_KIND,
  COMPANY_RELATIONSHIP_TYPE_MAX_DISTINCT,
  COMPANY_RELATIONSHIP_TYPE_MAX_LENGTH,
  COMPANY_RELATIONSHIP_TYPE_MAX_RAW,
  normalizeCompanyRelationshipToken,
} from '../lib/companyRelationshipTypeConstants'
import { DEAL_LINE_DECIMAL_PLACES, DEAL_LINE_MAX_QUANTITY, isDealLineAmount } from '../lib/dealLineCalculator'
import { DEAL_TYPE_MAX_LENGTH } from '../lib/dealTypeConstants'
import { RELATIONSHIP_HEALTH_MAX_LENGTH } from '../lib/relationshipHealthConstants'
import { COMPANY_IDENTIFIER_TYPE_PATTERN, isCompanyIdentifierCountry } from '../lib/companyIdentifierTypes'

const uuid = () => z.string().uuid()

export const companyParentIdSchema = uuid().toLowerCase()

export const CUSTOMER_PHONE_INVALID_MESSAGE_KEY = 'customers.people.form.primaryPhone.invalid'
export const CUSTOMER_EMAIL_INVALID_MESSAGE_KEY = 'customers.people.form.primaryEmail.invalid'
export const CUSTOMER_URL_INVALID_MESSAGE_KEY = 'customers.people.form.websiteUrl.invalid'
export const ACTIVITY_DATE_REQUIRED_MESSAGE_KEY = 'customers.activities.errors.dateRequired'
export const ACTIVITY_TIME_REQUIRED_MESSAGE_KEY = 'customers.activities.errors.timeRequired'
export const ACTIVITY_PHONE_REQUIRED_MESSAGE_KEY = 'customers.activities.errors.phoneRequired'
export const ACTIVITY_PHONE_INVALID_MESSAGE_KEY = 'customers.activities.errors.phoneInvalid'
export const INTERACTION_EMAIL_PARENT_REQUIRED_MESSAGE_KEY = 'customers.errors.interaction_email_parent_required'
export const INTERACTION_PARTICIPANT_IDENTITY_REQUIRED_MESSAGE_KEY = 'customers.activities.errors.participantIdentityRequired'
export const INTERACTION_PARTICIPANT_EMAIL_INVALID_MESSAGE_KEY = 'customers.activities.errors.participantEmailInvalid'

// customer_deals.description is an unbounded `text` column; this cap only exists to keep
// request bodies, fulltext search documents and query-index documents from growing without limit.
export const DEAL_DESCRIPTION_MAX_LENGTH = 50_000

const emptyStringToNull = (value: unknown): unknown => {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

const phoneSchema = z.preprocess(
  emptyStringToNull,
  z
    .string()
    .trim()
    .max(50)
    .refine((val) => isValidPhoneNumber(val), { message: CUSTOMER_PHONE_INVALID_MESSAGE_KEY })
    .nullable()
    .optional(),
)

const clearableEmailSchema = z.preprocess(
  emptyStringToNull,
  z.string().email(CUSTOMER_EMAIL_INVALID_MESSAGE_KEY).max(320).nullable().optional(),
)

const clearableUrlSchema = z.preprocess(
  emptyStringToNull,
  z.string().url(CUSTOMER_URL_INVALID_MESSAGE_KEY).max(300).nullable().optional(),
)

// Domain is a plain (non-URL) string that maps to a nullable column, so blanking
// a previously-set value on edit must transmit null to clear it. See #2529.
const clearableDomainSchema = z.preprocess(
  emptyStringToNull,
  z.string().trim().max(200).nullable().optional(),
)

// Plain optional string fields that map to nullable columns: blanking a previously-set
// value on edit must transmit null to clear it, not be silently dropped. See #3050.
const clearableStringSchema = (max: number) =>
  z.preprocess(emptyStringToNull, z.string().trim().max(max).nullable().optional())

const moneyInputSchema = <T extends z.ZodType>(schema: T) => withDecimalCaps(schema)

// Annual revenue maps to a nullable numeric column. `''`/whitespace/null all clear it;
// `.nullable()` short-circuits before coercion so null does not coerce to 0. See #3050.
const clearableRevenueSchema = z.preprocess(
  (value) => {
    if (typeof value === 'string' && value.trim().length === 0) return null
    return value
  },
  moneyInputSchema(z.coerce.number().min(0)).nullable().optional(),
)

const interactionPhoneNumberSchema = z.string().trim().max(50).optional().nullable()

const scopedSchema = z.object({
  organizationId: uuid(),
  tenantId: uuid(),
})

const nextInteractionSchema = z
  .object({
    at: z.coerce.date(),
    name: z.string().trim().min(1).max(200),
    refId: z.string().trim().max(191).optional().nullable(),
    icon: z.string().trim().max(100).optional().nullable(),
    color: z
      .string()
      .trim()
      .regex(/^#([0-9a-fA-F]{6})$/)
      .optional()
      .nullable(),
  })
  .strict()

const displayNameSchema = z.string().trim().min(1).max(200)

const baseEntitySchema = {
  displayName: displayNameSchema,
  // Nullable so a blanked description on edit clears the column instead of being dropped. See #3050.
  description: clearableStringSchema(4000),
  ownerUserId: uuid().optional(),
  primaryEmail: clearableEmailSchema,
  primaryPhone: phoneSchema,
  status: z.string().trim().max(100).optional(),
  lifecycleStage: z.string().trim().max(100).optional(),
  source: z.string().trim().max(150).optional(),
  temperature: z.string().trim().max(100).optional(),
  renewalQuarter: z.string().trim().max(100).optional(),
  relationshipHealth: clearableStringSchema(RELATIONSHIP_HEALTH_MAX_LENGTH),
  isActive: z.boolean().optional(),
  nextInteraction: nextInteractionSchema.nullable().optional(),
  tags: z.array(uuid()).optional(),
}

const personDetailsSchema = {
  preferredName: z.string().trim().max(120).optional(),
  jobTitle: z.string().trim().max(150).optional(),
  department: z.string().trim().max(150).optional(),
  seniority: z.string().trim().max(100).optional(),
  timezone: z.string().trim().max(120).optional(),
  linkedInUrl: clearableUrlSchema,
  twitterUrl: clearableUrlSchema,
  doNotContact: z.boolean().optional(),
  doNotEmail: z.boolean().optional(),
  companyEntityId: uuid().nullable().optional(),
}

const personFirstNameSchema = z.string().trim().min(1).max(120)
const personLastNameSchema = z.string().trim().min(1).max(120)

export const companyIdentifierDraftSchema = z.strictObject({
  category: z.enum(['tax', 'registration']),
  type: z.string().trim().max(64).regex(COMPANY_IDENTIFIER_TYPE_PATTERN),
  country: z.string().trim().regex(/^[A-Za-z]{2}$/).toUpperCase().refine(isCompanyIdentifierCountry),
  value: z.string().min(1).max(128).refine((value) => value.trim().length > 0 && !value.includes('\u0000')),
})

export const companyIdentifierCreateSchema = companyIdentifierDraftSchema.extend({ companyEntityId: uuid() })
export const companyIdentifierUpdateSchema = companyIdentifierDraftSchema.partial().extend({ id: uuid() })
  .refine(({ id: _id, ...changes }) => Object.keys(changes).length > 0)
export const companyIdentifierDeleteSchema = z.strictObject({ id: uuid() })
export const companyConflictResolutionSchema = z.strictObject({
  conflictId: uuid(),
  resolution: z.enum(['accept_mine', 'merged']),
})
export const companyIdentifierPreviewSchema = companyIdentifierDraftSchema.extend({ companyEntityId: uuid().optional() })
export const companyIdentifierListSchema = z.object({
  companyEntityId: uuid().optional(),
  id: uuid().optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  sortField: z.string().optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
}).refine(({ companyEntityId, id }) => Boolean(companyEntityId || id))

export type CompanyIdentifierDraft = z.infer<typeof companyIdentifierDraftSchema>
export type CompanyIdentifierCreateInput = z.infer<typeof companyIdentifierCreateSchema>
export type CompanyIdentifierUpdateInput = z.infer<typeof companyIdentifierUpdateSchema>
export type CompanyIdentifierDeleteInput = z.infer<typeof companyIdentifierDeleteSchema>
export type CompanyIdentifierPreviewInput = z.infer<typeof companyIdentifierPreviewSchema>

export const COMPANY_TAX_ID_MAX_LENGTH = 64
export const COMPANY_TAX_ID_TOO_LONG_MESSAGE_KEY = 'customers.companies.form.taxId.tooLong'

const companyRelationshipTypeErrorFallbacks = {
  invalid: 'Enter valid company types.',
  tooMany: 'Select at most 32 company types.',
  tooLong: 'A company type can have at most 150 characters.',
}

function companyRelationshipTypeIssue(reason: keyof typeof companyRelationshipTypeErrorFallbacks) {
  const i18nKey = `customers.companies.relationshipTypes.errors.${reason}`
  const i18nFallback = companyRelationshipTypeErrorFallbacks[reason]
  return { code: 'custom' as const, message: i18nFallback, params: { i18nKey, i18nFallback } }
}

export const companyRelationshipTypeListSchema = z.unknown().superRefine((input, ctx) => {
  if (!Array.isArray(input)) {
    ctx.addIssue(companyRelationshipTypeIssue('invalid'))
  } else if (input.length > COMPANY_RELATIONSHIP_TYPE_MAX_RAW) {
    ctx.addIssue(companyRelationshipTypeIssue('tooMany'))
  } else if (input.some((value: unknown) => typeof value !== 'string')) {
    ctx.addIssue(companyRelationshipTypeIssue('invalid'))
  }
}).pipe(
  z.array(z.string())
    .overwrite((tokens) => [...new Set(tokens.map(normalizeCompanyRelationshipToken))])
    .superRefine((tokens, ctx) => {
      if (tokens.some((token) => token === '' || token.includes('\u0000'))) ctx.addIssue(companyRelationshipTypeIssue('invalid'))
      if (tokens.some((token) => token.length > COMPANY_RELATIONSHIP_TYPE_MAX_LENGTH)) {
        ctx.addIssue(companyRelationshipTypeIssue('tooLong'))
      }
      if (tokens.length > COMPANY_RELATIONSHIP_TYPE_MAX_DISTINCT) {
        ctx.addIssue(companyRelationshipTypeIssue('tooMany'))
      }
    }),
)

const companyDetailsSchema = {
  parentCompanyId: companyParentIdSchema.nullable().optional(),
  relationshipType: companyRelationshipTypeListSchema.optional(),
  // Nullable so blanked values on edit clear the columns instead of being dropped. See #3050.
  legalName: clearableStringSchema(200),
  brandName: clearableStringSchema(200),
  domain: clearableDomainSchema,
  websiteUrl: clearableUrlSchema,
  industry: z.string().trim().max(150).optional(),
  sizeBucket: clearableStringSchema(100),
  annualRevenue: clearableRevenueSchema,
  taxId: clearableStringSchema(COMPANY_TAX_ID_MAX_LENGTH),
}

export const personCreateSchema = scopedSchema.extend({
  ...baseEntitySchema,
  displayName: displayNameSchema.optional(),
  firstName: personFirstNameSchema,
  lastName: personLastNameSchema,
  ...personDetailsSchema,
})

export const personUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(
    scopedSchema.extend({
      ...baseEntitySchema,
      ...personDetailsSchema,
      firstName: personFirstNameSchema.optional(),
      lastName: personLastNameSchema.optional(),
    }).partial()
  )

export const companyCreateSchema = scopedSchema.extend({
  ...baseEntitySchema,
  displayName: displayNameSchema,
  ...companyDetailsSchema,
  identifiers: z.array(companyIdentifierDraftSchema).max(32).optional(),
})

export const companyUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(companyCreateSchema.omit({ identifiers: true }).partial())

const dealTypeErrorKey = 'customers.deals.form.dealType.invalid'
const dealTypeSchema = z.preprocess(
  emptyStringToNull,
  z.string(dealTypeErrorKey)
    .max(DEAL_TYPE_MAX_LENGTH, dealTypeErrorKey)
    .refine((value) => !value.includes('\u0000'), dealTypeErrorKey)
    .nullable()
    .optional(),
)

export const dealValueModeSchema = z.enum(['manual', 'line_items'])

// Every field below whose `CustomerDeal` column is `nullable: true` accepts
// `null`, meaning "clear it". `customers.deals.update` was already written for
// that (`if (parsed.x !== undefined) record.x = parsed.x ?? null`); only the
// schema stood in the way, and for the two coercing fields it did something
// worse than reject. `z.coerce.number()` turns `null` into `0` and
// `z.coerce.date()` turns it into the epoch, so a client that read a deal with
// no value set and wrote the record straight back zeroed `value_amount` and
// backdated `expected_close_at` to 1970, silently, under a 200. `ownerUserId`
// already carried `.nullable()` because the bulk owner-update worker hit the
// reject half of this (TC-CRM-069); the other nullable columns needed the same.
export const dealCreateSchema = scopedSchema.extend({
  title: z.string().min(1).max(200),
  description: z.string().max(DEAL_DESCRIPTION_MAX_LENGTH).optional().nullable(),
  // NOT nullable: `status` is `default 'open'` and non-null on the entity.
  status: z.string().max(50).optional(),
  pipelineStage: z.string().max(100).optional().nullable(),
  pipelineId: uuid().optional().nullable(),
  pipelineStageId: uuid().optional().nullable(),
  valueAmount: moneyInputSchema(z.coerce.number().min(0)).optional().nullable(),
  valueCurrency: z.string().min(3).max(3).optional().nullable(),
  valueMode: dealValueModeSchema.optional(),
  probability: z.number().min(0).max(100).optional().nullable(),
  expectedCloseAt: z.coerce.date().optional().nullable(),
  ownerUserId: uuid().optional().nullable(),
  source: z.string().max(150).optional().nullable(),
  dealType: dealTypeSchema,
  closureOutcome: z.enum(['won', 'lost']).optional().nullable(),
  lossReasonId: uuid().optional().nullable(),
  lossNotes: z.string().max(4000).optional().nullable(),
  companyIds: z.array(uuid()).optional(),
  personIds: z.array(uuid()).optional(),
  primaryPersonEntityId: uuid().nullable().optional(),
})

export const dealUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(dealCreateSchema.partial())

export const dealReopenSchema = z.strictObject({
  id: uuid(),
  pipelineStageId: uuid().nullable(),
})

export type DealReopenInput = z.infer<typeof dealReopenSchema>

const dealLineAmountSchema = moneyValueSchema.refine(({ amount }) => isDealLineAmount(amount), {
  path: ['amount'], message: 'customers.deals.lineItems.errors.amount',
})
const hasDealLinePrecision = (value: string) => countDecimalPlaces(value) <= DEAL_LINE_DECIMAL_PLACES

const dealLineFieldsSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  sku: clearableStringSchema(100),
  quantity: positiveDecimalStringSchema.refine(
    (value) => hasDealLinePrecision(value) && compareDecimals(value, DEAL_LINE_MAX_QUANTITY) <= 0,
    { message: 'customers.deals.lineItems.errors.quantity' },
  ),
  unitPrice: dealLineAmountSchema,
  discountType: z.enum(['none', 'percent', 'fixed']).optional(),
  discountPercent: nonNegativeDecimalStringSchema.refine(
    (value) => hasDealLinePrecision(value) && compareDecimals(value, 100) <= 0,
    { message: 'customers.deals.lineItems.errors.discountPercent' },
  ).nullable().optional(),
  discountAmount: dealLineAmountSchema.nullable().optional(),
  position: z.number().int().min(0).max(1_000_000).optional(),
  source: clearableStringSchema(100),
  productId: uuid().nullable().optional(),
  variantId: uuid().nullable().optional(),
})
const dealVersionSchema = z.string().datetime({ offset: true })

export const dealLineCreateSchema = dealLineFieldsSchema.extend({
  dealId: uuid(),
  clientMutationId: uuid().toLowerCase(),
  expectedDealUpdatedAt: dealVersionSchema.optional(),
  valueMode: z.literal('line_items').optional(),
})
export const dealLineUpdateSchema = dealLineFieldsSchema.partial().extend({
  id: uuid(),
  expectedDealUpdatedAt: dealVersionSchema.optional(),
}).refine(({ id: _id, expectedDealUpdatedAt: _version, ...changes }) => Object.keys(changes).length > 0)
export const dealLineDeleteSchema = z.strictObject({
  id: uuid(),
  expectedDealUpdatedAt: dealVersionSchema.optional(),
})
export const dealLineListSchema = z.object({
  dealId: uuid().optional(),
  id: uuid().optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  sortField: z.string().optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
}).refine(({ dealId, id }) => Boolean(dealId || id))

export type DealLineCreateInput = z.infer<typeof dealLineCreateSchema>
export type DealLineUpdateInput = z.infer<typeof dealLineUpdateSchema>
export type DealLineDeleteInput = z.infer<typeof dealLineDeleteSchema>

// Bulk update schemas — used by `api/deals/bulk-update-{owner,stage}/route.ts`. Kept here
// so all deal-write contracts live next to `dealCreateSchema` / `dealUpdateSchema`.
export const dealsBulkUpdateOwnerSchema = z.object({
  ids: z.array(uuid()).min(1).max(10000),
  ownerUserId: uuid().nullable(),
})

export const dealsBulkUpdateStageSchema = z.object({
  ids: z.array(uuid()).min(1).max(10000),
  pipelineStageId: uuid(),
})

export const dealsBulkUpdateResponseSchema = z.object({
  ok: z.boolean(),
  progressJobId: uuid().nullable(),
  message: z.string(),
})

export const dealMergeQuerySchema = z.object({
  left: uuid(),
  right: uuid(),
}).refine(({ left, right }) => left !== right, {
  message: 'customers.deals.merge.errors.distinct_records',
  path: ['right'],
})

const dealMergeAmountSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim().length === 0 ? null : value),
  nonNegativeDecimalStringSchema.nullable(),
)

export const dealMergeScalarSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(DEAL_DESCRIPTION_MAX_LENGTH).nullable(),
  status: z.string().min(1).max(50),
  pipelineStage: z.string().max(100).nullable(),
  pipelineId: uuid().nullable(),
  pipelineStageId: uuid().nullable(),
  valueAmount: dealMergeAmountSchema,
  valueCurrency: z.string().length(3).nullable(),
  probability: z.number().min(0).max(100).nullable(),
  expectedCloseAt: z.coerce.date().nullable(),
  ownerUserId: uuid().nullable(),
  source: z.string().max(150).nullable(),
  closureOutcome: z.enum(['won', 'lost']).nullable().optional(),
  lossReasonId: uuid().nullable(),
  lossNotes: z.string().max(4000).nullable(),
})

export const dealMergeRequestSchema = z.object({
  survivorId: uuid(),
  sourceId: uuid(),
  survivorUpdatedAt: z.string().datetime({ offset: true }),
  sourceUpdatedAt: z.string().datetime({ offset: true }),
  values: dealMergeScalarSchema,
  customFields: z.record(z.string(), z.unknown()),
  personIds: z.array(uuid()).max(1000),
  companyIds: z.array(uuid()).max(1000),
  primaryPersonEntityId: uuid().nullable(),
}).superRefine((value, ctx) => {
  if (value.survivorId === value.sourceId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'customers.deals.merge.errors.distinct_records', path: ['sourceId'] })
  }
  if (value.primaryPersonEntityId && !value.personIds.includes(value.primaryPersonEntityId)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'customers.deals.merge.errors.primary_person', path: ['primaryPersonEntityId'] })
  }
  if ((value.values.pipelineId === null) !== (value.values.pipelineStageId === null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'customers.deals.merge.errors.pipeline_stage', path: ['values', 'pipelineStageId'] })
  }
})

export const dealMergeResponseSchema = z.object({
  ok: z.boolean(),
  survivorId: uuid().nullable(),
  sourceId: uuid().nullable(),
  message: z.string().optional(),
})

export type DealMergeRequest = z.infer<typeof dealMergeRequestSchema>
export type DealMergeScalarValues = z.infer<typeof dealMergeScalarSchema>

export const activityCreateSchema = scopedSchema.extend({
  entityId: uuid(),
  activityType: z.string().min(1).max(100),
  subject: z.string().max(200).optional(),
  body: z.string().max(8000).optional(),
  date: z.string().trim().min(1, ACTIVITY_DATE_REQUIRED_MESSAGE_KEY).optional().nullable(),
  time: z.string().trim().min(1, ACTIVITY_TIME_REQUIRED_MESSAGE_KEY).optional().nullable(),
  phoneNumber: interactionPhoneNumberSchema,
  occurredAt: z.coerce.date().nullable().optional(),
  dealId: uuid().optional(),
  authorUserId: uuid().optional(),
  appearanceIcon: z.string().trim().max(100).optional().nullable(),
  appearanceColor: z
    .string()
    .trim()
    .regex(/^#([0-9a-fA-F]{6})$/)
    .optional()
    .nullable(),
})

export const activityUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(activityCreateSchema.partial())

export const commentCreateSchema = scopedSchema.extend({
  entityId: uuid(),
  dealId: uuid().optional(),
  body: z.string().min(1).max(8000),
  authorUserId: uuid().optional(),
  appearanceIcon: z.string().trim().max(100).optional().nullable(),
  appearanceColor: z
    .string()
    .trim()
    .regex(/^#([0-9a-fA-F]{6})$/)
    .optional()
    .nullable(),
})

export const commentUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(commentCreateSchema.partial())
  .extend({ authorUserId: uuid().nullable().optional() })

export const addressCreateSchema = scopedSchema.extend({
  entityId: uuid(),
  name: z.string().max(150).optional(),
  // Phase 3 of .ai/specs/2026-08-10-address-contact-and-tax-fields.md: who to call about a
  // delivery to this address. No taxId/taxIdType here — the customer entity stays master of
  // the tax identifier; only the sales document snapshot (schemaless) carries those.
  recipientName: z.string().max(200).nullable().optional(),
  phone: z.string().max(50).nullable().optional(),
  purpose: z.string().max(150).optional(),
  companyName: z.string().max(200).optional(),
  addressLine1: z.string().min(1).max(300),
  addressLine2: z.string().max(300).optional(),
  buildingNumber: z.string().max(50).optional(),
  flatNumber: z.string().max(50).optional(),
  city: z.string().max(150).optional(),
  region: z.string().max(150).optional(),
  postalCode: z.string().max(30).optional(),
  country: z.string().max(150).optional(),
  latitude: z.coerce
    .number()
    .min(COORDINATE_RANGES.latitude.min)
    .max(COORDINATE_RANGES.latitude.max)
    .nullable()
    .optional(),
  longitude: z.coerce
    .number()
    .min(COORDINATE_RANGES.longitude.min)
    .max(COORDINATE_RANGES.longitude.max)
    .nullable()
    .optional(),
  isPrimary: z.boolean().optional(),
  customValues: addressCustomValuesSchema.optional(),
})

export const addressUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(addressCreateSchema.partial())

export const ADDRESS_OWNER_CHANGED_ERROR_CODE = 'customers.address_owner_changed'

/**
 * Command-only input: `expectedEntityId` makes the update fail with a 409 carrying
 * `ADDRESS_OWNER_CHANGED_ERROR_CODE` when the address no longer belongs to that customer
 * at the moment it is written. The HTTP route parses `addressUpdateSchema`, which drops it.
 */
export const addressUpdateCommandSchema = addressUpdateSchema.extend({
  expectedEntityId: uuid().optional(),
})

export const tagCreateSchema = scopedSchema.extend({
  slug: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9_-]+$/, 'Slug must be lowercase and may contain dashes or underscores'),
  label: z.string().min(1).max(120),
  color: z.string().max(30).optional().nullable(),
  description: z.string().max(400).optional().nullable(),
})

export const tagUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(tagCreateSchema.partial())

const KNOWN_DICTIONARY_KINDS = [
  'status',
  'source',
  'lifecycle_stage',
  'address_type',
  'activity_type',
  'deal_status',
  'pipeline_stage',
  'job_title',
  'industry',
  'temperature',
  'renewal_quarter',
  'relationship_health',
  'person_company_role',
  COMPANY_RELATIONSHIP_TYPE_KIND,
] as const
const CUSTOM_DICTIONARY_KIND_PATTERN = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
const dictionaryKindEnum = z.string().trim().refine(
  (value) =>
    (KNOWN_DICTIONARY_KINDS as readonly string[]).includes(value) ||
    CUSTOM_DICTIONARY_KIND_PATTERN.test(value),
  { message: 'Unsupported dictionary kind' },
)

const dictionaryValueSchema = z.string().trim().min(1).max(150)
const dictionaryLabelSchema = z.string().trim().max(150)
// Pipeline-stage rows migrated to semantic tone identifiers in
// Migration20260519120000_pipeline_stage_color_tones; AddStageDialog now writes those
// directly. Other dictionary kinds still store hex. Accept either format so round-tripping
// a migrated pipeline-stage entry through the dictionary edit UI doesn't fail validation.
const dictionaryColorSchema = z
  .string()
  .trim()
  .regex(
    new RegExp(`^(#[0-9a-fA-F]{6}|${PIPELINE_STAGE_COLOR_TONES.join('|')})$`),
    'Color must be a six-digit hex code (e.g. #3366ff) or a semantic tone identifier',
  )
const dictionaryIconSchema = z.string().trim().max(48)

function validateDictionaryBehavior(
  payload: { kind: string; behavior?: unknown },
  ctx: z.RefinementCtx,
): void {
  if (payload.behavior !== undefined && payload.kind !== 'activity_type') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['behavior'],
      message: 'Behavior is only supported for activity types',
    })
  }
}

export const customerDictionaryEntryCreateSchema = scopedSchema.extend({
  kind: dictionaryKindEnum,
  value: dictionaryValueSchema,
  label: dictionaryLabelSchema.optional(),
  color: dictionaryColorSchema.nullable().optional(),
  icon: dictionaryIconSchema.nullable().optional(),
  behavior: calendarEventTypeBehaviorSchema.nullable().optional(),
  createOnly: z.boolean().optional(),
  expectedOperation: z.enum(['create', 'update']).optional(),
  expectedEntryId: uuid().nullable().optional(),
}).superRefine(validateDictionaryBehavior).refine(
  (entry) => !entry.createOnly || entry.kind === 'activity_type',
  { path: ['createOnly'], message: 'Create-only is only supported for activity types' },
)

export type CustomerDictionaryEntryCreateInput = z.infer<typeof customerDictionaryEntryCreateSchema>

export const customerDictionaryEntryUpdateSchema = scopedSchema
  .extend({
    id: uuid(),
    kind: dictionaryKindEnum,
    value: dictionaryValueSchema.optional(),
    label: dictionaryLabelSchema.optional(),
    color: dictionaryColorSchema.nullable().optional(),
    icon: dictionaryIconSchema.nullable().optional(),
    behavior: calendarEventTypeBehaviorSchema.nullable().optional(),
  })
  .refine(
    (payload) =>
      payload.value !== undefined ||
      payload.label !== undefined ||
      payload.color !== undefined ||
      payload.icon !== undefined ||
      payload.behavior !== undefined,
    {
      message: 'Provide at least one field to update.',
      path: ['value'],
    }
  )
  .superRefine(validateDictionaryBehavior)

export type CustomerDictionaryEntryUpdateInput = z.infer<typeof customerDictionaryEntryUpdateSchema>

export const customerDictionaryEntryDeleteSchema = scopedSchema.extend({
  id: uuid(),
  kind: dictionaryKindEnum,
})

export type CustomerDictionaryEntryDeleteInput = z.infer<typeof customerDictionaryEntryDeleteSchema>

export const tagAssignmentSchema = scopedSchema.extend({
  tagId: uuid(),
  entityId: uuid(),
})

export const todoLinkCreateSchema = scopedSchema.extend({
  entityId: uuid(),
  todoId: uuid(),
  todoSource: z.string().min(1).max(120).default('customers:interaction'),
  createdByUserId: uuid().optional(),
})

export const todoLinkWithTodoCreateSchema = scopedSchema.extend({
  entityId: uuid(),
  title: z.string().min(1).max(200),
  isDone: z.boolean().optional(),
  is_done: z.boolean().optional(),
  todoSource: z.string().min(1).max(120).default('customers:interaction'),
  createdByUserId: uuid().optional(),
  todoCustom: z.record(z.string(), z.any()).optional(),
  custom: z.record(z.string(), z.any()).optional(),
})

// --- Interaction schemas ---

/**
 * @deprecated Interaction statuses are now dictionary-backed and tenant-configurable
 * (the `interaction-statuses` dictionary). This frozen 3-value list is kept only for
 * backward compatibility; it is no longer the validation source (the API accepts any
 * `z.string().max(50)`). For open/terminal semantics use `lib/interactionStatus.ts`
 * (`isOpenInteractionStatus` / `isTerminalInteractionStatus` / `INTERACTION_STATUS_*`);
 * for the seeded default set use `INTERACTION_STATUS_DEFAULTS` in `cli.ts`. Do not expand
 * this list — adding members would break exhaustive consumers.
 */
export const interactionStatusValues = ['planned', 'done', 'canceled'] as const
/** @deprecated See {@link interactionStatusValues}. */
export type InteractionStatus = typeof interactionStatusValues[number]

// A participant is either a real record (`userId`) or an external guest carrying
// no id at all. A guest is only addressable through its email, so that email is
// required and must actually be routable — an unparseable string would persist
// and only fail later, at invitation or calendar-sync time. Participants that DO
// have a userId keep an unvalidated auxiliary email, as before.
const interactionParticipantSchema = z
  .object({
    userId: z.string().uuid().optional(),
    name: z.string().trim().max(200).optional(),
    email: z.string().trim().max(320).optional(),
    status: z.string().trim().max(50).optional(),
    role: z.enum(['attendee', 'organizer']).optional(),
    rsvpStatus: z.enum(['accepted', 'declined', 'tentative', 'needs_action']).optional(),
  })
  .superRefine((participant, ctx) => {
    if (participant.userId) return
    if (!participant.email) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['email'],
        message: INTERACTION_PARTICIPANT_IDENTITY_REQUIRED_MESSAGE_KEY,
      })
      return
    }
    if (!z.string().email().safeParse(participant.email).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['email'],
        message: INTERACTION_PARTICIPANT_EMAIL_INVALID_MESSAGE_KEY,
      })
    }
  })

const interactionLinkedEntitySchema = z.object({
  id: z.string().uuid(),
  // 'resource' links calendar events to bookable resources (rooms, cars,
  // equipment) from the optional resources module (#3552).
  // 'person' links an interaction to a `customer_entities` row with kind='person',
  // a first-class CRM record like a company (#5934).
  type: z.enum(['company', 'deal', 'offer', 'resource', 'person', 'sales:order']),
  label: z.string().trim().max(500),
})

const interactionGuestPermissionsSchema = z
  .object({
    canInviteOthers: z.boolean().optional(),
    canModify: z.boolean().optional(),
    canSeeList: z.boolean().optional(),
  })
  .strict()

export const calendarTimezoneSchema = z.string().trim().min(1).max(120).refine(isCalendarTimezone, { message: 'customers.calendar.editor.validation.timezoneInvalid' })

export const interactionBodyFormatSchema = z.enum(['text', 'markdown'])
export type InteractionBodyFormat = z.infer<typeof interactionBodyFormatSchema>

export const interactionInjectedFieldsSchema = z.record(z.string(), z.unknown()).optional()

export const interactionMeetingUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(isAllowedMeetingUrl, { message: 'customers.calendar.editor.validation.meetingUrlInvalid' })

export const interactionMeetingProviderSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9_]{1,50}$/, { message: 'customers.calendar.editor.validation.meetingProviderInvalid' })

export const interactionMeetingEntryPointSchema = z
  .object({
    type: z.enum(MEETING_ENTRY_POINT_TYPES),
    uri: z.string().trim().min(1).max(2048),
    label: z.string().trim().max(200).optional(),
    pin: z.string().trim().max(50).optional(),
    regionCode: z.string().trim().max(10).optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (!isAllowedMeetingEntryPointUri(entry.type, entry.uri)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['uri'],
        message: 'customers.calendar.editor.validation.meetingEntryPointUriInvalid',
      })
    }
  })

export const interactionMeetingDetailsSchema = z
  .object({
    conferenceId: z.string().trim().max(200).optional(),
    entryPoints: z.array(interactionMeetingEntryPointSchema).max(10).optional(),
    notes: z.string().trim().max(2000).optional(),
  })
  .strict()

const interactionExtendedFields = {
  injectedFields: interactionInjectedFieldsSchema,
  timezone: calendarTimezoneSchema.optional().nullable(),
  durationMinutes: z.number().int().min(0).optional().nullable(),
  location: z.string().trim().max(500).optional().nullable(),
  meetingUrl: interactionMeetingUrlSchema.optional().nullable(),
  meetingProvider: interactionMeetingProviderSchema.optional().nullable(),
  meetingDetails: interactionMeetingDetailsSchema.optional().nullable(),
  allDay: z.boolean().optional().nullable(),
  recurrenceRule: z.string().trim().max(500).optional().nullable(),
  recurrenceEnd: z.coerce.date().optional().nullable(),
  participants: z.array(interactionParticipantSchema).optional().nullable(),
  reminderMinutes: z.number().int().min(0).optional().nullable(),
  visibility: z.string().trim().max(50).optional().nullable(),
  linkedEntities: z.array(interactionLinkedEntitySchema).optional().nullable(),
  guestPermissions: interactionGuestPermissionsSchema.optional().nullable(),
} as const

const interactionCreateBaseSchema = scopedSchema.extend({
  id: z.string().uuid().optional(),
  entityId: z.string().uuid().nullable().optional(),
  interactionType: z.string().trim().min(1).max(100),
  enforceSelectableType: z.boolean().optional(),
  title: z.string().trim().max(500).optional().nullable(),
  body: z.string().trim().max(10000).optional().nullable(),
  bodyFormat: interactionBodyFormatSchema.nullish(),
  // Lenient like `deal_status` (status: z.string().max(50)). The `interaction-statuses`
  // dictionary drives the UI dropdown; the API accepts any string <=50 chars so existing
  // rows, external writers, and the dispatch-crm MCP keep working. Open/terminal semantics
  // live in lib/interactionStatus.ts, not in this validator.
  status: z.string().max(50).optional().default('planned'),
  // Nullable like the sibling `scheduledAt` below: an undated activity (a
  // backlog task) says "no date" with an explicit null, not by omission (#5941).
  date: z.string().trim().min(1, ACTIVITY_DATE_REQUIRED_MESSAGE_KEY).optional().nullable(),
  time: z.string().trim().min(1, ACTIVITY_TIME_REQUIRED_MESSAGE_KEY).optional().nullable(),
  phoneNumber: interactionPhoneNumberSchema,
  scheduledAt: z.coerce.date().optional().nullable(),
  occurredAt: z.coerce.date().optional().nullable(),
  priority: z.number().int().min(0).max(100).optional().nullable(),
  authorUserId: z.string().uuid().optional().nullable(),
  ownerUserId: z.string().uuid().optional().nullable(),
  dealId: z.string().uuid().optional().nullable(),
  appearanceIcon: z.string().trim().max(100).optional().nullable(),
  appearanceColor: z.string().trim().regex(/^#([0-9a-fA-F]{6})$/).optional().nullable(),
  source: z.string().trim().max(100).optional().nullable(),
  ...interactionExtendedFields,
})

function deriveScheduledAtFromDateTime(date?: string | null, time?: string | null, timezone?: string | null, allDay?: boolean | null): Date | null {
  if (!date || typeof date !== 'string') return null
  const trimmedDate = date.trim()
  if (!trimmedDate) return null
  const trimmedTime = typeof time === 'string' ? time.trim() : ''
  if (timezone && allDay) return calendarDayStartInstant(trimmedDate, timezone)
  if (timezone) return calendarWallTimeToInstant(trimmedDate, trimmedTime || '00:00', timezone)
  const iso = trimmedTime ? `${trimmedDate}T${trimmedTime}:00` : `${trimmedDate}T00:00:00`
  const parsed = new Date(iso)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export const interactionCreateSchema = interactionCreateBaseSchema
  .superRefine((value, ctx) => {
    if (value.interactionType === 'email' && !value.entityId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['entityId'],
        message: INTERACTION_EMAIL_PARENT_REQUIRED_MESSAGE_KEY,
      })
    }
    if (value.interactionType === 'call' && value.phoneNumber !== undefined && value.phoneNumber !== null) {
      const phone = typeof value.phoneNumber === 'string' ? value.phoneNumber.trim() : ''
      if (!phone) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['phoneNumber'],
          message: ACTIVITY_PHONE_REQUIRED_MESSAGE_KEY,
        })
      } else if (!isValidPhoneNumber(phone)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['phoneNumber'],
          message: ACTIVITY_PHONE_INVALID_MESSAGE_KEY,
        })
      }
    }
  })
  // Derive `scheduledAt` from `date+time` when only the latter are sent so
  // external API consumers don't silently persist `scheduled_at: null` after
  // the validator already enforced non-empty date/time. The form already
  // computes `scheduledAt` itself, so this branch is a no-op for the form path.
  .transform((value, ctx) => {
    if (value.scheduledAt) return value
    const derived = deriveScheduledAtFromDateTime(value.date, value.time, value.timezone, value.allDay)
    if (value.timezone && value.date && !derived) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['time'], message: 'customers.calendar.editor.validation.timezoneGap' })
      return z.NEVER
    }
    return derived ? { ...value, scheduledAt: derived } : value
  })

export type InteractionCreateInput = z.infer<typeof interactionCreateSchema>

const interactionUpdateBaseSchema = z
  .object({
    id: z.string().uuid(),
  })
  .merge(
    scopedSchema
      .extend({
        entityId: z.string().uuid().nullable().optional(),
        interactionType: z.string().trim().min(1).max(100).optional(),
        enforceSelectableType: z.boolean().optional(),
        confirmDiscardInapplicableValues: z.boolean().optional(),
        title: z.string().trim().max(500).optional().nullable(),
        body: z.string().trim().max(10000).optional().nullable(),
        bodyFormat: interactionBodyFormatSchema.nullish(),
        status: z.string().max(50).optional(),
        date: z.string().trim().min(1, ACTIVITY_DATE_REQUIRED_MESSAGE_KEY).optional().nullable(),
        time: z.string().trim().min(1, ACTIVITY_TIME_REQUIRED_MESSAGE_KEY).optional().nullable(),
        phoneNumber: interactionPhoneNumberSchema,
        scheduledAt: z.coerce.date().optional().nullable(),
        occurredAt: z.coerce.date().optional().nullable(),
        priority: z.number().int().min(0).max(100).optional().nullable(),
        authorUserId: z.string().uuid().optional().nullable(),
        ownerUserId: z.string().uuid().optional().nullable(),
        dealId: z.string().uuid().optional().nullable(),
        appearanceIcon: z.string().trim().max(100).optional().nullable(),
        appearanceColor: z.string().trim().regex(/^#([0-9a-fA-F]{6})$/).optional().nullable(),
        pinned: z.boolean().optional(),
        ...interactionExtendedFields,
      })
      .partial(),
  )

export const interactionUpdateSchema = interactionUpdateBaseSchema
  .superRefine((value, ctx) => {
    if (value.interactionType === 'call' && value.phoneNumber !== undefined) {
      const phone = typeof value.phoneNumber === 'string' ? value.phoneNumber.trim() : ''
      if (!phone) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['phoneNumber'],
          message: ACTIVITY_PHONE_REQUIRED_MESSAGE_KEY,
        })
      } else if (!isValidPhoneNumber(phone)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['phoneNumber'],
          message: ACTIVITY_PHONE_INVALID_MESSAGE_KEY,
        })
      }
    }
  })
  // Mirror the create-schema derivation for partial updates: when an external
  // caller supplies `date+time` without `scheduledAt`, derive the timestamp so
  // the update doesn't silently leave `scheduled_at` stale.
  .transform((value, ctx) => {
    if (value.scheduledAt !== undefined) return value
    // An explicit `date: null` is how a caller drops the due date; mirror it
    // onto `scheduledAt` rather than leaving the old timestamp behind (#5941).
    if (value.date === null) return { ...value, scheduledAt: null }
    if (!value.date && !value.time) return value
    const derived = deriveScheduledAtFromDateTime(value.date, value.time, value.timezone, value.allDay)
    if (value.timezone && value.date && !derived) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['time'], message: 'customers.calendar.editor.validation.timezoneGap' })
      return z.NEVER
    }
    return derived ? { ...value, scheduledAt: derived } : value
  })

export type InteractionUpdateInput = z.infer<typeof interactionUpdateSchema>

export const interactionCompleteSchema = z.object({
  id: z.string().uuid(),
  occurredAt: z.coerce.date().optional(),
})

export const interactionCancelSchema = z.object({
  id: z.string().uuid(),
})

export const customerAddressFormatSchema = z.enum(['line_first', 'street_first'])

export const customerSettingsUpsertSchema = scopedSchema.extend({
  addressFormat: customerAddressFormatSchema,
})

export const customerStuckThresholdUpsertSchema = scopedSchema.extend({
  stuckThresholdDays: z.number().int().min(1).max(365),
})

export const customerDictionarySortModesSchema = z.record(z.string(), dictionaryEntrySortModeSchema)

export const customerDictionarySortModesUpsertSchema = scopedSchema.extend({
  dictionarySortModes: customerDictionarySortModesSchema,
})

export type PersonCreateInput = z.infer<typeof personCreateSchema>
export type PersonUpdateInput = z.infer<typeof personUpdateSchema>
export type CompanyCreateInput = z.infer<typeof companyCreateSchema>
export type CompanyUpdateInput = z.infer<typeof companyUpdateSchema>
export type DealCreateInput = z.infer<typeof dealCreateSchema>
export type DealUpdateInput = z.infer<typeof dealUpdateSchema>
export type ActivityCreateInput = z.infer<typeof activityCreateSchema>
export type ActivityUpdateInput = z.infer<typeof activityUpdateSchema>
export type CommentCreateInput = z.infer<typeof commentCreateSchema>
export type CommentUpdateInput = z.infer<typeof commentUpdateSchema>
export type AddressCreateInput = z.infer<typeof addressCreateSchema>
export type AddressUpdateInput = z.infer<typeof addressUpdateSchema>
export type AddressUpdateCommandInput = z.infer<typeof addressUpdateCommandSchema>
export type TagCreateInput = z.infer<typeof tagCreateSchema>
export type TagUpdateInput = z.infer<typeof tagUpdateSchema>
export type TagAssignmentInput = z.infer<typeof tagAssignmentSchema>
export type TodoLinkCreateInput = z.infer<typeof todoLinkCreateSchema>
export type TodoLinkWithTodoCreateInput = z.infer<typeof todoLinkWithTodoCreateSchema>
export type CustomerSettingsUpsertInput = z.infer<typeof customerSettingsUpsertSchema>
export type CustomerStuckThresholdUpsertInput = z.infer<typeof customerStuckThresholdUpsertSchema>
export type CustomerDictionarySortModesUpsertInput = z.infer<typeof customerDictionarySortModesUpsertSchema>
export type CustomerAddressFormatInput = z.infer<typeof customerAddressFormatSchema>
export type InteractionCompleteInput = z.infer<typeof interactionCompleteSchema>
export type InteractionCancelInput = z.infer<typeof interactionCancelSchema>

// --- Pipeline schemas ---

export const pipelineCreateSchema = scopedSchema.extend({
  name: z.string().trim().min(1).max(200),
  isDefault: z.boolean().optional(),
  stageProbabilitiesEnabled: z.boolean().optional(),
})

export const pipelineUpdateSchema = z.object({
  id: uuid(),
  name: z.string().trim().min(1).max(200).optional(),
  isDefault: z.boolean().optional(),
  stageProbabilitiesEnabled: z.boolean().optional(),
})

export const pipelineDeleteSchema = z.object({
  id: uuid(),
})

export type PipelineCreateInput = z.infer<typeof pipelineCreateSchema>
export type PipelineUpdateInput = z.infer<typeof pipelineUpdateSchema>
export type PipelineDeleteInput = z.infer<typeof pipelineDeleteSchema>

// --- Pipeline Stage schemas ---

const stageDefaultProbabilitySchema = z.number().int().min(0).max(100).nullable().optional()

export const pipelineStageCreateSchema = scopedSchema.extend({
  pipelineId: uuid(),
  label: z.string().trim().min(1).max(200),
  order: z.number().int().min(0).optional(),
  color: z.string().trim().max(20).nullish(),
  icon: z.string().trim().max(100).nullish(),
  defaultProbability: stageDefaultProbabilitySchema,
})

export const pipelineStageUpdateSchema = z.object({
  id: uuid(),
  label: z.string().trim().min(1).max(200).optional(),
  order: z.number().int().min(0).optional(),
  color: z.string().trim().max(20).nullish(),
  icon: z.string().trim().max(100).nullish(),
  defaultProbability: stageDefaultProbabilitySchema,
})

export const pipelineStageDeleteSchema = z.object({
  id: uuid(),
})

export const pipelineStageReorderSchema = scopedSchema.extend({
  stages: z.array(z.object({
    id: uuid(),
    order: z.number().int().min(0),
  })).min(1),
})

export type PipelineStageCreateInput = z.infer<typeof pipelineStageCreateSchema>
export type PipelineStageUpdateInput = z.infer<typeof pipelineStageUpdateSchema>
export type PipelineStageDeleteInput = z.infer<typeof pipelineStageDeleteSchema>
export type PipelineStageReorderInput = z.infer<typeof pipelineStageReorderSchema>

export const entityRoleCreateSchema = scopedSchema.extend({
  entityType: z.enum(['company', 'person']),
  entityId: uuid(),
  roleType: z.string().trim().min(1).max(100),
  userId: uuid(),
})

export const entityRoleUpdateSchema = scopedSchema.extend({
  id: uuid(),
  userId: uuid(),
})

export const entityRoleDeleteSchema = scopedSchema.extend({
  id: uuid(),
})

export type EntityRoleCreateInput = z.infer<typeof entityRoleCreateSchema>
export type EntityRoleUpdateInput = z.infer<typeof entityRoleUpdateSchema>
export type EntityRoleDeleteInput = z.infer<typeof entityRoleDeleteSchema>

export const updateKindSettingSchema = z.object({
  kind: z.string().trim().min(1).max(100),
  selectionMode: z.enum(['single', 'multi']).optional(),
  visibleInTags: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
})

export type UpdateKindSettingInput = z.infer<typeof updateKindSettingSchema>

export const customerKindSettingsUpsertSchema = scopedSchema.extend({
  kind: z.string().trim().min(1).max(100),
  selectionMode: z.enum(['single', 'multi']).optional(),
  visibleInTags: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
})

export type CustomerKindSettingsUpsertInput = z.infer<typeof customerKindSettingsUpsertSchema>

export const labelCreateSchema = z.object({
  label: z.string().trim().min(1).max(120),
  slug: z.string().trim().min(1).max(80).regex(/^[a-z0-9_-]+$/).optional(),
})

export type LabelCreateInput = z.infer<typeof labelCreateSchema>

export const labelCreateCommandSchema = scopedSchema.extend({
  label: z.string().trim().min(1).max(120),
  slug: z.string().trim().min(1).max(80).regex(/^[a-z0-9_-]+$/),
  userId: uuid(),
})

export type LabelCreateCommandInput = z.infer<typeof labelCreateCommandSchema>

export const labelAssignmentSchema = z.object({
  labelId: z.string().uuid(),
  entityId: z.string().uuid(),
})

export type LabelAssignmentInput = z.infer<typeof labelAssignmentSchema>

export const labelAssignCommandSchema = scopedSchema.extend({
  labelId: uuid(),
  entityId: uuid(),
})

export const labelUnassignCommandSchema = scopedSchema.extend({
  labelId: uuid(),
  entityId: uuid(),
})

export type LabelAssignCommandInput = z.infer<typeof labelAssignCommandSchema>
export type LabelUnassignCommandInput = z.infer<typeof labelUnassignCommandSchema>

/**
 * Set (or clear) the caller's own email-conversation share for one Person.
 *
 * Deliberately carries NO owner field: the command derives the owner from the
 * authenticated actor, so there is no request shape that could share another
 * user's mailbox.
 */
export const emailConversationShareSetCommandSchema = scopedSchema.extend({
  personEntityId: uuid(),
  shared: z.boolean(),
  expectedUpdatedAt: z.string().min(1).nullable().optional(),
})

export type EmailConversationShareSetCommandInput = z.infer<
  typeof emailConversationShareSetCommandSchema
>

export const personCompanyLinkCreateSchema = scopedSchema.extend({
  personEntityId: uuid(),
  companyEntityId: uuid(),
  isPrimary: z.boolean().optional(),
})

export const personCompanyLinkUpdateSchema = scopedSchema.extend({
  linkId: uuid(),
  isPrimary: z.boolean(),
})

const employmentEndFields = {
  endedOn: z.iso.date().refine((date) => date >= '0001-01-01'),
  timezone: calendarTimezoneSchema.optional(),
}

function isPastOrCurrentEmploymentDate({ endedOn, timezone = 'UTC' }: { endedOn: string; timezone?: string }): boolean {
  return !isCalendarTimezone(timezone) || endedOn <= calendarInstantToWallTime(new Date(), timezone).date
}

export const personCompanyEmploymentEndSchema = z.object(employmentEndFields)
  .refine(isPastOrCurrentEmploymentDate, { path: ['endedOn'] })

export const personCompanyEmploymentEndCommandSchema = scopedSchema.extend({
  ...employmentEndFields,
  personEntityId: uuid(),
  companyEntityId: uuid(),
}).refine(isPastOrCurrentEmploymentDate, { path: ['endedOn'] })

export type PersonCompanyEmploymentEndInput = z.infer<typeof personCompanyEmploymentEndCommandSchema>

// Two shapes are accepted, because a person can belong to a company in two ways:
// through a `customer_person_company_links` row (`linkId`), or through a legacy
// profile-only assignment where `customer_person_profiles.company_id` is set and no
// link row was ever created (migrated CRM data, #5114). Both detaches go through the
// same command so audit, undo and cache invalidation stay consistent.
export const personCompanyLinkDeleteSchema = scopedSchema
  .extend({
    linkId: uuid().optional(),
    personEntityId: uuid().optional(),
    companyEntityId: uuid().optional(),
  })
  .refine(
    (payload) => Boolean(payload.linkId) || Boolean(payload.personEntityId && payload.companyEntityId),
    {
      message: 'Provide either linkId or both personEntityId and companyEntityId.',
      path: ['linkId'],
    }
  )

export type PersonCompanyLinkCreateInput = z.infer<typeof personCompanyLinkCreateSchema>
export type PersonCompanyLinkUpdateInput = z.infer<typeof personCompanyLinkUpdateSchema>
export type PersonCompanyLinkDeleteInput = z.infer<typeof personCompanyLinkDeleteSchema>

export { dealStatusVocabularySchema, saveDealStatusVocabularySchema } from './dealStatusVocabulary'

export const DEAL_TIMELINE_SAVED_VIEW_VERSION = 1 as const

export const DEAL_TIMELINE_SAVED_VIEW_MAX_VALUES = 100

export const DEAL_TIMELINE_SAVED_VIEW_MAX_STATUS_LENGTH = 100

export const DEAL_TIMELINE_SAVED_VIEW_MAX_SEARCH_LENGTH = 200

export const dealTimelineSavedViewSchema = z.object({
  v: z.literal(DEAL_TIMELINE_SAVED_VIEW_VERSION),
  status: z
    .array(z.string().min(1).max(DEAL_TIMELINE_SAVED_VIEW_MAX_STATUS_LENGTH))
    .max(DEAL_TIMELINE_SAVED_VIEW_MAX_VALUES)
    .default([]),
  pipelineId: uuid().nullable().default(null),
  ownerUserId: z.array(uuid()).max(DEAL_TIMELINE_SAVED_VIEW_MAX_VALUES).default([]),
  personId: z.array(uuid()).max(DEAL_TIMELINE_SAVED_VIEW_MAX_VALUES).default([]),
  companyId: z.array(uuid()).max(DEAL_TIMELINE_SAVED_VIEW_MAX_VALUES).default([]),
  excludeClosed: z.boolean().default(true),
  groupBy: z.enum(['owner', 'stage']).default('owner'),
  bucket: z.enum(['week', 'month', 'quarter']).default('week'),
})

export type DealTimelineSavedViewPayload = z.infer<typeof dealTimelineSavedViewSchema>

const entityMergeCommonValuesSchema = z.object({
  displayName: displayNameSchema,
  description: clearableStringSchema(4000),
  ownerUserId: uuid().nullable(),
  primaryEmail: clearableEmailSchema,
  primaryPhone: phoneSchema,
  status: z.string().trim().max(100).nullable(),
  lifecycleStage: z.string().trim().max(100).nullable(),
  source: z.string().trim().max(150).nullable(),
  temperature: z.string().trim().max(100).nullable(),
  renewalQuarter: z.string().trim().max(100).nullable(),
  isActive: z.boolean(),
  nextInteraction: nextInteractionSchema.nullable(),
})

export const personMergeValuesSchema = entityMergeCommonValuesSchema.extend({
  firstName: z.string().trim().max(120).nullable(),
  lastName: z.string().trim().max(120).nullable(),
  preferredName: z.string().trim().max(120).nullable(),
  jobTitle: z.string().trim().max(150).nullable(),
  department: z.string().trim().max(150).nullable(),
  seniority: z.string().trim().max(100).nullable(),
  timezone: z.string().trim().max(120).nullable(),
  linkedInUrl: clearableUrlSchema,
  twitterUrl: clearableUrlSchema,
  companyEntityId: uuid().nullable(),
}).strict()

const { parentCompanyId: _parentCompanyId, ...companyMergeDetailsSchema } = companyDetailsSchema

export const companyMergeValuesSchema = entityMergeCommonValuesSchema.extend({
  ...companyMergeDetailsSchema,
  relationshipType: companyRelationshipTypeListSchema,
  industry: z.string().trim().max(150).nullable(),
  bankName: z.string().trim().max(200).nullable(),
  bankAccountMasked: z.string().trim().max(200).nullable(),
  paymentTerms: z.string().trim().max(200).nullable(),
  preferredCurrency: z.string().trim().length(3).nullable(),
}).strict()

export const entityMergeQuerySchema = z.object({
  left: uuid(),
  right: uuid(),
  survivorId: uuid().optional(),
}).refine(({ left, right }) => left.toLowerCase() !== right.toLowerCase(), {
  message: 'customers.deals.merge.errors.distinct_records',
  path: ['right'],
}).refine(({ left, right, survivorId }) => (
  !survivorId
  || survivorId.toLowerCase() === left.toLowerCase()
  || survivorId.toLowerCase() === right.toLowerCase()
), {
  message: 'customers.merge.errors.invalid_pair',
  path: ['survivorId'],
})
const entityMergePriceVersionSchema = z.object({
  id: uuid(),
  updatedAt: z.string().datetime({ offset: true }),
}).strict()

export const entityMergeChoiceSelectionSchema = z.object({
  side: z.enum(['left', 'right']),
  left: z.array(entityMergePriceVersionSchema).min(1),
  right: z.array(entityMergePriceVersionSchema).min(1),
}).strict()

const entityMergeRequestBase = z.object({
  leftId: uuid(),
  rightId: uuid(),
  survivorId: uuid(),
  sourceId: uuid(),
  survivorUpdatedAt: z.string().datetime({ offset: true }),
  sourceUpdatedAt: z.string().datetime({ offset: true }),
  customFields: z.record(z.string(), z.unknown()),
  primaryAddressId: uuid().nullable(),
  confirmations: z.array(z.string().min(1)),
  choices: z.record(z.string(), entityMergeChoiceSelectionSchema),
})

function validEntityMergePair(input: { leftId: string; rightId: string; survivorId: string; sourceId: string }): boolean {
  return input.leftId !== input.rightId && input.survivorId !== input.sourceId
    && [input.leftId, input.rightId].includes(input.survivorId)
    && [input.leftId, input.rightId].includes(input.sourceId)
}

export const personMergeRequestSchema = entityMergeRequestBase.extend({ values: personMergeValuesSchema })
  .strict().refine(validEntityMergePair, { message: 'customers.merge.errors.invalid_pair' })
export const companyMergeRequestSchema = entityMergeRequestBase.extend({ values: companyMergeValuesSchema })
  .strict().refine(validEntityMergePair, { message: 'customers.merge.errors.invalid_pair' })
export type PersonMergeRequest = z.infer<typeof personMergeRequestSchema>
export type CompanyMergeRequest = z.infer<typeof companyMergeRequestSchema>

export const emailThreadSummarySentimentSchema = z.enum(['positive', 'neutral', 'negative'])

export const emailThreadSummaryOutputSchema = z.object({
  summary: z.string().trim().min(1).max(2000),
  sentiment: emailThreadSummarySentimentSchema,
})

export const emailThreadSummaryCreateCommandSchema = scopedSchema.extend({
  entityId: uuid(),
  threadKey: z.string().min(1).max(200),
  messageSetDigest: z.string().regex(/^[0-9a-f]{64}$/),
  locale: z.string().min(2).max(16),
  summary: emailThreadSummaryOutputSchema.shape.summary,
  sentiment: emailThreadSummarySentimentSchema,
  messageCount: z.number().int().min(1).max(12),
  expectedEpoch: z.number().int().min(0),
})

export type EmailThreadSummarySentiment = z.infer<typeof emailThreadSummarySentimentSchema>
export type EmailThreadSummaryOutput = z.infer<typeof emailThreadSummaryOutputSchema>
export type EmailThreadSummaryCreateCommandInput = z.infer<typeof emailThreadSummaryCreateCommandSchema>
