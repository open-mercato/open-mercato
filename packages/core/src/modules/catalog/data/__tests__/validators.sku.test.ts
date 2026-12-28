import { productCreateSchema, productUpdateSchema, variantCreateSchema, variantUpdateSchema } from '../validators'
import {
  BASE_INITIAL_VALUES,
  buildProductSkuUpdateField,
  createVariantDraft,
  productFormSchema,
  validateProductEditFormValues,
} from '../../components/products/productForm'
import {
  buildVariantSkuUpdateField,
  validateVariantSkuInput,
} from '../../components/products/variantForm'
import { z } from 'zod'
import { parseScopedCommandInput } from '../../api/utils'
import { createFallbackTranslator, getZodIssueTranslation } from '@open-mercato/shared/lib/i18n/translate'
import english from '../../i18n/en.json'
import polish from '../../i18n/pl.json'

const scope = {
  organizationId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
}

const productId = '11111111-1111-4111-8111-111111111111'
const variantId = '44444444-4444-4444-8444-444444444444'

const externalSkus = ['AB-150/5', '1A2B3C#ABB', 'KIT-2+BASE', 'AB 150 5', 'ÄÖ-ü.1_2']
const legacySkus = ['AB-150-5', 'sku_1.2', 'ABC']
const controlCharacterSkus = ['AB\n150', 'AB\t150', 'AB\r150', 'AB\u0000150', 'AB\u007f150']

const invalidSkus = [
  ...controlCharacterSkus,
  'AB\u200B150',
  'AB\u202E150',
  'AB\u2028150',
  'AB\u2029150',
  '\uFEFFAB-150',
  '\u2028AB-150',
  'AB-150\u2029',
]

