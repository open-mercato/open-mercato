import { z } from 'zod'
import { fieldsetCodeRegex } from '@open-mercato/shared/modules/entities/validators'
import { compareDecimals, withDecimalCaps, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { DEFAULT_CHECKOUT_CUSTOMER_FIELDS } from '../lib/defaults'
import { CHECKOUT_LINK_STATUSES } from '../lib/constants'
import { CHECKOUT_SESSION_STEPS } from '../lib/sessionSteps'
import type { CheckoutSessionStatus } from './entities'

function normalizeBlankString(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOptionalDocument(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const source = value as Record<string, unknown>
  const title = typeof source.title === 'string' ? source.title.trim() : ''
  const markdown = typeof source.markdown === 'string' ? source.markdown.trim() : ''
  const required = source.required === true
  if (!title && !markdown && !required) return undefined
  return value
}

function requiredTrimmedString(message: string) {
  return z.string().trim().min(1, { message })
}

const hexColorSchema = z.string().regex(/^#([0-9a-fA-F]{6})$/, {
  message: 'checkout.validation.common.invalidColor',
})
const currencyCodeSchema = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, {
  message: 'checkout.validation.common.invalidCurrencyCode',
})
const optionalTrimmedString = z.preprocess(
  normalizeBlankString,
  z.string().trim().min(1, { message: 'checkout.validation.common.required' }).optional().nullable(),
)
const optionalUrlSchema = z.preprocess(
  normalizeBlankString,
  z.string().url('checkout.validation.common.invalidUrl').optional().nullable(),
)
const optionalFieldsetCodeSchema = z.preprocess(
  normalizeBlankString,
  z.string().regex(fieldsetCodeRegex, {
    message: 'checkout.validation.common.invalidFieldsetCode',
  }).optional().nullable(),
)
const moneyInputSchema = <T extends z.ZodType>(schema: T) => withDecimalCaps(schema, 'checkout.validation.common.invalidNumber')

const positiveMoneySchema = moneyInputSchema(
  z.coerce.number().finite('checkout.validation.common.invalidNumber').nonnegative('checkout.validation.common.nonNegativeNumber'),
)
const linkStatusSchema = z.enum(CHECKOUT_LINK_STATUSES)
const themeModeSchema = z.enum(['light', 'dark', 'auto'])
const checkoutTypeSchema = z.enum(['pay_link', 'simple_checkout'])

export const customerFieldOptionSchema = z.object({
  value: requiredTrimmedString('checkout.validation.common.required'),
  label: requiredTrimmedString('checkout.validation.common.required'),
})

export const customerFieldDefinitionSchema = z.object({
  key: z.string().regex(/^[a-z][A-Za-z0-9]*$/, {
    message: 'checkout.validation.customerFields.key.invalid',
  }),
  label: requiredTrimmedString('checkout.validation.common.required'),
  kind: z.enum(['text', 'multiline', 'boolean', 'select', 'radio']),
  required: z.boolean(),
  fixed: z.boolean(),
  placeholder: optionalTrimmedString,
  options: z.array(customerFieldOptionSchema).optional(),
  sortOrder: z.coerce.number().int('checkout.validation.common.integer').min(0, {
    message: 'checkout.validation.common.nonNegativeInteger',
  }),
})

export const legalDocumentSchema = z.preprocess(
  normalizeOptionalDocument,
  z.object({
    title: requiredTrimmedString('checkout.validation.common.required'),
    markdown: requiredTrimmedString('checkout.validation.common.required'),
    required: z.boolean().default(false),
  }).optional(),
)

export const legalDocumentsSchema = z.object({
  terms: legalDocumentSchema.optional(),
  privacyPolicy: legalDocumentSchema.optional(),
}).optional()

export const priceListItemSchema = z.object({
  id: requiredTrimmedString('checkout.validation.common.required'),
  description: requiredTrimmedString('checkout.validation.common.required'),
  amount: positiveMoneySchema,
  currencyCode: currencyCodeSchema,
})

export const gatewaySettingsSchema = z.record(z.string(), z.unknown()).optional()

