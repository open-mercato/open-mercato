import { z } from 'zod'
import {
  CATALOG_EXCISE_CATEGORIES,
  CATALOG_GTIN_TYPES,
  CATALOG_GTU_CODES,
  CATALOG_HAZMAT_PACKING_GROUPS,
  CATALOG_PRICE_DISPLAY_MODES,
  CATALOG_PRODUCT_TYPES,
  CATALOG_SERVICE_WORK_ALLOCATION_MODES,
  CATALOG_SERVICE_WORK_TARGET_TYPES,
  CATALOG_SKU_FORMAT_ERROR_KEY,
  CATALOG_SKU_FORMAT_FALLBACK,
  CATALOG_SKU_MAX_LENGTH,
  isCatalogSkuFormatValid,
} from './types'
import { isValidGtin, normalizeGtinValue } from '../lib/gtin'
import { canonicalizeUnitCode, isValidReferenceUnitCode } from '../lib/unitCodes'
import {
  getCatalogPriceAmountValidationMessage,
  validateCatalogPriceAmountInput,
} from '../lib/priceValidation'
import { ISO_COUNTRIES } from '@open-mercato/shared/lib/location/countries'
import {
  omnibusLookbackDaysSchema,
  omnibusMinimizationAxisSchema,
  omnibusNewArrivalRuleSchema,
  omnibusNoChannelModeSchema,
  omnibusPerishableGoodsRuleSchema,
} from '../lib/omnibusTypes'
import { CATALOG_PRODUCT_AI_CATEGORIZE_MAX_PRODUCTS } from '../lib/aiCategorization/bulkLimits'
import { splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { isNotYetSavedVersion } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { slugify } from '@open-mercato/shared/lib/slugify'
import { CATALOG_PRICE_BATCH_MAX_ROWS } from '../lib/priceBatchProtocol'

const uuid = () => z.string().uuid()

const scoped = z.object({
  organizationId: uuid(),
  tenantId: uuid(),
})

const tenantScoped = z.object({
  tenantId: uuid(),
})

const currencyCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, 'currency code must be a three-letter ISO code')

const metadataSchema = z.record(z.string(), z.unknown()).optional()

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9\-_]+$/, 'code must contain lowercase letters, digits, hyphen, or underscore')
  .max(150)

const handleSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9\-_]+$/, 'handle must contain lowercase letters, digits, hyphen, or underscore')
  .max(150)

const skuSchema = z
  .string()
  .refine(isCatalogSkuFormatValid, {
    message: CATALOG_SKU_FORMAT_FALLBACK,
    params: { i18nKey: CATALOG_SKU_FORMAT_ERROR_KEY, i18nFallback: CATALOG_SKU_FORMAT_FALLBACK },
  })
  .trim()
  .min(1)
  .max(CATALOG_SKU_MAX_LENGTH)

const variantOptionValuesSchema = z
  .record(
    z
      .string()
      .trim()
      .min(1)
      .max(191),
    z.string().trim().max(255)
  )
  .optional()

const OPTION_SCHEMA_MAX_OPTIONS = 64
const OPTION_SCHEMA_MAX_CHOICES = 200
const OPTION_SCHEMA_MAX_LABEL_LENGTH = 255
const OPTION_SCHEMA_MAX_CODE_LENGTH = 150
const LEGACY_OPTION_SCHEMA_KEYS = ['optionSchema', 'option_schema'] as const

const LEGACY_OPTION_SCHEMA_ERROR_KEYS = {
  maxOptions: 'catalog.products.validation.legacyOptionSchema.maxOptions',
  titleTooLong: 'catalog.products.validation.legacyOptionSchema.titleTooLong',
  codeTooLong: 'catalog.products.validation.legacyOptionSchema.codeTooLong',
  maxValues: 'catalog.products.validation.legacyOptionSchema.maxValues',
  valueLabelTooLong: 'catalog.products.validation.legacyOptionSchema.valueLabelTooLong',
  valueCodeTooLong: 'catalog.products.validation.legacyOptionSchema.valueCodeTooLong',
} as const

const LEGACY_OPTION_SCHEMA_ERROR_FALLBACKS: Record<
  keyof typeof LEGACY_OPTION_SCHEMA_ERROR_KEYS,
  string
> = {
  maxOptions: `Option schema cannot contain more than ${OPTION_SCHEMA_MAX_OPTIONS} options.`,
  titleTooLong: `Option title must be at most ${OPTION_SCHEMA_MAX_LABEL_LENGTH} characters.`,
  codeTooLong: `Option code must be at most ${OPTION_SCHEMA_MAX_CODE_LENGTH} characters.`,
  maxValues: `Option cannot contain more than ${OPTION_SCHEMA_MAX_CHOICES} values.`,
  valueLabelTooLong: `Option value label must be at most ${OPTION_SCHEMA_MAX_LABEL_LENGTH} characters.`,
  valueCodeTooLong: `Option value code must be at most ${OPTION_SCHEMA_MAX_CODE_LENGTH} characters.`,
}

