import { z } from 'zod'
import { compareDecimals, decimalToString, isDecimalInput, isNegativeDecimal } from '@open-mercato/shared/lib/decimal'
import { moneyInputSchema, moneySnapshotSchema } from '@open-mercato/shared/lib/money'
import { CATALOG_PRODUCT_TYPES } from '@open-mercato/core/modules/catalog/data/types'
import {
  ecommerceBrandingFontIds,
  isValidBorderRadius,
  isValidBrandingColor,
} from '../lib/brandingStyles'

export {
  ECOMMERCE_BRANDING_FONTS,
  ecommerceBrandingFontIds,
  findEcommerceBrandingFont,
  isValidBorderRadius,
  isValidBrandingColor,
  isValidOklchColor,
  type EcommerceBrandingFont,
} from '../lib/brandingStyles'

const uuid = () => z.string().uuid()

const emptyStringToNull = (value: unknown): unknown => {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

const emptyStringToUndefined = (value: unknown): unknown => {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length ? trimmed : undefined
}

export const ecommerceStoreStatusValues = ['draft', 'active', 'archived'] as const
export const ecommerceStoreStatusSchema = z.enum(ecommerceStoreStatusValues)
export type EcommerceStoreStatus = z.infer<typeof ecommerceStoreStatusSchema>

export const ecommercePriceSortFallbackValues = ['approximate', 'unavailable'] as const
export const ecommercePriceSortFallbackSchema = z.enum(ecommercePriceSortFallbackValues)
export type EcommercePriceSortFallback = z.infer<typeof ecommercePriceSortFallbackSchema>

export const ecommercePriceDisplayModeValues = ['gross', 'net'] as const
export const ecommercePriceDisplayModeSchema = z.enum(ecommercePriceDisplayModeValues)
export type EcommercePriceDisplayMode = z.infer<typeof ecommercePriceDisplayModeSchema>

const brandingColorSchema = z.preprocess(
  emptyStringToUndefined,
  z
    .string()
    .max(64)
    .refine(isValidBrandingColor, { message: 'ecommerce.validation.colorInvalid' })
    .optional(),
)

const brandingFontSchema = z.preprocess(
  emptyStringToUndefined,
  z
    .string()
    .refine((value) => ecommerceBrandingFontIds.includes(value), { message: 'ecommerce.validation.fontNotAllowed' })
    .optional(),
)

const borderRadiusSchema = z.preprocess(
  emptyStringToUndefined,
  z
    .string()
    .max(16)
    .refine(isValidBorderRadius, { message: 'ecommerce.validation.borderRadiusInvalid' })
    .optional(),
)

const ROOT_RELATIVE_PATH_PATTERN = /^\/(?!\/)[A-Za-z0-9\-._~/%]*$/

export function isSafeAssetUrl(value: string): boolean {
  if (ROOT_RELATIVE_PATH_PATTERN.test(value)) return true
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

const assetUrlSchema = z.preprocess(
  emptyStringToNull,
  z
    .string()
    .max(2048)
    .refine(isSafeAssetUrl, { message: 'ecommerce.validation.urlInvalid' })
    .nullable()
    .optional(),
)

const httpUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value)
        return parsed.protocol === 'https:' || parsed.protocol === 'http:'
      } catch {
        return false
      }
    },
    { message: 'ecommerce.validation.urlInvalid' },
  )

const clearableStringSchema = (max: number) =>
  z.preprocess(emptyStringToNull, z.string().trim().max(max).nullable().optional())

const optionalStringSchema = (max: number) =>
  z.preprocess(emptyStringToUndefined, z.string().trim().max(max).optional())

export const ecommerceStoreBrandingSchema = z
  .object({
    logoUrl: assetUrlSchema,
    faviconUrl: assetUrlSchema,
    primaryColor: brandingColorSchema,
    primaryForeground: brandingColorSchema,
    accentColor: brandingColorSchema,
    accentForeground: brandingColorSchema,
    backgroundColor: brandingColorSchema,
    foregroundColor: brandingColorSchema,
    borderRadius: borderRadiusSchema,
    fontFamilyBase: brandingFontSchema,
    fontFamilyHeading: brandingFontSchema,
  })
  .strict()