const checkoutContentSchema = z.object({
  name: requiredTrimmedString('checkout.validation.name.required'),
  title: optionalTrimmedString,
  subtitle: optionalTrimmedString,
  description: z.string().optional().nullable(),
  logoAttachmentId: z.string().uuid('checkout.validation.common.invalidUuid').optional().nullable(),
  logoUrl: optionalUrlSchema,
  primaryColor: hexColorSchema.optional().nullable(),
  secondaryColor: hexColorSchema.optional().nullable(),
  backgroundColor: hexColorSchema.optional().nullable(),
  themeMode: themeModeSchema.default('auto'),
  pricingMode: z.enum(['fixed', 'custom_amount', 'price_list']),
  fixedPriceAmount: positiveMoneySchema.optional().nullable(),
  fixedPriceCurrencyCode: currencyCodeSchema.optional().nullable(),
  fixedPriceIncludesTax: z.boolean().default(true),
  fixedPriceOriginalAmount: positiveMoneySchema.optional().nullable(),
  customAmountMin: positiveMoneySchema.optional().nullable(),
  customAmountMax: positiveMoneySchema.optional().nullable(),
  customAmountCurrencyCode: currencyCodeSchema.optional().nullable(),
  priceListItems: z.array(priceListItemSchema).optional().nullable(),
  gatewayProviderKey: optionalTrimmedString,
  gatewaySettings: gatewaySettingsSchema,
  customFieldsetCode: optionalFieldsetCodeSchema,
  collectCustomerDetails: z.boolean().default(true),
  customerFieldsSchema: z.array(customerFieldDefinitionSchema).default([...DEFAULT_CHECKOUT_CUSTOMER_FIELDS]),
  legalDocuments: legalDocumentsSchema,
  displayCustomFieldsOnPage: z.boolean().default(false),
  successTitle: optionalTrimmedString,
  successMessage: z.string().optional().nullable(),
  cancelTitle: optionalTrimmedString,
  cancelMessage: z.string().optional().nullable(),
  errorTitle: optionalTrimmedString,
  errorMessage: z.string().optional().nullable(),
  successEmailSubject: optionalTrimmedString,
  successEmailBody: z.string().optional().nullable(),
  sendSuccessEmail: z.boolean().default(true),
  errorEmailSubject: optionalTrimmedString,
  errorEmailBody: z.string().optional().nullable(),
  sendErrorEmail: z.boolean().default(true),
  startEmailSubject: optionalTrimmedString,
  startEmailBody: z.string().optional().nullable(),
  sendStartEmail: z.boolean().default(true),
  password: optionalTrimmedString,
  maxCompletions: z.coerce.number().int('checkout.validation.common.integer').positive('checkout.validation.common.positiveInteger').optional().nullable(),
  status: linkStatusSchema.default('draft'),
  checkoutType: checkoutTypeSchema.default('pay_link'),
})

const checkoutContentUpdateSchema = checkoutContentSchema.partial().extend({
  themeMode: themeModeSchema.optional(),
  fixedPriceIncludesTax: z.boolean().optional(),
  collectCustomerDetails: z.boolean().optional(),
  customerFieldsSchema: z.array(customerFieldDefinitionSchema).optional(),
  displayCustomFieldsOnPage: z.boolean().optional(),
  sendSuccessEmail: z.boolean().optional(),
  sendErrorEmail: z.boolean().optional(),
  sendStartEmail: z.boolean().optional(),
  status: linkStatusSchema.optional(),
  checkoutType: checkoutTypeSchema.optional(),
})

