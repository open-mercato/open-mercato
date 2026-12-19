jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

import { createLogger } from '@open-mercato/shared/lib/logger'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import unlinkOnCompanyDelete, { metadata as companyMeta } from '../unlinkOnCompanyDelete'
import unlinkOnPersonDelete, { metadata as personMeta } from '../unlinkOnPersonDelete'

function makeCtx(em: unknown) {
  return { resolve: <T = unknown>(name: string): T => (name === 'em' ? (em as T) : (undefined as unknown as T)) }
}

describe('customer_accounts unlink subscribers on CRM delete (#11205)', () => {
  beforeEach(() => {
    ;(createLogger('customer_accounts').error as jest.Mock).mockClear()
  })

  test('metadata wires persistent handlers to company and person delete events', () => {
    expect(companyMeta).toEqual({
      event: 'customers.company.deleted',
      persistent: true,
      id: 'customer_accounts:unlink-on-company-delete',
    })
    expect(personMeta).toEqual({
      event: 'customers.person.deleted',
      persistent: true,
      id: 'customer_accounts:unlink-on-person-delete',
    })
  })

  test('unlinkOnCompanyDelete clears customerEntityId scoped by tenant', async () => {
    const nativeUpdate = jest.fn(async () => 1)
    await unlinkOnCompanyDelete({ entityId: 'comp-1', tenantId: 'tenant-1' }, makeCtx({ nativeUpdate }))

    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      { customerEntityId: 'comp-1', tenantId: 'tenant-1' },
      { customerEntityId: null, updatedAt: expect.any(Date) },
    )
  })

  test('unlinkOnPersonDelete clears personEntityId scoped by tenant', async () => {
    const nativeUpdate = jest.fn(async () => 1)
    await unlinkOnPersonDelete({ entityId: 'person-1', tenantId: 'tenant-1' }, makeCtx({ nativeUpdate }))

    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      { personEntityId: 'person-1', tenantId: 'tenant-1' },
      { personEntityId: null, updatedAt: expect.any(Date) },
    )
  })

  test('unlinkOnCompanyDelete logs and rethrows write failures so the events worker retries', async () => {
    const nativeUpdate = jest.fn(async () => {
      throw new Error('transient db outage')
    })
    await expect(
      unlinkOnCompanyDelete({ entityId: 'comp-1', tenantId: 'tenant-1' }, makeCtx({ nativeUpdate })),
    ).rejects.toThrow('transient db outage')
    expect(createLogger('customer_accounts').error).toHaveBeenCalledTimes(1)
  })

  test('unlinkOnPersonDelete logs and rethrows write failures so the events worker retries', async () => {
    const nativeUpdate = jest.fn(async () => {
      throw new Error('transient db outage')
    })
    await expect(
      unlinkOnPersonDelete({ entityId: 'person-1', tenantId: 'tenant-1' }, makeCtx({ nativeUpdate })),
    ).rejects.toThrow('transient db outage')
    expect(createLogger('customer_accounts').error).toHaveBeenCalledTimes(1)
  })
})