export type EcommerceStoreBranding = z.infer<typeof ecommerceStoreBrandingSchema>

const SOCIAL_NETWORK_KEY_PATTERN = /^[a-z0-9_-]{1,32}$/
const SOCIAL_LINKS_MAX = 20

export const ecommerceStoreContactSchema = z
  .object({
    email: z.preprocess(emptyStringToNull, z.string().trim().email().max(320).nullable().optional()),
    phone: clearableStringSchema(50),
    address: clearableStringSchema(1000),
    social: z
      .record(z.string().regex(SOCIAL_NETWORK_KEY_PATTERN), httpUrlSchema)
      .refine((value) => Object.keys(value).length <= SOCIAL_LINKS_MAX)
      .optional(),
  })
  .strict()

export type EcommerceStoreContact = z.infer<typeof ecommerceStoreContactSchema>

const ecommerceStoreDisplayShape = {
  priceDisplayModeDefault: ecommercePriceDisplayModeSchema,
  enableSearch: z.boolean(),
}

export const ecommerceStoreDisplaySchema = z
  .object({
    priceDisplayModeDefault: ecommercePriceDisplayModeSchema.default('gross'),
    enableSearch: z.boolean().default(true),
  })
  .strict()

export type EcommerceStoreDisplay = z.infer<typeof ecommerceStoreDisplaySchema>

export const GOOGLE_SITE_VERIFICATION_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
export const ECOMMERCE_SEO_SITE_NAME_MAX = 200
export const ECOMMERCE_SEO_META_DESCRIPTION_MAX = 500
export const ECOMMERCE_SEO_ROBOTS_TXT_MAX = 10000
export const ECOMMERCE_SEO_GOOGLE_VERIFICATION_MAX = 128

export const ecommerceStoreSeoSchema = z
  .object({
    siteName: optionalStringSchema(ECOMMERCE_SEO_SITE_NAME_MAX),
    defaultMetaDescription: optionalStringSchema(ECOMMERCE_SEO_META_DESCRIPTION_MAX),
    googleSiteVerification: z.preprocess(
      emptyStringToUndefined,
      z
        .string()
        .regex(GOOGLE_SITE_VERIFICATION_PATTERN, { message: 'ecommerce.validation.googleSiteVerificationInvalid' })
        .optional(),
    ),
    robotsTxt: z.preprocess(emptyStringToUndefined, z.string().max(ECOMMERCE_SEO_ROBOTS_TXT_MAX).optional()),
  })
  .strict()

export type EcommerceStoreSeo = z.infer<typeof ecommerceStoreSeoSchema>

const shippingTaxRateSchema = z
  .string()
  .trim()
  .refine(isDecimalInput, { message: 'invalidDecimal' })
  .transform((value) => decimalToString(value))
  .refine((value) => !isNegativeDecimal(value) && compareDecimals(value, 100) <= 0, {
    message: 'ecommerce.validation.shippingTaxRateInvalid',
  })

const nonNegativeAmount = (value: { amount: string }) => !isNegativeDecimal(value.amount)

/** Client input: a `MoneyInput` the store CRUD route resolves (`resolveMoney`) before it is stored. */
export const ecommerceStoreShippingFlatRateInputSchema = moneyInputSchema.refine(nonNegativeAmount, {
  message: 'decimalMustBeNonNegative',
  path: ['amount'],
})

/** Stored: the `MoneySnapshot` the store CRUD route wrote; read back with `restoreMoney`. */
export const ecommerceStoreShippingFlatRateSchema = moneySnapshotSchema.strict().refine(nonNegativeAmount, {
  message: 'decimalMustBeNonNegative',
  path: ['amount'],
})

export const ecommerceStoreShippingSchema = z
  .object({
    flatRate: ecommerceStoreShippingFlatRateSchema.nullable().optional(),
    taxRate: shippingTaxRateSchema.nullable().optional(),
  })
  .strict()

export type EcommerceStoreShipping = z.infer<typeof ecommerceStoreShippingSchema>