function validatePricingConsistency<T extends z.infer<typeof checkoutContentSchema>>(value: T, ctx: z.RefinementCtx) {
  if (value.pricingMode === 'fixed') {
    if (value.fixedPriceAmount == null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'checkout.validation.fixedPriceAmount.required', path: ['fixedPriceAmount'] })
    }
    if (!value.fixedPriceCurrencyCode) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'checkout.validation.fixedPriceCurrencyCode.required', path: ['fixedPriceCurrencyCode'] })
    }
  }

  if (value.pricingMode === 'custom_amount') {
    if (value.customAmountMin == null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'checkout.validation.customAmountMin.required', path: ['customAmountMin'] })
    }
    if (value.customAmountMax == null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'checkout.validation.customAmountMax.required', path: ['customAmountMax'] })
    }
    if (!value.customAmountCurrencyCode) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'checkout.validation.customAmountCurrencyCode.required', path: ['customAmountCurrencyCode'] })
    }
    if (value.customAmountMin != null && value.customAmountMax != null && value.customAmountMin > value.customAmountMax) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'checkout.validation.customAmount.range', path: ['customAmountMax'] })
    }
  }

  if (value.pricingMode === 'price_list') {
    if (!Array.isArray(value.priceListItems) || value.priceListItems.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'checkout.validation.priceListItems.required', path: ['priceListItems'] })
      return
    }
    const currencies = new Set(value.priceListItems.map((item) => item.currencyCode))
    if (currencies.size > 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'checkout.validation.priceListItems.singleCurrency', path: ['priceListItems'] })
    }
  }
}

export type ExactCustomAmountRangeInput = {
  pricingMode?: unknown
  customAmountMinExact?: string | null
  customAmountMaxExact?: string | null
}

export function assertExactCustomAmountRange(value: ExactCustomAmountRangeInput): void {
  if (value.pricingMode !== 'custom_amount') return
  const minimum = parseDecimal(value.customAmountMinExact)
  const maximum = parseDecimal(value.customAmountMaxExact)
  if (!minimum || !maximum || compareDecimals(minimum, maximum) <= 0) return
  throw new z.ZodError([{
    code: 'custom',
    message: 'checkout.validation.customAmount.range',
    path: ['customAmountMax'],
    input: value.customAmountMaxExact,
  }])
}

export const createTemplateSchema = checkoutContentSchema.superRefine((value, ctx) => {
  validatePricingConsistency(value, ctx)
  if (!value.gatewayProviderKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'checkout.validation.gatewayProviderKey.required',
      path: ['gatewayProviderKey'],
    })
  }
})

function applyPartialPricingConsistency(value: Record<string, unknown>, ctx: z.RefinementCtx) {
  if (!value.pricingMode) return
  validatePricingConsistency({
    ...checkoutContentSchema.parse({
      ...value,
      name: value.name ?? 'placeholder',
      pricingMode: value.pricingMode,
      customerFieldsSchema: value.customerFieldsSchema ?? [...DEFAULT_CHECKOUT_CUSTOMER_FIELDS],
    }),
    ...value,
  }, ctx)
}

export const updateTemplateSchema = checkoutContentUpdateSchema.extend({
  id: z.string().uuid('checkout.validation.common.invalidUuid'),
}).superRefine((value, ctx) => {
  applyPartialPricingConsistency(value, ctx)
  if (Object.prototype.hasOwnProperty.call(value, 'gatewayProviderKey') && !value.gatewayProviderKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'checkout.validation.gatewayProviderKey.required',
      path: ['gatewayProviderKey'],
    })
  }
})

export const createLinkSchema = createTemplateSchema.safeExtend({
  templateId: z.string().uuid('checkout.validation.common.invalidUuid').optional().nullable(),
  slug: optionalTrimmedString,
})

export const updateLinkSchema = checkoutContentUpdateSchema.safeExtend({
  id: z.string().uuid('checkout.validation.common.invalidUuid'),
  templateId: z.string().uuid('checkout.validation.common.invalidUuid').optional().nullable(),
  slug: optionalTrimmedString,
}).superRefine((value, ctx) => {
  applyPartialPricingConsistency(value, ctx)
})

export const transactionStatusSchema = z.enum(['pending', 'processing', 'completed', 'failed', 'cancelled', 'expired'])