function addLegacyOptionSchemaIssue(
  ctx: z.RefinementCtx,
  path: Array<string | number>,
  reason: keyof typeof LEGACY_OPTION_SCHEMA_ERROR_KEYS,
) {
  const i18nKey = LEGACY_OPTION_SCHEMA_ERROR_KEYS[reason]
  const i18nFallback = LEGACY_OPTION_SCHEMA_ERROR_FALLBACKS[reason]
  ctx.addIssue({
    code: 'custom',
    path,
    message: i18nFallback,
    params: { i18nKey, i18nFallback },
  })
}

const optionChoiceSchema = z.object({
  code: slugSchema,
  label: z.string().trim().max(OPTION_SCHEMA_MAX_LABEL_LENGTH).optional(),
})

const optionDefinitionSchema = z.object({
  code: slugSchema,
  label: z.string().trim().min(1).max(OPTION_SCHEMA_MAX_LABEL_LENGTH),
  description: z.string().trim().max(2000).nullable().optional(),
  inputType: z.enum(['select', 'text', 'textarea', 'number']),
  isRequired: z.boolean().optional(),
  isMultiple: z.boolean().optional(),
  choices: z.array(optionChoiceSchema).max(OPTION_SCHEMA_MAX_CHOICES).optional(),
})

const optionSchema = z.object({
  version: z.number().int().min(1).optional(),
  name: z.string().trim().max(255).nullable().optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  options: z.array(optionDefinitionSchema).max(OPTION_SCHEMA_MAX_OPTIONS),
})

const productLegacyOptionSchemaRefinement = (
  input: { metadata?: Record<string, unknown> },
  ctx: z.RefinementCtx,
) => {
  const metadata = input.metadata
  if (!metadata || typeof metadata !== 'object') return

  for (const key of LEGACY_OPTION_SCHEMA_KEYS) {
    const raw = metadata[key]
    if (!Array.isArray(raw)) continue
    if (raw.length > OPTION_SCHEMA_MAX_OPTIONS) {
      addLegacyOptionSchemaIssue(ctx, ['metadata', key], 'maxOptions')
      continue
    }
    raw.forEach((entry, optionIndex) => {
      if (!entry || typeof entry !== 'object') return
      const source = entry as Record<string, unknown>
      if (typeof source.title === 'string') {
        const title = source.title.trim()
        if (title.length > OPTION_SCHEMA_MAX_LABEL_LENGTH) {
          addLegacyOptionSchemaIssue(ctx, ['metadata', key, optionIndex, 'title'], 'titleTooLong')
        } else if (title.length > 0 && slugify(title).length > OPTION_SCHEMA_MAX_CODE_LENGTH) {
          addLegacyOptionSchemaIssue(ctx, ['metadata', key, optionIndex, 'title'], 'codeTooLong')
        }
      }
      const values = source.values
      if (!Array.isArray(values)) return
      if (values.length > OPTION_SCHEMA_MAX_CHOICES) {
        addLegacyOptionSchemaIssue(ctx, ['metadata', key, optionIndex, 'values'], 'maxValues')
        return
      }
      values.forEach((value, choiceIndex) => {
        if (!value || typeof value !== 'object') return
        const choice = value as Record<string, unknown>
        if (typeof choice.label !== 'string') return
        const label = choice.label.trim()
        if (label.length > OPTION_SCHEMA_MAX_LABEL_LENGTH) {
          addLegacyOptionSchemaIssue(
            ctx,
            ['metadata', key, optionIndex, 'values', choiceIndex, 'label'],
            'valueLabelTooLong',
          )
        } else if (label.length > 0 && slugify(label).length > OPTION_SCHEMA_MAX_CODE_LENGTH) {
          addLegacyOptionSchemaIssue(
            ctx,
            ['metadata', key, optionIndex, 'values', choiceIndex, 'label'],
            'valueCodeTooLong',
          )
        }
      })
    })
  }
}

const tagLabelSchema = z.string().trim().min(1).max(100)

const offerBaseSchema = z.object({
  channelId: uuid(),
  title: z.string().trim().min(1).max(255),
  description: z.string().trim().max(4000).nullable().optional(),
  defaultMediaId: uuid().optional().nullable(),
  defaultMediaUrl: z.string().trim().max(500).optional().nullable(),
  metadata: metadataSchema,
  isActive: z.boolean().optional(),
})

const offerInputSchema = offerBaseSchema.extend({
  id: uuid().optional(),
})

const offerVersionSchema = z.object({
  id: uuid(),
  updatedAt: z.string().datetime({ offset: true }).refine((value) => !isNotYetSavedVersion(value)),
}).strict()

const offerChangeInputSchema = offerInputSchema.extend({
  updatedAt: offerVersionSchema.shape.updatedAt.optional(),
})

export const offerChangeUpsertSchema = offerChangeInputSchema
  .catchall(z.unknown())
  .superRefine((entry, ctx) => {
    const { base } = splitCustomFieldPayload(entry)
    if (!offerChangeInputSchema.strict().safeParse(base).success) {
      ctx.addIssue({ code: 'custom', message: 'validation_failed' })
    }
    if (Boolean(entry.id) !== Boolean(entry.updatedAt)) {
      ctx.addIssue({ code: 'custom', path: ['updatedAt'], message: 'validation_failed' })
    }
  })