export const ecommerceStoreShippingInputSchema = z
  .object({
    flatRate: ecommerceStoreShippingFlatRateInputSchema.nullable().optional(),
    taxRate: shippingTaxRateSchema.nullable().optional(),
  })
  .strict()

export type EcommerceStoreShippingInput = z.infer<typeof ecommerceStoreShippingInputSchema>

export const ecommerceStoreSettingsSchema = z
  .object({
    branding: ecommerceStoreBrandingSchema.prefault({}),
    contact: ecommerceStoreContactSchema.prefault({}),
    display: ecommerceStoreDisplaySchema.prefault({}),
    seo: ecommerceStoreSeoSchema.prefault({}),
    shipping: ecommerceStoreShippingSchema.optional(),
  })
  .strict()

export type EcommerceStoreSettings = z.infer<typeof ecommerceStoreSettingsSchema>

export const ecommerceStoreSettingsInputSchema = ecommerceStoreSettingsSchema.extend({
  shipping: ecommerceStoreShippingInputSchema.optional(),
})

export type EcommerceStoreSettingsInput = z.infer<typeof ecommerceStoreSettingsInputSchema>

export const ecommerceStoreSettingsPatchSchema = z
  .object({
    branding: ecommerceStoreBrandingSchema.optional(),
    contact: ecommerceStoreContactSchema.optional(),
    display: z.object(ecommerceStoreDisplayShape).partial().strict().optional(),
    seo: ecommerceStoreSeoSchema.optional(),
    shipping: ecommerceStoreShippingInputSchema.optional(),
  })
  .strict()

export type EcommerceStoreSettingsPatch = z.infer<typeof ecommerceStoreSettingsPatchSchema>

export const ECOMMERCE_STORE_CODE_PATTERN = /^[a-z0-9_-]+$/
export const ECOMMERCE_STORE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const ECOMMERCE_LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/

const codeSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(ECOMMERCE_STORE_CODE_PATTERN, 'ecommerce.validation.codeInvalid')

const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(ECOMMERCE_STORE_SLUG_PATTERN, 'ecommerce.validation.slugInvalid')

const nameSchema = z.string().trim().min(1).max(200)

const localeSchema = z.string().trim().regex(ECOMMERCE_LOCALE_PATTERN, 'ecommerce.validation.localeInvalid')

const supportedLocalesSchema = z
  .array(localeSchema)
  .min(1)
  .max(50)
  .refine((locales) => new Set(locales).size === locales.length, {
    message: 'ecommerce.validation.localesDuplicate',
  })

const currencyCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, 'ecommerce.validation.currencyCodeInvalid')

type LocalePair = { defaultLocale?: string; supportedLocales?: string[] }

function refineDefaultLocaleSupported(value: LocalePair, ctx: z.RefinementCtx): void {
  if (value.defaultLocale === undefined || value.supportedLocales === undefined) return
  if (value.supportedLocales.includes(value.defaultLocale)) return
  ctx.addIssue({
    code: 'custom',
    path: ['defaultLocale'],
    message: 'ecommerce.validation.defaultLocaleNotSupported',
  })
}

const ecommerceStoreBaseShape = {
  organizationId: uuid(),
  tenantId: uuid(),
  code: codeSchema,
  name: nameSchema,
  slug: slugSchema,
  status: ecommerceStoreStatusSchema,
  defaultLocale: localeSchema,
  supportedLocales: supportedLocalesSchema,
  defaultCurrencyCode: currencyCodeSchema,
  isPrimary: z.boolean(),
}

export const ecommerceStoreCreateSchema = z
  .object({
    ...ecommerceStoreBaseShape,
    status: ecommerceStoreStatusSchema.optional().default('draft'),
    isPrimary: z.boolean().optional().default(false),
    settings: ecommerceStoreSettingsInputSchema.prefault({}),
  })
  .strict()
  .superRefine(refineDefaultLocaleSupported)

export type EcommerceStoreCreateInput = z.infer<typeof ecommerceStoreCreateSchema>

export const ecommerceStoreUpdateSchema = z
  .object({
    id: uuid(),
    ...z.object(ecommerceStoreBaseShape).partial().shape,
    settings: ecommerceStoreSettingsPatchSchema.optional(),
  })
  .strict()
  .superRefine(refineDefaultLocaleSupported)