export const transactionCreateSchema = z.object({
  linkId: z.string().uuid('checkout.validation.common.invalidUuid'),
  amount: positiveMoneySchema,
  currencyCode: currencyCodeSchema,
  idempotencyKey: requiredTrimmedString('checkout.validation.common.required'),
  customerData: z.record(z.string(), z.unknown()).default({}),
  firstName: optionalTrimmedString,
  lastName: optionalTrimmedString,
  email: optionalTrimmedString,
  phone: optionalTrimmedString,
  gatewayTransactionId: z.string().uuid('checkout.validation.common.invalidUuid').optional().nullable(),
  paymentStatus: optionalTrimmedString,
  selectedPriceItemId: optionalTrimmedString,
  acceptedLegalConsents: z.record(z.string(), z.unknown()).optional().nullable(),
  ipAddress: optionalTrimmedString,
  userAgent: z.string().optional().nullable(),
  tenantId: z.string().uuid('checkout.validation.common.invalidUuid'),
  organizationId: z.string().uuid('checkout.validation.common.invalidUuid'),
})

export const transactionUpdateStatusSchema = z.object({
  id: z.string().uuid('checkout.validation.common.invalidUuid'),
  status: transactionStatusSchema,
  paymentStatus: optionalTrimmedString,
  gatewayTransactionId: z.string().uuid('checkout.validation.common.invalidUuid').optional().nullable(),
  tenantId: z.string().uuid('checkout.validation.common.invalidUuid'),
  organizationId: z.string().uuid('checkout.validation.common.invalidUuid'),
})

export const checkoutPublicSlugSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_-]+$/)

export const publicPasswordVerifySchema = z.object({
  password: z.string().min(1, { message: 'checkout.validation.common.required' }),
})

export const publicSubmitEnvelopeSchema = z.object({
  customerData: z.record(z.string(), z.unknown()),
  acceptedLegalConsents: z.object({
    terms: z.boolean().optional(),
    privacyPolicy: z.boolean().optional(),
  }).default({}),
  amount: moneyInputSchema(z.coerce.number().finite().nonnegative()).optional(),
  selectedPriceItemId: optionalTrimmedString,
})

export const publicSubmitSchema = publicSubmitEnvelopeSchema.extend({
  customerData: z.object({
    firstName: z.string('checkout.payPage.validation.invalidName').trim().max(100, 'checkout.payPage.validation.nameTooLong').nullish(),
    lastName: z.string('checkout.payPage.validation.invalidName').trim().max(100, 'checkout.payPage.validation.nameTooLong').nullish(),
    email: z.preprocess(
      normalizeBlankString,
      z.email('checkout.payPage.validation.invalidEmail').optional().nullable(),
    ),
  }).catchall(z.unknown()),
})

function blankToUndefined(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const SESSION_TEXT_MAX = 255
const SESSION_POSTAL_CODE_MAX = 32
const SESSION_EMAIL_MAX = 254
const SESSION_PHONE_MAX = 32
const SESSION_LOCALE_MAX = 35
const SESSION_CONSENT_KEY_MAX = 64
const SESSION_CONSENT_FLAGS_MAX = 50
const tooLongMessage = { message: 'checkout.validation.common.tooLong' }

const optionalAddressText = z.preprocess(blankToUndefined, z.string().max(SESSION_TEXT_MAX, tooLongMessage).optional())
const requiredAddressText = (max: number) =>
  requiredTrimmedString('checkout.validation.common.required').max(max, tooLongMessage)

export const checkoutSessionAddressSchema = z.object({
  name: optionalAddressText,
  companyName: optionalAddressText,
  addressLine1: requiredAddressText(SESSION_TEXT_MAX),
  addressLine2: optionalAddressText,
  buildingNumber: optionalAddressText,
  flatNumber: optionalAddressText,
  city: requiredAddressText(SESSION_TEXT_MAX),
  region: optionalAddressText,
  postalCode: requiredAddressText(SESSION_POSTAL_CODE_MAX),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, {
    message: 'checkout.validation.common.invalidCountryCode',
  }),
}).strict()

const sessionEmailSchema = z.preprocess(
  normalizeBlankString,
  z
    .string()
    .max(SESSION_EMAIL_MAX, tooLongMessage)
    .pipe(z.email({ message: 'checkout.validation.common.invalidEmail' }))
    .nullable()
    .optional(),
)