const productOfferChangesSchema = z.object({
  upserts: z.array(offerChangeUpsertSchema).max(100),
  deletes: z.array(offerVersionSchema).max(100),
}).strict().superRefine(({ upserts, deletes }, ctx) => {
  const ids = new Set<string>()
  for (const [kind, entries] of [['upserts', upserts], ['deletes', deletes]] as const) {
    entries.forEach(({ id }, index) => {
      if (!id) return
      if (ids.has(id.toLowerCase())) {
        ctx.addIssue({ code: 'custom', path: [kind, index, 'id'], message: 'validation_failed' })
      }
      ids.add(id.toLowerCase())
    })
  }
})

export type ProductOfferChanges = z.infer<typeof productOfferChangesSchema>

export const offerCreateSchema = scoped.merge(
  offerBaseSchema.extend({
    productId: uuid(),
  })
)

export const offerUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(
    offerBaseSchema
      .extend({
        productId: uuid().optional(),
      })
      .partial()
  )

const productTypeSchema = z.enum(CATALOG_PRODUCT_TYPES)
const serviceWorkTargetTypeSchema = z.enum(CATALOG_SERVICE_WORK_TARGET_TYPES)
const serviceWorkAllocationModeSchema = z.enum(CATALOG_SERVICE_WORK_ALLOCATION_MODES)
const uomRoundingModeSchema = z.enum(['half_up', 'down', 'up'])
const unitPriceReferenceUnitSchema = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .transform((value) => canonicalizeUnitCode(value) ?? value.toLowerCase())
  .refine((value) => isValidReferenceUnitCode(value), {
    message: 'catalog.products.unitPrice.errors.referenceUnit',
  })
const unitPriceConfigSchema = z.object({
  enabled: z.boolean().optional(),
  referenceUnit: unitPriceReferenceUnitSchema.nullable().optional(),
  baseQuantity: z.coerce.number().positive().optional(),
})

const catalogPriceAmountSchema = z
  .custom<number>((value) => validateCatalogPriceAmountInput(value).ok, {
    message: getCatalogPriceAmountValidationMessage(),
  })
  .transform((value) => {
    const result = validateCatalogPriceAmountInput(value)
    if (!result.ok) {
      throw new Error('catalogPriceAmountSchema transform reached invalid state')
    }
    return result.numeric
  })

function productUomCrossFieldRefinement(
  input: {
    defaultUnit?: string | null
    defaultSalesUnit?: string | null
    unitPriceEnabled?: boolean
    unitPriceReferenceUnit?: string | null
    unitPriceBaseQuantity?: number
    unitPrice?: { enabled?: boolean; referenceUnit?: string | null; baseQuantity?: number }
  },
  ctx: z.RefinementCtx,
) {
  const defaultUnit = typeof input.defaultUnit === 'string' ? input.defaultUnit.trim() : ''
  const defaultSalesUnit =
    typeof input.defaultSalesUnit === 'string' ? input.defaultSalesUnit.trim() : ''
  if (defaultSalesUnit && !defaultUnit) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['defaultSalesUnit'],
      message: 'catalog.products.validation.baseUnitRequired',
    })
  }
  const unitPriceEnabled = input.unitPrice?.enabled ?? input.unitPriceEnabled ?? false
  if (!unitPriceEnabled) return
  const referenceUnit =
    input.unitPrice?.referenceUnit ?? input.unitPriceReferenceUnit ?? null
  const baseQuantity =
    input.unitPrice?.baseQuantity ?? input.unitPriceBaseQuantity ?? null
  if (!referenceUnit) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['unitPrice'],
      message: 'catalog.products.validation.referenceUnitRequired',
    })
  }
  if (baseQuantity === null || baseQuantity === undefined || Number(baseQuantity) <= 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['unitPrice'],
      message: 'catalog.products.unitPrice.errors.baseQuantity',
    })
  }
}

