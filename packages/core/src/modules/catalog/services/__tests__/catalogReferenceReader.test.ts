import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CatalogProduct, CatalogProductUnitConversion } from '../../data/entities'
import { catalogReferenceReader } from '../catalogReferenceReader'

jest.mock('@open-mercato/shared/lib/encryption/find')

const scope = { tenantId: 'tenant-1', organizationId: 'organization-1' }
const em = {} as EntityManager

describe('catalog reference reader', () => {
  beforeEach(() => jest.resetAllMocks())

  it('returns a product and its active conversions as values using the caller entity manager', async () => {
    const product = Object.assign(new CatalogProduct(), {
      id: 'product-1',
      defaultUnit: 'pc',
      defaultSalesUnit: 'box',
    })
    const conversion = Object.assign(new CatalogProductUnitConversion(), {
      id: 'conversion-1',
      unitCode: 'box',
      toBaseFactor: '12',
      product,
    })
    jest.mocked(findOneWithDecryption).mockResolvedValue(product)
    jest.mocked(findWithDecryption).mockResolvedValue([conversion])

    const result = await catalogReferenceReader.loadProductUnits(em, scope, product.id)

    expect(findOneWithDecryption).toHaveBeenCalledWith(em, CatalogProduct, {
      ...scope, id: product.id, deletedAt: null,
    })
    expect(findWithDecryption).toHaveBeenCalledWith(em, CatalogProductUnitConversion, {
      ...scope, product: product.id, deletedAt: null, isActive: true,
    })
    expect(result).toMatchObject({
      id: product.id,
      defaultUnit: 'pc',
      defaultSalesUnit: 'box',
      conversions: [{ id: 'conversion-1', unitCode: 'box', toBaseFactor: '12' }],
    })
    expect(result?.conversions[0]).not.toHaveProperty('product')
  })

  it('skips conversion lookup when the product is unavailable in scope', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValue(null)

    await expect(catalogReferenceReader.loadProductUnits(em, scope, 'product-1')).resolves.toBeNull()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })
})
