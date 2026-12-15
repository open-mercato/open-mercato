const findWithDecryptionMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/aiToolScope'),
  resolveAiToolScope: require('./shared').resolveFixtureAiToolScope,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

import { createRecordAccessFixture, type RecordAccessFixtureConfig } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import productsAiTools from '../../ai-tools/products-pack'
import { statsAiTools } from '../../ai-tools/stats-pack'
import { listProductMediaForAiTool } from '../../ai-tools/_shared'
import type { CatalogToolContext } from '../../ai-tools/types'
import { makeCtx, resolveFixtureAiToolScope } from './shared'

const PRODUCT_ENTITY = 'catalog:catalog_product'
const PRODUCT_ID = '0e4a4e66-2894-4f6c-96bb-fdfa32a9177b'

function makeGovernedCtx(config: RecordAccessFixtureConfig) {
  const fixture = createRecordAccessFixture(config)
  const ctx = makeCtx()
  const em = ctx.em as typeof ctx.em & { getMetadata: () => unknown }
  em.getMetadata = () => ({ find: () => ({ properties: { isActive: { name: 'isActive', fieldNames: ['is_active'] } } }) })
  ctx.container.resolve.mockImplementation((name: string) => {
    if (name === 'em') return em
    if (name === 'accessScopeQueryHook') return fixture.queryHook
    if (name === 'accessScopeFieldHook') return fixture.fieldHook
    throw new Error(`unexpected resolve: ${name}`)
  })
  return { ctx, fixture }
}

function findProductTool(name: string) {
  const tool = productsAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

const productRow = {
  id: PRODUCT_ID,
  title: 'Widget',
  sku: 'W-1',
  description: 'internal notes',
  productType: 'simple',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
}

describe('catalog AI tools — record access', () => {
  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockResolvedValue([])
  })

  it('catalog.get_product reports not found for an unreadable product', async () => {
    const { ctx, fixture } = makeGovernedCtx({ decisions: { [PRODUCT_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })
    findOneWithDecryptionMock.mockResolvedValueOnce(productRow)

    const result = await findProductTool('catalog.get_product').handler({ productId: PRODUCT_ID }, ctx as unknown as CatalogToolContext)

    expect(result).toEqual({ found: false, productId: PRODUCT_ID })
    expect(fixture.decideCalls[0]?.subject).toMatchObject({ kind: 'principal', requiredFeatures: ['catalog.products.view'] })
  })

  it('catalog.get_product projects governed product fields', async () => {
    const { ctx } = makeGovernedCtx({ fieldLevels: { [PRODUCT_ENTITY]: { description: 'hidden' } } })
    findOneWithDecryptionMock.mockResolvedValueOnce(productRow)

    const result = (await findProductTool('catalog.get_product').handler({ productId: PRODUCT_ID }, ctx as unknown as CatalogToolContext)) as {
      found: boolean
      product: Record<string, unknown>
    }

    expect(result.found).toBe(true)
    expect(result.product.title).toBe('Widget')
    expect(result.product).not.toHaveProperty('description')
  })

  it('media loader returns nothing for an unreadable product', async () => {
    const { ctx } = makeGovernedCtx({ decisions: { [PRODUCT_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })
    const scope = await resolveFixtureAiToolScope(ctx)

    const result = await listProductMediaForAiTool(ctx as unknown as CatalogToolContext, scope, PRODUCT_ID, 10, 0)

    expect(result).toEqual({ items: [], total: 0 })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('catalog.show_stats counts zero products when products are denied', async () => {
    const { ctx } = makeGovernedCtx({ decisions: { [PRODUCT_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })
    ctx.em.count.mockResolvedValue(3)

    const result = (await statsAiTools[0].handler({}, ctx as unknown as CatalogToolContext)) as {
      uiPart: { payload: Record<string, number> }
    }

    expect(result.uiPart.payload).toMatchObject({ products: 0, activeProducts: 0, categories: 3, tags: 3 })
    expect(ctx.em.count).toHaveBeenCalledTimes(2)
  })

  it('catalog.show_stats narrows product counts with row access terms', async () => {
    const { ctx } = makeGovernedCtx({
      decisions: { [PRODUCT_ENTITY]: { kind: 'terms', terms: [{ op: 'eq', column: 'is_active', value: true }], fingerprint: 'active' } },
    })
    ctx.em.count.mockResolvedValue(1)

    await statsAiTools[0].handler({}, ctx as unknown as CatalogToolContext)

    const narrowed = ctx.em.count.mock.calls
      .map((call) => call[1] as { $and?: Array<Record<string, unknown>> })
      .filter((where) => Array.isArray(where.$and))
    expect(narrowed).toHaveLength(2)
    for (const where of narrowed) expect(where.$and?.[1]).toEqual({ isActive: true })
  })
})