// Base schema without refinements (used for .partial() in update schema)
const productBaseSchema = scoped.extend({
  title: z.string().trim().min(1).max(255),
  subtitle: z.string().trim().max(255).nullable().optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  sku: skuSchema.nullable().optional(),
  handle: handleSchema.optional(),
  taxRateId: uuid().nullable().optional(),
  taxRate: z.coerce.number().min(0).max(100).optional().nullable(),
  productType: productTypeSchema.default('simple'),
  statusEntryId: uuid().optional(),
  primaryCurrencyCode: currencyCodeSchema.optional(),
  defaultUnit: z.string().trim().max(50).optional().nullable(),
  defaultSalesUnit: z.string().trim().max(50).optional().nullable(),
  defaultSalesUnitQuantity: z.coerce.number().positive().optional(),
  uomRoundingScale: z.coerce.number().int().min(0).max(6).optional(),
  uomRoundingMode: uomRoundingModeSchema.optional(),
  unitPriceEnabled: z.boolean().optional(),
  unitPriceReferenceUnit: unitPriceReferenceUnitSchema.nullable().optional(),
  unitPriceBaseQuantity: z.coerce.number().positive().optional(),
  unitPrice: unitPriceConfigSchema.optional(),
  defaultMediaId: uuid().optional().nullable(),
  defaultMediaUrl: z.string().trim().max(500).optional().nullable(),
  weightValue: z.coerce.number().min(0).optional().nullable(),
  weightUnit: z.string().trim().max(25).optional().nullable(),
  dimensions: z
    .object({
      width: z.coerce.number().min(0).optional(),
      height: z.coerce.number().min(0).optional(),
      depth: z.coerce.number().min(0).optional(),
      unit: z.string().trim().max(25).optional(),
    })
    .optional()
    .nullable(),
  optionSchemaId: uuid().nullable().optional(),
  optionSchema: optionSchema.optional(),
  customFieldsetCode: slugSchema.nullable().optional(),
  isConfigurable: z.boolean().optional(),
  isActive: z.boolean().optional(),
  countryOfOriginCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, 'catalog.products.validation.countryCodeInvalid')
    .nullable()
    .optional(),
  pkwiuCode: z.string().trim().min(1).max(32).nullable().optional(),
  cnCode: z.string().trim().min(1).max(32).nullable().optional(),
  hsCode: z.string().trim().min(1).max(32).nullable().optional(),
  taxClassificationCode: z.string().trim().min(1).max(64).nullable().optional(),
  gtuCodes: z
    .array(z.enum(CATALOG_GTU_CODES))
    .max(13)
    .transform((codes) => Array.from(new Set(codes)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    .nullable()
    .optional(),
  ageMin: z.coerce.number().int().min(0).max(120).nullable().optional(),
  isExciseGood: z.boolean().optional(),
  exciseCategory: z.enum(CATALOG_EXCISE_CATEGORIES).nullable().optional(),
  requiresPrescription: z.boolean().optional(),
  hazmatClass: z.string().trim().min(1).max(32).nullable().optional(),
  unNumber: z
    .string()
    .trim()
    .regex(/^(?:UN)?[0-9]{4}$/i, 'catalog.products.validation.unNumberInvalid')
    .transform((value) => {
      const upper = value.toUpperCase()
      return upper.startsWith('UN') ? upper : `UN${upper}`
    })
    .nullable()
    .optional(),
  hazmatPackingGroup: z.enum(CATALOG_HAZMAT_PACKING_GROUPS).nullable().optional(),
  containsLithiumBattery: z.boolean().optional(),
  launchAt: z.coerce.date().nullable().optional(),
  endOfLifeAt: z.coerce.date().nullable().optional(),
  availableFrom: z.coerce.date().nullable().optional(),
  availableUntil: z.coerce.date().nullable().optional(),
  minOrderQty: z.coerce.number().int().min(1).nullable().optional(),
  maxOrderQty: z.coerce.number().int().min(1).nullable().optional(),
  orderQtyIncrement: z.coerce.number().int().min(1).nullable().optional(),
  requiresShipping: z.boolean().optional(),
  isQuoteOnly: z.boolean().optional(),
  omnibusExempt: z.boolean().optional(),
  firstListedAt: z.union([z.iso.date(), z.iso.datetime({ offset: true }), z.date()]).pipe(z.coerce.date()).nullable().optional(),
  seoTitle: z.string().trim().min(1).max(255).nullable().optional(),
  seoDescription: z.string().trim().min(1).max(1000).nullable().optional(),
  canonicalUrl: z
    .string()
    .trim()
    .max(500)
    .regex(/^https?:\/\/\S+$/, 'catalog.products.validation.canonicalUrlInvalid')
    .nullable()
    .optional(),
  metadata: metadataSchema,
  offers: z.array(offerInputSchema.omit({ id: true })).optional(),
  categoryIds: z.array(uuid()).max(100).optional(),
  tags: z.array(tagLabelSchema).max(100).optional(),
})

// Cross-field checks chained on the exported schemas only — refining the base
// schema itself would break `.partial()` in the update schema.
const productComplianceCrossFieldRefinement = (
  input: {
    minOrderQty?: number | null
    maxOrderQty?: number | null
    launchAt?: Date | null
    endOfLifeAt?: Date | null
    availableFrom?: Date | null
    availableUntil?: Date | null
  },
  ctx: z.RefinementCtx,
) => {
  if (
    input.minOrderQty != null &&
    input.maxOrderQty != null &&
    input.maxOrderQty < input.minOrderQty
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['maxOrderQty'],
      message: 'catalog.products.validation.orderQtyRange',
    })
  }
  if (input.launchAt && input.endOfLifeAt && input.endOfLifeAt < input.launchAt) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['endOfLifeAt'],
      message: 'catalog.products.validation.lifecycleDateRange',
    })
  }
  if (
    input.availableFrom &&
    input.availableUntil &&
    input.availableUntil < input.availableFrom
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['availableUntil'],
      message: 'catalog.products.validation.availabilityDateRange',
    })
  }
}

export const productCreateSchema = productBaseSchema
  .superRefine(productUomCrossFieldRefinement)
  .superRefine(productComplianceCrossFieldRefinement)
  .superRefine(productLegacyOptionSchemaRefinement)

export const productBulkCreateRowSchema = productBaseSchema
  .omit({ organizationId: true, tenantId: true })
  .superRefine(productUomCrossFieldRefinement)
  .superRefine(productComplianceCrossFieldRefinement)
  .superRefine(productLegacyOptionSchemaRefinement)

export const productsBulkCreateSchema = z.object({
  items: z.array(productBulkCreateRowSchema).min(1).max(2000),
})

