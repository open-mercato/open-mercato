import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { lockCatalogPriceCustomers, lockCatalogPriceWrite } from '../customer-price-lock'

const mockFind = jest.fn()
const mockLock = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: (...args: unknown[]) => mockFind(...args) }))
jest.mock('@open-mercato/shared/lib/entities/reference-lock', () => ({ lockLiveEntityReferences: (...args: unknown[]) => mockLock(...args), scopedLiveRecordCheck: () => 'live-check' }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))
const scope = { tenantId: 'tenant', organizationId: 'org' }
const em = { isInTransaction: () => true } as unknown as EntityManager
beforeEach(() => { jest.clearAllMocks(); mockLock.mockResolvedValue([]) })
test('requires an explicit transaction for the full lock lifetime', async () => {
  await expect(lockCatalogPriceCustomers({ isInTransaction: () => false } as unknown as EntityManager, [])).rejects.toThrow('active transaction')
  expect(mockLock).not.toHaveBeenCalled()
})
test('locks old and new customer references before refreshing and row locking', async () => {
  const row = { ...scope, id: 'price', customerId: 'old' }
  mockFind.mockResolvedValue([row])
  await lockCatalogPriceWrite(em, { ...scope, id: 'price' }, [{ ...scope, customerId: 'new' }])
  expect(mockLock).toHaveBeenCalledWith(em, [
    { ...scope, entityId: 'customers:customer_entity', recordId: 'old' },
    { ...scope, entityId: 'customers:customer_entity', recordId: 'new' },
  ], 'live-check')
  expect(mockFind.mock.calls[1][3]).toMatchObject({ refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE })
  expect(mockLock.mock.invocationCallOrder[0]).toBeLessThan(mockFind.mock.invocationCallOrder[1])
})
test('rejects customer reassignment after waiting instead of using an unlocked reference', async () => {
  mockFind.mockResolvedValueOnce([{ ...scope, id: 'price', customerId: 'old' }]).mockResolvedValueOnce([{ ...scope, id: 'price', customerId: 'other' }])
  await expect(lockCatalogPriceWrite(em, { ...scope, id: 'price' })).rejects.toMatchObject({ status: 409 })
})
test('rejects references to merged or deleted customers', async () => {
  mockLock.mockResolvedValue([{ ...scope, recordId: 'deleted' }])
  await expect(lockCatalogPriceCustomers(em, [{ ...scope, customerId: 'deleted' }])).rejects.toMatchObject({ status: 409 })
})
