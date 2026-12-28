import { CatalogProductPrice, CatalogProductVariant } from '../../data/entities'
import { loadCatalogVariantPreview } from '../messageObjectPreviews'

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => (key === 'em' ? {} : undefined),
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (key: string) => key,
  })),
}))

describe('loadCatalogVariantPreview (#11670)', () => {
  beforeEach(() => {
    mockFindOneWithDecryption.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProductVariant) {
        return { id: 'var-1', name: 'Red / L', sku: 'SKU-RED-L' }
      }
      return null
    })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProductPrice) {
        return [{ unitPriceGross: '49.99', unitPriceNet: '40.00', currencyCode: 'EUR' }]
      }
      return []
    })
  })

  it('omits price metadata without querying prices when grantedFeatures lacks catalog.pricing.view', async () => {
    const preview = await loadCatalogVariantPreview('var-1', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      grantedFeatures: ['catalog.products.view'],
    })

    expect(preview.title).toBe('Red / L')
    expect(preview.subtitle).toBe('SKU-RED-L')
    expect(preview.metadata).toEqual({ 'catalog.variants.form.skuLabel': 'SKU-RED-L' })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('fails closed when grantedFeatures is omitted', async () => {
    const preview = await loadCatalogVariantPreview('var-1', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(preview.metadata).toEqual({ 'catalog.variants.form.skuLabel': 'SKU-RED-L' })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('includes price metadata when grantedFeatures includes catalog.pricing.view', async () => {
    const preview = await loadCatalogVariantPreview('var-1', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      grantedFeatures: ['catalog.products.view', 'catalog.pricing.view'],
    })

    expect(preview.metadata?.['catalog.variants.form.pricesLabel']).toBeDefined()
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('preserves price metadata for the deprecated catalog.pricing.manage bridge', async () => {
    const preview = await loadCatalogVariantPreview('var-1', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      grantedFeatures: ['catalog.products.view', 'catalog.pricing.manage'],
    })

    expect(preview.metadata?.['catalog.variants.form.pricesLabel']).toBeDefined()
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
  })
})