export const productUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(productBaseSchema.partial())
  .extend({
    productType: productTypeSchema.optional(),
    offerChanges: productOfferChangesSchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.offers !== undefined && input.offerChanges !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['offerChanges'], message: 'validation_failed' })
    }
  })
  .superRefine(productUomCrossFieldRefinement)
  .superRefine(productComplianceCrossFieldRefinement)
  .superRefine(productLegacyOptionSchemaRefinement)

export const serviceMediaInputSchema = z.object({
  id: uuid().optional(),
  fileId: uuid().optional().nullable(),
  url: z.string().trim().max(1000).optional().nullable(),
  alt: z.string().trim().max(500).optional().nullable(),
  contentType: z.string().trim().max(191).optional().nullable(),
  sortOrder: z.coerce.number().int().min(0).max(100000).optional(),
  isDefault: z.boolean().optional(),
  metadata: metadataSchema,
})

export const serviceWorkRequirementInputSchema = z.object({
  id: uuid().optional(),
  targetType: serviceWorkTargetTypeSchema,
  targetId: uuid().optional().nullable(),
  labelSnapshot: z.string().trim().min(1).max(255),
  allocationMode: serviceWorkAllocationModeSchema,
  allocationValue: z.coerce.number().positive().max(100000),
  sortOrder: z.coerce.number().int().min(0).max(100000).optional(),
  metadata: metadataSchema,
})

const serviceBaseSchema = scoped.extend({
  title: z.string().trim().min(1).max(255),
  description: z.string().trim().max(4000).optional().nullable(),
  scope: z.string().trim().max(4000).optional().nullable(),
  categoryId: uuid().optional().nullable(),
  defaultPriceAmount: catalogPriceAmountSchema.optional().nullable(),
  defaultPriceCurrencyCode: currencyCodeSchema.optional().nullable(),
  defaultMediaId: uuid().optional().nullable(),
  defaultMediaUrl: z.string().trim().max(1000).optional().nullable(),
  metadata: metadataSchema,
  isActive: z.boolean().optional(),
  media: z.array(serviceMediaInputSchema).max(100).optional(),
  workRequirements: z.array(serviceWorkRequirementInputSchema).max(100).optional(),
})

export const serviceCreateSchema = serviceBaseSchema

export const serviceUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(serviceBaseSchema.partial())

// Base schema without refinements (used for .partial() in update schema)
const variantBaseSchema = scoped.extend({
  productId: uuid(),
  name: z.string().trim().max(255).optional(),
  sku: skuSchema.optional(),
  barcode: z.string().trim().max(191).optional(),
  gtinType: z.enum(CATALOG_GTIN_TYPES).nullable().optional(),
  hsCode: z.string().trim().min(1).max(32).nullable().optional(),
  statusEntryId: uuid().optional(),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
  omnibusExempt: z.boolean().nullable().optional(),
  defaultMediaId: uuid().optional().nullable(),
  defaultMediaUrl: z.string().trim().max(500).optional().nullable(),
  weightValue: z.coerce.number().min(0).optional(),
  weightUnit: z.string().trim().max(25).optional(),
  taxRateId: uuid().nullable().optional(),
  taxRate: z.coerce.number().min(0).max(100).optional().nullable(),
  dimensions: z
    .object({
      width: z.coerce.number().min(0).optional(),
      height: z.coerce.number().min(0).optional(),
      depth: z.coerce.number().min(0).optional(),
      unit: z.string().trim().max(25).optional(),
    })
    .optional(),
  metadata: metadataSchema,
  optionValues: variantOptionValuesSchema,
  customFieldsetCode: slugSchema.nullable().optional(),
})

// Payload-level GTIN check. Partial updates carrying only one of
// (gtinType, barcode) are re-validated against the merged record state in the
// catalog.variants.update command — zod cannot see the stored half here.
const variantGtinRefinement =
  (mode: 'create' | 'update') =>
  (
    input: {
      gtinType?: (typeof CATALOG_GTIN_TYPES)[number] | null
      barcode?: string
    },
    ctx: z.RefinementCtx,
  ) => {
    const gtinType = input.gtinType
    if (!gtinType) return
    const barcode = input.barcode
    if (barcode === undefined) {
      if (mode === 'create') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['barcode'],
          message: 'catalog.variants.validation.gtinBarcodeRequired',
        })
      }
      return
    }
    if (!barcode.trim().length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['barcode'],
        message: 'catalog.variants.validation.gtinBarcodeRequired',
      })
      return
    }
    if (!isValidGtin(gtinType, normalizeGtinValue(gtinType, barcode))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['barcode'],
        message: 'catalog.variants.validation.gtinChecksum',
      })
    }
  }

export const variantCreateSchema = variantBaseSchema.superRefine(
  variantGtinRefinement('create'),
)

export const variantUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(variantBaseSchema.partial())
  .superRefine(variantGtinRefinement('update'))

export const optionSchemaTemplateCreateSchema = scoped.extend({
  name: z.string().trim().min(1).max(255),
  code: slugSchema.optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  schema: optionSchema,
  metadata: metadataSchema,
  isActive: z.boolean().optional(),
})

export const optionSchemaTemplateUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(optionSchemaTemplateCreateSchema.partial())

const priceDisplayModeSchema = z.enum(CATALOG_PRICE_DISPLAY_MODES)