export type EcommerceStoreUpdateInput = z.infer<typeof ecommerceStoreUpdateSchema>

export const ecommerceStoreDeleteSchema = z.object({ id: uuid() }).strict()

export type EcommerceStoreDeleteInput = z.infer<typeof ecommerceStoreDeleteSchema>

const PATH_PREFIX_PATTERN = /^(?:\/[a-z0-9-]+)+$/
const PATH_PREFIX_MAX = 200

export function normalizePathPrefix(value: unknown): unknown {
  if (value === undefined || value === null) return value
  if (typeof value !== 'string') return value
  const lowered = value.trim().toLowerCase()
  const withoutTrailing = lowered.replace(/\/+$/, '')
  if (!withoutTrailing.length) return null
  return withoutTrailing.startsWith('/') ? withoutTrailing : `/${withoutTrailing}`
}

const pathPrefixSchema = z.preprocess(
  normalizePathPrefix,
  z
    .string()
    .max(PATH_PREFIX_MAX)
    .regex(PATH_PREFIX_PATTERN, 'ecommerce.validation.pathPrefixInvalid')
    .nullable()
    .optional(),
)

const ecommerceStoreDomainBindingBaseShape = {
  organizationId: uuid(),
  tenantId: uuid(),
  storeId: uuid(),
  domainMappingId: uuid(),
  pathPrefix: pathPrefixSchema,
  isPrimary: z.boolean(),
}

export const ecommerceStoreDomainBindingCreateSchema = z
  .object({
    ...ecommerceStoreDomainBindingBaseShape,
    isPrimary: z.boolean().optional().default(false),
  })
  .strict()

export type EcommerceStoreDomainBindingCreateInput = z.infer<typeof ecommerceStoreDomainBindingCreateSchema>

export const ecommerceStoreDomainBindingUpdateSchema = z
  .object({
    id: uuid(),
    ...z.object(ecommerceStoreDomainBindingBaseShape).partial().shape,
  })
  .strict()

export type EcommerceStoreDomainBindingUpdateInput = z.infer<typeof ecommerceStoreDomainBindingUpdateSchema>

export const ecommerceStoreDomainBindingDeleteSchema = z.object({ id: uuid() }).strict()

export type EcommerceStoreDomainBindingDeleteInput = z.infer<typeof ecommerceStoreDomainBindingDeleteSchema>

export const ecommerceAssortmentScopeSchema = z
  .object({
    categoryIds: z.array(uuid()).optional(),
    tagIds: z.array(uuid()).optional(),
    excludeProductIds: z.array(uuid()).optional(),
    excludeCategoryIds: z.array(uuid()).optional(),
    excludeTagIds: z.array(uuid()).optional(),
  })
  .strict()
  .nullable()

export type EcommerceAssortmentScopeInput = z.infer<typeof ecommerceAssortmentScopeSchema>

const clearableUuidSchema = z.preprocess(emptyStringToNull, uuid().nullable().optional())

const ecommerceStoreChannelBindingBaseShape = {
  organizationId: uuid(),
  tenantId: uuid(),
  storeId: uuid(),
  salesChannelId: uuid(),
  priceKindId: clearableUuidSchema,
  assortmentScope: ecommerceAssortmentScopeSchema.optional(),
  priceSortFallback: ecommercePriceSortFallbackSchema,
  isDefault: z.boolean(),
  requireAuthentication: z.boolean(),
}

export const ecommerceStoreChannelBindingCreateSchema = z
  .object({
    ...ecommerceStoreChannelBindingBaseShape,
    priceSortFallback: ecommercePriceSortFallbackSchema.optional().default('approximate'),
    isDefault: z.boolean().optional().default(false),
    requireAuthentication: z.boolean().optional().default(false),
  })
  .strict()

export type EcommerceStoreChannelBindingCreateInput = z.infer<typeof ecommerceStoreChannelBindingCreateSchema>

export const ecommerceStoreChannelBindingUpdateSchema = z
  .object({
    id: uuid(),
    ...z.object(ecommerceStoreChannelBindingBaseShape).partial().shape,
  })
  .strict()