describe('catalog SKU validation', () => {
  it.each([...externalSkus, ...legacySkus])('accepts %p on product create and update', (sku) => {
    expect(productCreateSchema.safeParse({ ...scope, title: 'Product', sku }).success).toBe(true)
    expect(productUpdateSchema.safeParse({ ...scope, id: productId, sku }).success).toBe(true)
  })

  it.each([...externalSkus, ...legacySkus])('accepts %p on variant create and update', (sku) => {
    expect(variantCreateSchema.safeParse({ ...scope, productId, name: 'Variant', sku }).success).toBe(true)
    expect(variantUpdateSchema.safeParse({ ...scope, id: variantId, sku }).success).toBe(true)
  })

  it.each(invalidSkus)('rejects invalid SKU %p with a translated message', (sku) => {
    const results = [
      productCreateSchema.safeParse({ ...scope, title: 'Product', sku }),
      productUpdateSchema.safeParse({ ...scope, id: productId, sku }),
      variantCreateSchema.safeParse({ ...scope, productId, name: 'Variant', sku }),
      variantUpdateSchema.safeParse({ ...scope, id: variantId, sku }),
    ]
    const translateEnglish = createFallbackTranslator(english)
    const translatePolish = createFallbackTranslator(polish)
    for (const result of results) {
      expect(result.success).toBe(false)
      if (result.success) continue
      const issue = result.error.issues[0]
      expect(issue?.path).toEqual(['sku'])
      expect(issue?.message).toBe(english['catalog.products.validation.skuFormat'])
      const translation = issue ? getZodIssueTranslation(issue) : null
      expect(translation?.key).toBe('catalog.products.validation.skuFormat')
      expect(translation && translateEnglish(translation.key, translation.fallback)).toBe(
        english['catalog.products.validation.skuFormat'],
      )
      expect(translation && translatePolish(translation.key, translation.fallback)).toBe(
        polish['catalog.products.validation.skuFormat'],
      )
    }
  })

  it('trims surrounding whitespace and keeps the length limit and non-empty rule', () => {
    const trimmed = productCreateSchema.safeParse({ ...scope, title: 'Product', sku: '  AB-150/5\n' })
    expect(trimmed.success && trimmed.data.sku).toBe('AB-150/5')
    expect(productCreateSchema.safeParse({ ...scope, title: 'Product', sku: 'A'.repeat(191) }).success).toBe(true)
    expect(productCreateSchema.safeParse({ ...scope, title: 'Product', sku: 'A'.repeat(192) }).success).toBe(false)
    expect(variantCreateSchema.safeParse({ ...scope, productId, sku: '   ' }).success).toBe(false)
  })

  it('allows updates that omit the SKU', () => {
    expect(productUpdateSchema.safeParse({ ...scope, id: productId, title: 'Updated product' }).success).toBe(true)
    expect(variantUpdateSchema.safeParse({ ...scope, id: variantId, name: 'Updated variant' }).success).toBe(true)
  })

  it.each([...externalSkus, ...legacySkus, '', '  AB-150/5\n'])('accepts %p in the backend product form', (sku) => {
    const result = productFormSchema.safeParse({ title: 'Product', sku })
    expect(result.success && result.data.sku).toBe(sku.trim())
  })

  it.each(invalidSkus)('rejects invalid SKU %p in the backend product form', (sku) => {
    const invalid = productFormSchema.safeParse({ title: 'Product', sku })
    expect(invalid.success).toBe(false)
    if (!invalid.success) {
      expect(invalid.error.issues.find((issue) => issue.path[0] === 'sku')?.message).toBe(
        'catalog.products.validation.skuFormat',
      )
    }
  })

  it.each(invalidSkus)('rejects invalid variant draft SKU %p in the backend product create schema before trimming', (sku) => {
    const invalid = productFormSchema.safeParse({
      title: 'Product',
      variants: [createVariantDraft(null, { sku })],
    })
    expect(invalid.success).toBe(false)
    if (!invalid.success) {
      expect(invalid.error.issues.find((issue) => issue.path.join('.') === 'variants.0.sku')?.message).toBe(
        'catalog.products.validation.skuFormat',
      )
    }
  })

  it('omits unchanged legacy invalid SKUs on product edit while still rejecting changed invalid SKUs', () => {
    const legacySku = 'LEGACY\u200BSKU'
    const unchanged = validateProductEditFormValues(
      { ...BASE_INITIAL_VALUES, title: 'Renamed product', sku: legacySku },
      legacySku,
      'en',
    )
    expect(unchanged.skuUnchanged).toBe(true)
    expect(unchanged.parsed.success).toBe(true)
    expect(buildProductSkuUpdateField(legacySku, unchanged.skuUnchanged)).toEqual({})

    const editedInvalid = validateProductEditFormValues(
      { ...BASE_INITIAL_VALUES, title: 'Renamed product', sku: '\u2028LEGACY-2' },
      legacySku,
      'en',
    )
    expect(editedInvalid.skuUnchanged).toBe(false)
    expect(editedInvalid.parsed.success).toBe(false)
    if (!editedInvalid.parsed.success) {
      expect(editedInvalid.parsed.error.issues.find((issue) => issue.path[0] === 'sku')?.message).toBe(
        'catalog.products.validation.skuFormat',
      )
    }

    const cleared = validateProductEditFormValues(
      { ...BASE_INITIAL_VALUES, title: 'Renamed product', sku: '' },
      legacySku,
      'en',
    )
    expect(cleared.skuUnchanged).toBe(false)
    expect(cleared.parsed.success).toBe(true)
    expect(buildProductSkuUpdateField('', cleared.skuUnchanged)).toEqual({ sku: null })
  })

  it('validates raw variant SKUs before trimming and omits unchanged legacy SKUs on edit', () => {
    for (const sku of invalidSkus) {
      expect(validateVariantSkuInput(sku)).toBe('format')
    }
    expect(validateVariantSkuInput('  AB-150/5  ')).toBeNull()
    expect(validateVariantSkuInput('A'.repeat(192))).toBe('maxLength')
    expect(buildVariantSkuUpdateField('\u2028LEGACY', '\u2028LEGACY')).toEqual({})
    expect(buildVariantSkuUpdateField('  NEW-SKU  ', '\u2028LEGACY')).toEqual({ sku: 'NEW-SKU' })
  })

  it.each(['\uFEFFAB-150', '\u2028AB-150', 'AB-150\u2029', 'AB\u200B150', 'AB\u202E150'])(
    'translates ZodError sku issue via parseScopedCommandInput for %p on product and variant writes',
    (sku) => {
      const translatePolish = createFallbackTranslator(polish)
      const translateEnglish = createFallbackTranslator(english)
      const ctx = {
        auth: { tenantId: scope.tenantId, orgId: scope.organizationId },
        selectedOrganizationId: scope.organizationId,
      } as never
      const calls = [
        () => parseScopedCommandInput(productCreateSchema, { title: 'Product', sku }, ctx, translatePolish),
        () => parseScopedCommandInput(productUpdateSchema, { id: productId, sku }, ctx, translatePolish),
        () => parseScopedCommandInput(variantCreateSchema, { productId, name: 'Variant', sku }, ctx, translatePolish),
        () => parseScopedCommandInput(variantUpdateSchema, { id: variantId, sku }, ctx, translatePolish),
      ]
      for (const invoke of calls) {
        let caught: unknown
        try {
          invoke()
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(z.ZodError)
        const zodError = caught as z.ZodError
        const skuIssue = zodError.issues.find((issue) => issue.path[0] === 'sku')
        expect(skuIssue).toBeDefined()
        const translation = skuIssue ? getZodIssueTranslation(skuIssue) : null
        expect(translation?.key).toBe('catalog.products.validation.skuFormat')
        expect(translation && translateEnglish(translation.key, translation.fallback)).toBe(
          english['catalog.products.validation.skuFormat'],
        )
        expect(translation && translatePolish(translation.key, translation.fallback)).toBe(
          polish['catalog.products.validation.skuFormat'],
        )
      }
    },
  )
})