export const priceKindCreateSchema = tenantScoped.extend({
  code: slugSchema,
  title: z.string().trim().min(1).max(255),
  displayMode: priceDisplayModeSchema.default('excluding-tax'),
  currencyCode: currencyCodeSchema.optional(),
  isPromotion: z.boolean().optional(),
  isActive: z.boolean().optional(),
})

export const priceKindUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(priceKindCreateSchema.partial())
  .extend({
    displayMode: priceDisplayModeSchema.optional(),
  })

// Base schema without refinements (used for .partial() in the update schema).
// `null` (or an empty string) clears a date; z.coerce.date() would turn it into the epoch.
const nullableDateSchema = z.preprocess(
  (value) => (value === null || value === '' ? null : value),
  z.union([z.null(), z.coerce.date()]),
)

const priceBaseSchema = scoped.extend({
  variantId: uuid().optional(),
  productId: uuid().optional(),
  offerId: uuid().optional(),
  currencyCode: currencyCodeSchema,
  priceKindId: uuid(),
  minQuantity: z.coerce.number().int().min(1).optional(),
  maxQuantity: z.coerce.number().int().min(1).optional(),
  unitPriceNet: catalogPriceAmountSchema.optional(),
  unitPriceGross: catalogPriceAmountSchema.optional(),
  taxRate: z.coerce.number().min(0).max(100).optional(),
  taxRateId: uuid().nullable().optional(),
  channelId: uuid().optional(),
  userId: uuid().optional(),
  userGroupId: uuid().optional(),
  customerId: uuid().optional(),
  customerGroupId: uuid().optional(),
  metadata: metadataSchema,
  startsAt: nullableDateSchema.optional(),
  endsAt: nullableDateSchema.optional(),
})

// Both checks only fire when both sides of the comparison are present in this
// payload — a partial update touching only one side is not re-validated against
// the stored record here (same limitation the GTIN cross-field check documents
// above: zod cannot see the merged state, only the command layer can).
const priceQuantityRangeRefinement = (
  input: { minQuantity?: number; maxQuantity?: number },
  ctx: z.RefinementCtx,
) => {
  if (
    input.minQuantity != null &&
    input.maxQuantity != null &&
    input.maxQuantity < input.minQuantity
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['maxQuantity'],
      message: 'catalog.prices.validation.quantityRange',
    })
  }
}

const priceValidityWindowRefinement = (
  input: { startsAt?: Date | null; endsAt?: Date | null },
  ctx: z.RefinementCtx,
) => {
  if (input.startsAt && input.endsAt && input.endsAt < input.startsAt) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['endsAt'],
      message: 'catalog.prices.validation.validityWindow',
    })
  }
}

export const priceCreateSchema = priceBaseSchema
  .superRefine(priceQuantityRangeRefinement)
  .superRefine(priceValidityWindowRefinement)

export const priceUpdateSchema = z
  .object({
    id: uuid(),
    announce: z.boolean().optional(),
  })
  .merge(priceBaseSchema.partial())
  .extend({
    customerGroupId: priceBaseSchema.shape.customerGroupId.nullable(),
  })
  .superRefine(priceQuantityRangeRefinement)
  .superRefine(priceValidityWindowRefinement)

const priceBatchVersion = z.iso.datetime({ offset: true })
const priceBatchCustomFields = {
  customFields: z.union([
    z.record(z.string(), z.unknown()),
    z.array(z.object({ key: z.string().trim().min(1), value: z.unknown() })),
  ]).optional(),
}

export const priceBatchUpsertSchema = z.union([
  z.object({ ...priceBatchCustomFields, id: uuid(), expectedUpdatedAt: priceBatchVersion }).passthrough(),
  z.object({ ...priceBatchCustomFields, id: z.never().optional(), expectedUpdatedAt: z.never().optional() }).passthrough(),
])

export const priceBatchDeleteSchema = z.strictObject({ id: uuid(), expectedUpdatedAt: priceBatchVersion })

export const priceBatchRequestSchema = z.strictObject({
  upserts: z.array(z.unknown()).max(CATALOG_PRICE_BATCH_MAX_ROWS).optional(),
  deletes: z.array(z.unknown()).max(CATALOG_PRICE_BATCH_MAX_ROWS).optional(),
}).superRefine(({ upserts = [], deletes = [] }, ctx) => {
  const count = upserts.length + deletes.length
  if (count === 0 || count > CATALOG_PRICE_BATCH_MAX_ROWS) {
    ctx.addIssue({ code: 'custom', message: 'catalog.prices.batch.errors.size' })
  }
  const seen = new Set<string>()
  const idSchema = z.object({ id: uuid() })
  for (const [collection, rows] of [['upserts', upserts], ['deletes', deletes]] as const) {
    for (const [index, row] of rows.entries()) {
      const parsed = idSchema.safeParse(row)
      if (!parsed.success) continue
      const normalized = parsed.data.id.toLowerCase()
      if (seen.has(normalized)) {
        ctx.addIssue({ code: 'custom', path: [collection, index, 'id'], message: 'catalog.prices.batch.errors.duplicate' })
      }
      seen.add(normalized)
    }
  }
})

const priceBatchFields = priceBaseSchema.omit({ tenantId: true, organizationId: true })

