import type { EnricherContext } from '@open-mercato/shared/lib/crud/response-enricher'
import { enrichers } from '../enrichers'

const findWithDecryptionMock = jest.fn()
const loadInventoryBalancesMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))
jest.mock('../../lib/inventoryRead', () => ({
  loadInventoryBalances: (...args: unknown[]) => loadInventoryBalancesMock(...args),
}))

const VARIANT_ID = 'variant-1'

type ReorderStatusResult = { _wms: { reorderStatus: { state: string } } }

function variantEnricher() {
  const enricher = enrichers.find((candidate) => candidate.id === 'wms.catalog-variant-inventory')
  if (!enricher?.enrichMany) throw new Error('[internal] variant enricher not registered')
  return enricher
}

function buildContext(): EnricherContext {
  return {
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    userId: 'user-1',
    em: { fork: () => ({}) },
    container: { resolve: () => undefined },
  } as unknown as EnricherContext
}

function buildBalance(quantityOnHand: string) {
  return {
    catalogVariantId: VARIANT_ID,
    quantityOnHand,
    quantityReserved: '0',
    quantityAllocated: '0',
  }
}

async function resolveState(profile: { reorderPoint: string; safetyStock: string }, onHand: string) {
  findWithDecryptionMock.mockResolvedValueOnce([
    { id: 'profile-1', catalogProductId: 'product-1', catalogVariantId: VARIANT_ID, ...profile },
  ])
  loadInventoryBalancesMock.mockResolvedValueOnce(onHand === '0' ? [] : [buildBalance(onHand)])
  const [result] = (await variantEnricher().enrichMany!([{ id: VARIANT_ID }], buildContext())) as ReorderStatusResult[]
  return result._wms.reorderStatus.state
}

describe('WMS catalog variant enricher — reorder status', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('reports below reorder point, not below safety stock, when the profile has no safety stock', async () => {
    expect(await resolveState({ reorderPoint: '10', safetyStock: '0' }, '0')).toBe('below_reorder_point')
  })

  it('reports below safety stock when a positive safety stock is reached', async () => {
    expect(await resolveState({ reorderPoint: '10', safetyStock: '5' }, '5')).toBe('below_safety_stock')
  })

  it('reports below reorder point between the safety stock and the reorder point', async () => {
    expect(await resolveState({ reorderPoint: '10', safetyStock: '5' }, '8')).toBe('below_reorder_point')
  })

  it('reports healthy when neither threshold is set', async () => {
    expect(await resolveState({ reorderPoint: '0', safetyStock: '0' }, '0')).toBe('healthy')
  })

  it('reports healthy above the reorder point', async () => {
    expect(await resolveState({ reorderPoint: '10', safetyStock: '5' }, '11')).toBe('healthy')
  })
})