export type EcommerceStoreChannelBindingUpdateInput = z.infer<typeof ecommerceStoreChannelBindingUpdateSchema>

export const ecommerceStoreChannelBindingDeleteSchema = z.object({ id: uuid() }).strict()

export type EcommerceStoreChannelBindingDeleteInput = z.infer<typeof ecommerceStoreChannelBindingDeleteSchema>

export const ecommerceStorefrontContextQuerySchema = z
  .object({
    storeSlug: z.string().max(120).optional(),
    locale: z.string().max(35).optional(),
    path: z.string().max(2048).optional(),
  })
  .strict()

export type EcommerceStorefrontContextQuery = z.infer<typeof ecommerceStorefrontContextQuerySchema>

export const ecommerceStorefrontProductSortValues = [
  'relevance',
  'price_asc',
  'price_desc',
  'title_asc',
  'title_desc',
  'newest',
  'featured',
] as const
export const ecommerceStorefrontProductSortSchema = z.enum(ecommerceStorefrontProductSortValues)
export type EcommerceStorefrontProductSort = z.infer<typeof ecommerceStorefrontProductSortSchema>

export const ecommerceStorefrontAvailabilityFilterValues = ['in_stock', 'available', 'all'] as const
export const ecommerceStorefrontAvailabilityFilterSchema = z.enum(ecommerceStorefrontAvailabilityFilterValues)
export type EcommerceStorefrontAvailabilityFilter = z.infer<typeof ecommerceStorefrontAvailabilityFilterSchema>

export const ECOMMERCE_STOREFRONT_MAX_PAGE_SIZE = 100
export const ECOMMERCE_STOREFRONT_DEFAULT_PAGE_SIZE = 24

const storefrontOptionCodeRegex = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

const commaSeparatedList = (maxItems: number, itemSchema: z.ZodString) =>
  z.preprocess(
    (value) => {
      if (typeof value !== 'string') return value
      const items = value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
      return items.length ? Array.from(new Set(items)) : undefined
    },
    z.array(itemSchema).min(1).max(maxItems).optional(),
  )

const optionalNonNegativeAmount = z.preprocess(
  emptyStringToUndefined,
  z.coerce.number().finite().min(0).max(1_000_000_000).optional(),
)

const storefrontProductListFilterShape = {
  page: z.preprocess(emptyStringToUndefined, z.coerce.number().int().min(1).max(10_000).optional().default(1)),
  pageSize: z.preprocess(
    emptyStringToUndefined,
    z.coerce
      .number()
      .int()
      .min(1)
      .max(ECOMMERCE_STOREFRONT_MAX_PAGE_SIZE)
      .optional()
      .default(ECOMMERCE_STOREFRONT_DEFAULT_PAGE_SIZE),
  ),
  search: z.preprocess(emptyStringToUndefined, z.string().max(200).optional()),
  tagSlugs: commaSeparatedList(20, z.string().max(255)),
  priceMin: optionalNonNegativeAmount,
  priceMax: optionalNonNegativeAmount,
  options: z
    .record(
      z.string().regex(storefrontOptionCodeRegex),
      z.array(z.string().min(1).max(255)).min(1).max(50),
    )
    .refine((value) => Object.keys(value).length <= 20)
    .optional(),
  productType: z.preprocess(emptyStringToUndefined, z.enum(CATALOG_PRODUCT_TYPES).optional()),
  availability: z.preprocess(
    emptyStringToUndefined,
    ecommerceStorefrontAvailabilityFilterSchema.optional().default('all'),
  ),
  sort: z.preprocess(emptyStringToUndefined, ecommerceStorefrontProductSortSchema.optional()),
  locale: z.string().max(35).optional(),
  path: z.string().max(2048).optional(),
  storeSlug: z.string().max(120).optional(),
}

const storefrontProductListCategoryShape = {
  categoryId: z.preprocess(emptyStringToUndefined, uuid().optional()),
  categorySlug: z.preprocess(emptyStringToUndefined, z.string().max(255).optional()),
}

const priceRangeIsOrdered = (value: { priceMin?: number; priceMax?: number }) =>
  value.priceMin === undefined || value.priceMax === undefined || value.priceMin <= value.priceMax

