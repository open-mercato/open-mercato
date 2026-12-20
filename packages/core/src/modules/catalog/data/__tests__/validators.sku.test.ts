import { productCreateSchema, productUpdateSchema, variantCreateSchema, variantUpdateSchema } from '../validators'
import { productFormSchema } from '../../components/products/productForm'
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
})