const sessionPhoneSchema = z.preprocess(
  normalizeBlankString,
  z.string().max(SESSION_PHONE_MAX, tooLongMessage).nullable().optional(),
)

export const checkoutSessionCreateSchema = z.object({
  source: z.literal('cart'),
}).strict()

export const checkoutSessionUpdateSchema = z.object({
  email: sessionEmailSchema,
  phone: sessionPhoneSchema,
  shippingAddress: checkoutSessionAddressSchema.nullable().optional(),
  billingAddress: checkoutSessionAddressSchema.nullable().optional(),
  billingSameAsShipping: z.boolean().optional(),
  locale: requiredTrimmedString('checkout.validation.common.required').max(SESSION_LOCALE_MAX, tooLongMessage).optional(),
  consentFlags: z
    .record(z.string().min(1).max(SESSION_CONSENT_KEY_MAX, tooLongMessage), z.boolean())
    .refine((flags) => Object.keys(flags).length <= SESSION_CONSENT_FLAGS_MAX, tooLongMessage)
    .optional(),
  termsAccepted: z.boolean().optional(),
}).strict()

export const checkoutSessionCancelSchema = z.object({}).strict()

const SESSION_DELIVERY_METHOD_CODE_MAX = 200
const SESSION_PAYMENT_METHOD_CODE_MAX = 100

export const checkoutSessionDeliverySelectSchema = z.object({
  deliveryMethodCode: requiredTrimmedString('checkout.validation.common.required').max(SESSION_DELIVERY_METHOD_CODE_MAX, tooLongMessage),
}).strict()

export const checkoutSessionPaymentSelectSchema = z.object({
  paymentMethodCode: requiredTrimmedString('checkout.validation.common.required').max(SESSION_PAYMENT_METHOD_CODE_MAX, tooLongMessage),
}).strict()

export const checkoutSessionStepSchema = z.object({
  to: z.enum(CHECKOUT_SESSION_STEPS),
}).strict()

export const CHECKOUT_SESSION_STATUSES = [
  'open',
  'awaiting_approval',
  'submitting',
  'awaiting_payment',
  'completed',
  'failed',
  'canceled',
  'expired',
] as const satisfies readonly CheckoutSessionStatus[]

export const checkoutSessionStatusSchema = z.enum(CHECKOUT_SESSION_STATUSES)

export const checkoutSessionListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).default(25).transform((value) => Math.min(value, 100)),
  status: checkoutSessionStatusSchema.optional(),
})

export type CheckoutSessionAddress = z.infer<typeof checkoutSessionAddressSchema>
export type CheckoutSessionCreateInput = z.infer<typeof checkoutSessionCreateSchema>
export type CheckoutSessionUpdateInput = z.infer<typeof checkoutSessionUpdateSchema>
export type CheckoutSessionCancelInput = z.infer<typeof checkoutSessionCancelSchema>
export type CheckoutSessionStepInput = z.infer<typeof checkoutSessionStepSchema>
export type CheckoutSessionDeliverySelectInput = z.infer<typeof checkoutSessionDeliverySelectSchema>
export type CheckoutSessionPaymentSelectInput = z.infer<typeof checkoutSessionPaymentSelectSchema>
export type CheckoutSessionListQuery = z.infer<typeof checkoutSessionListQuerySchema>
export type CustomerFieldDefinitionInput = z.infer<typeof customerFieldDefinitionSchema>
export type PriceListItemInput = z.infer<typeof priceListItemSchema>
export type CreateTemplateInput = z.infer<typeof createTemplateSchema>
export type UpdateTemplateInput = z.infer<typeof updateTemplateSchema>
export type CreateLinkInput = z.infer<typeof createLinkSchema>
export type UpdateLinkInput = z.infer<typeof updateLinkSchema>
export type CreateTransactionInput = z.infer<typeof transactionCreateSchema>
export type UpdateTransactionStatusInput = z.infer<typeof transactionUpdateStatusSchema>
export type PublicSubmitInput = z.infer<typeof publicSubmitSchema>