export const ecommerceStorefrontProductListQuerySchema = z
  .object({ ...storefrontProductListFilterShape, ...storefrontProductListCategoryShape })
  .strict()
  .refine((value) => !(value.categoryId && value.categorySlug), {
    path: ['categorySlug'],
    message: 'categoryId and categorySlug are mutually exclusive',
  })
  .refine(priceRangeIsOrdered, {
    path: ['priceMax'],
    message: 'priceMax must not be lower than priceMin',
  })

export type EcommerceStorefrontProductListQuery = z.infer<typeof ecommerceStorefrontProductListQuerySchema>

export const ecommerceStorefrontCategoryLandingQuerySchema = z
  .object(storefrontProductListFilterShape)
  .strict()
  .refine(priceRangeIsOrdered, {
    path: ['priceMax'],
    message: 'priceMax must not be lower than priceMin',
  })

export type EcommerceStorefrontCategoryLandingQuery = z.infer<typeof ecommerceStorefrontCategoryLandingQuerySchema>

export const ECOMMERCE_STOREFRONT_MAX_CATEGORY_DEPTH = 20

const storefrontBooleanParameter = z.preprocess((value) => {
  if (typeof value !== 'string') return value
  const token = value.trim().toLowerCase()
  if (token === 'true' || token === '1') return true
  if (token === 'false' || token === '0') return false
  return value
}, z.boolean())

export const ecommerceStorefrontCategoryTreeQuerySchema = z
  .object({
    parentId: z.preprocess(emptyStringToUndefined, uuid().optional()),
    depth: z.preprocess(
      emptyStringToUndefined,
      z.coerce.number().int().min(1).max(ECOMMERCE_STOREFRONT_MAX_CATEGORY_DEPTH).optional(),
    ),
    includeEmpty: z.preprocess(emptyStringToUndefined, storefrontBooleanParameter.optional().default(false)),
    locale: z.string().max(35).optional(),
    path: z.string().max(2048).optional(),
    storeSlug: z.string().max(120).optional(),
  })
  .strict()

export type EcommerceStorefrontCategoryTreeQuery = z.infer<typeof ecommerceStorefrontCategoryTreeQuerySchema>

export const ecommerceStorefrontCategoryParamsSchema = z.object({
  slug: z.string().trim().min(1).max(255),
})

export type EcommerceStorefrontCategoryParams = z.infer<typeof ecommerceStorefrontCategoryParamsSchema>

export const ecommerceStorefrontProductDetailQuerySchema = z
  .object({
    variantId: z.preprocess(emptyStringToUndefined, uuid().optional()),
    locale: z.string().max(35).optional(),
    path: z.string().max(2048).optional(),
    storeSlug: z.string().max(120).optional(),
  })
  .strict()

export type EcommerceStorefrontProductDetailQuery = z.infer<typeof ecommerceStorefrontProductDetailQuerySchema>

export const ecommerceStorefrontProductParamsSchema = z.object({
  idOrHandle: z.string().trim().min(1).max(255),
})

export type EcommerceStorefrontProductParams = z.infer<typeof ecommerceStorefrontProductParamsSchema>

export const ECOMMERCE_STOREFRONT_SUGGEST_MIN_QUERY_LENGTH = 2
export const ECOMMERCE_STOREFRONT_SUGGEST_DEFAULT_LIMIT = 8
export const ECOMMERCE_STOREFRONT_SUGGEST_MAX_LIMIT = 20

export const ecommerceStorefrontSearchSuggestQuerySchema = z
  .object({
    q: z.string().max(200),
    limit: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number()
        .int()
        .min(1)
        .max(ECOMMERCE_STOREFRONT_SUGGEST_MAX_LIMIT)
        .optional()
        .default(ECOMMERCE_STOREFRONT_SUGGEST_DEFAULT_LIMIT),
    ),
    locale: z.string().max(35).optional(),
    path: z.string().max(2048).optional(),
    storeSlug: z.string().max(120).optional(),
  })
  .strict()

export type EcommerceStorefrontSearchSuggestQuery = z.infer<typeof ecommerceStorefrontSearchSuggestQuerySchema>