export const priceBatchOpenApiRequestSchema = z.strictObject({
  upserts: z.array(z.union([
    priceBatchFields.extend({ ...priceBatchCustomFields, id: z.never().optional(), expectedUpdatedAt: z.never().optional() }).passthrough(),
    priceBatchFields.partial().extend({
      ...priceBatchCustomFields,
      id: uuid(),
      expectedUpdatedAt: priceBatchVersion,
      announce: z.boolean().optional(),
      customerGroupId: priceBaseSchema.shape.customerGroupId.nullable(),
    }).passthrough(),
  ])).max(CATALOG_PRICE_BATCH_MAX_ROWS).optional(),
  deletes: z.array(priceBatchDeleteSchema).max(CATALOG_PRICE_BATCH_MAX_ROWS).optional(),
})

export const categoryCreateSchema = scoped.extend({
  name: z.string().trim().min(1).max(255),
  slug: slugSchema.optional().nullable(),
  description: z.string().trim().max(2000).nullable().optional(),
  parentId: uuid().optional().nullable(),
  isActive: z.boolean().optional(),
})

export const categoryUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(categoryCreateSchema.partial())

export const categoryBulkCreateRowSchema = categoryCreateSchema.omit({
  organizationId: true,
  tenantId: true,
})

export const categoriesBulkCreateSchema = z.object({
  items: z.array(categoryBulkCreateRowSchema).min(1).max(10000),
})

export const productUnitConversionCreateSchema = scoped.extend({
  productId: uuid(),
  unitCode: z.string().trim().min(1).max(50),
  toBaseFactor: z.coerce.number().positive().max(1_000_000),
  sortOrder: z.coerce.number().int().optional(),
  isActive: z.boolean().optional(),
  metadata: metadataSchema,
})

export const productUnitConversionUpdateSchema = z
  .object({
    id: uuid(),
  })
  .merge(productUnitConversionCreateSchema.omit({ productId: true }).partial())

export const productUnitConversionDeleteSchema = scoped.extend({
  id: uuid(),
})

export const PRICE_HISTORY_MAX_PAGE_SIZE = 100

export const PRICE_HISTORY_DEFAULT_PAGE_SIZE = 50

export const priceHistoryQuerySchema = z
  .object({
    productId: uuid().optional(),
    variantId: uuid().optional(),
    priceKindId: uuid().optional(),
    channelId: uuid().optional(),
    currencyCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/, 'currency code must be a three-letter ISO code')
      .optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    pageSize: z.coerce
      .number()
      .int()
      .min(1)
      .max(PRICE_HISTORY_MAX_PAGE_SIZE)
      .default(PRICE_HISTORY_DEFAULT_PAGE_SIZE),
    cursor: z.string().trim().max(512).optional(),
    includeTotal: z.enum(['true', 'false']).optional(),
  })
  .strict()
  .refine((value) => Boolean(value.productId || value.variantId), {
    message: 'one of productId or variantId is required',
    path: ['productId'],
  })
  .refine(
    (value) => !value.from || !value.to || new Date(value.from).getTime() <= new Date(value.to).getTime(),
    { message: 'from must not be later than to', path: ['from'] },
  )

export const omnibusPreviewQuerySchema = z
  .object({
    priceKindId: uuid(),
    currencyCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/, 'currency code must be a three-letter ISO code'),
    productId: uuid().optional(),
    variantId: uuid().optional(),
    offerId: uuid().optional(),
    channelId: uuid().optional(),
  })
  .strict()
  .refine((value) => Boolean(value.productId || value.variantId || value.offerId), {
    message: 'one of productId, variantId or offerId is required',
    path: ['productId'],
  })

const ISO_COUNTRY_CODES = new Set(ISO_COUNTRIES.map((country) => country.code))

const omnibusConfigCountryCodeSchema = z
  .string()
  .regex(/^[A-Z]{2}$/, 'omnibus_country_code_alpha2_required')
  .refine((value) => value !== 'EU', 'omnibus_country_code_eu_not_allowed')
  .refine((value) => value === 'EU' || ISO_COUNTRY_CODES.has(value), 'omnibus_country_code_unknown')

const unsupportedOmnibusField = (code: string) => z.undefined({ error: code }).optional()

const omnibusChannelConfigPatchSchema = z
  .object({
    presentedPriceKindId: uuid(),
    countryCode: omnibusConfigCountryCodeSchema.optional(),
    lookbackDays: omnibusLookbackDaysSchema.optional(),
    minimizationAxis: omnibusMinimizationAxisSchema.optional(),
    progressiveReductionRule: z.boolean().optional(),
    progressiveMaxGapDays: omnibusLookbackDaysSchema.optional(),
    perishableGoodsRule: omnibusPerishableGoodsRuleSchema.optional(),
    newArrivalRule: omnibusNewArrivalRuleSchema.optional(),
    newArrivalsLookbackDays: omnibusLookbackDaysSchema.nullable().optional(),
  })
  .strict()

export const omnibusConfigPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    enabledCountryCodes: z.array(omnibusConfigCountryCodeSchema).optional(),
    noChannelMode: omnibusNoChannelModeSchema.optional(),
    lookbackDays: omnibusLookbackDaysSchema.optional(),
    minimizationAxis: omnibusMinimizationAxisSchema.optional(),
    defaultPresentedPriceKindId: uuid().nullable().optional(),
    channels: z.record(uuid(), omnibusChannelConfigPatchSchema).optional(),
    backfillCoverage: unsupportedOmnibusField('omnibus_backfill_coverage_read_only'),
  })
  .strict()

export const omnibusBackfillOptionsSchema = z
  .object({
    tenantId: uuid(),
    organizationId: uuid().optional(),
    channelId: uuid().optional(),
    unscoped: z.boolean().default(false),
    batchSize: z.number().int().min(1).max(1000).default(500),
    dryRun: z.boolean().default(false),
  })
  .refine((value) => !(value.channelId && value.unscoped), {
    message: 'omnibus_backfill_channel_and_unscoped_exclusive',
    path: ['unscoped'],
  })

export type ProductCreateInput = z.infer<typeof productCreateSchema>
export type ProductUpdateInput = z.infer<typeof productUpdateSchema>
export type ProductBulkCreateRow = z.infer<typeof productBulkCreateRowSchema>
export type ProductsBulkCreateInput = z.infer<typeof productsBulkCreateSchema>
export type ServiceCreateInput = z.infer<typeof serviceCreateSchema>
export type ServiceUpdateInput = z.infer<typeof serviceUpdateSchema>
export type ServiceMediaInput = z.infer<typeof serviceMediaInputSchema>
export type ServiceWorkRequirementInput = z.infer<typeof serviceWorkRequirementInputSchema>
export type VariantCreateInput = z.infer<typeof variantCreateSchema>
export type VariantUpdateInput = z.infer<typeof variantUpdateSchema>
export type OptionSchemaTemplateCreateInput = z.infer<typeof optionSchemaTemplateCreateSchema>
export type OptionSchemaTemplateUpdateInput = z.infer<typeof optionSchemaTemplateUpdateSchema>
export type PriceKindCreateInput = z.infer<typeof priceKindCreateSchema>
export type PriceKindUpdateInput = z.infer<typeof priceKindUpdateSchema>
export type PriceCreateInput = z.infer<typeof priceCreateSchema>
export type PriceUpdateInput = z.infer<typeof priceUpdateSchema>
export type CategoryCreateInput = z.infer<typeof categoryCreateSchema>
export type CategoryUpdateInput = z.infer<typeof categoryUpdateSchema>
export type CategoryBulkCreateRow = z.infer<typeof categoryBulkCreateRowSchema>
export type CategoriesBulkCreateInput = z.infer<typeof categoriesBulkCreateSchema>
export type OfferInput = z.infer<typeof offerInputSchema>
export type OfferCreateInput = z.infer<typeof offerCreateSchema>
export type OfferUpdateInput = z.infer<typeof offerUpdateSchema>
export type ProductUnitConversionCreateInput = z.infer<typeof productUnitConversionCreateSchema>
export type ProductUnitConversionUpdateInput = z.infer<typeof productUnitConversionUpdateSchema>
export type ProductUnitConversionDeleteInput = z.infer<typeof productUnitConversionDeleteSchema>
export type PriceHistoryQuery = z.infer<typeof priceHistoryQuerySchema>
export type OmnibusPreviewQuery = z.infer<typeof omnibusPreviewQuerySchema>
export type OmnibusConfigPatch = z.infer<typeof omnibusConfigPatchSchema>
export type OmnibusBackfillOptionsInput = z.input<typeof omnibusBackfillOptionsSchema>
export type OmnibusBackfillOptions = z.infer<typeof omnibusBackfillOptionsSchema>

// AI category suggestions (spec 2026-10-28-catalog-ai-product-categorization.md).
// `applyMode` / `autoApplyThreshold` take effect in Phase 3, `autoSuggestOnCreate`
// in Phase 4 — the full schema ships in Phase 1 so later phases change no stored shape.
export const aiCategorizationSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  applyMode: z.enum(['suggest', 'auto_apply']).default('suggest'),
  autoApplyThreshold: z.number().min(0.5).max(0.99).default(0.85),
  autoSuggestOnCreate: z.boolean().default(false),
})
export type AiCategorizationSettings = z.infer<typeof aiCategorizationSettingsSchema>

export const aiCategorizationBulkSchema = z.object({
  productIds: z.array(uuid()).min(1).max(CATALOG_PRODUCT_AI_CATEGORIZE_MAX_PRODUCTS),
  scope: z.enum(['selected', 'filtered']).default('selected'),
})
export type AiCategorizationBulkInput = z.infer<typeof aiCategorizationBulkSchema>

export const categorySuggestionAcceptSchema = z.object({
  categoryId: uuid().optional(),
  makeMain: z.boolean().default(false),
})
export type CategorySuggestionAcceptInput = z.infer<typeof categorySuggestionAcceptSchema>

export const categorySuggestionListQuerySchema = z.object({
  status: z.enum(['pending', 'accepted', 'rejected', 'auto_applied', 'superseded']).optional(),
  productId: uuid().optional(),
  ids: z.string().optional(),
  minConfidence: z.coerce.number().min(0).max(1).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
})
export type CategorySuggestionListQuery = z.infer<typeof categorySuggestionListQuerySchema>
