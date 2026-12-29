/** @jest-environment node */

import { createContainer, asValue, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { customerReferenceReader } from '@open-mercato/core/modules/customers/services/customerReferenceReader'
import { SalesQuote } from '../../data/entities'
import type { DocumentUpdateInput } from '../documents'
import { createSalesDocumentLockKyselyFixture } from './salesDocumentLockFixture'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string) => key,
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/cache')
  return {
    ...actual,
    invalidateCrudCache: jest.fn(),
  }
})

describe('sales quote update cache + snapshot refresh', () => {
  const invalidateMock = invalidateCrudCache as jest.MockedFunction<typeof invalidateCrudCache>

  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documents')
  })

  afterEach(() => {
    invalidateMock.mockClear()
  })

  it('refreshes the customer snapshot from DB and invalidates cache when the quote changes customer', async () => {
    const quoteId = '11111111-1111-4111-8111-111111111111'
    const previousCustomerId = '55555555-5555-4555-8555-555555555555'
    const customerId = '22222222-2222-4222-8222-222222222222'
    const organizationId = '33333333-3333-4333-8333-333333333333'
    const tenantId = '44444444-4444-4444-8444-444444444444'

    const quote: any = {
      id: quoteId,
      organizationId,
      tenantId,
      quoteNumber: 'Q-1',
      status: null,
      statusEntryId: null,
      customerEntityId: previousCustomerId,
      customerContactId: null,
      customerSnapshot: {
        customer: { id: previousCustomerId, primaryEmail: 'old@example.com' },
        contact: null,
      },
      billingAddressId: null,
      shippingAddressId: null,
      billingAddressSnapshot: null,
      shippingAddressSnapshot: null,
      currencyCode: 'USD',
      shippingMethodId: null,
      shippingMethodCode: null,
      shippingMethodSnapshot: null,
      paymentMethodId: null,
      paymentMethodCode: null,
      paymentMethodSnapshot: null,
      metadata: null,
    }

    const findOne = jest.fn(async (entityClass: unknown) => {
      if (entityClass === SalesQuote) return quote
      if (typeof entityClass === 'function' && entityClass.name === 'CustomerEntity') {
        return {
          id: customerId,
          kind: 'person',
          displayName: 'Customer One',
          primaryEmail: 'new@example.com',
          primaryPhone: null,
          personProfile: null,
          companyProfile: null,
        }
      }
      if (typeof entityClass === 'function' && entityClass.name === 'CustomerPersonProfile') return null
      return null
    })

    const em = {
      findOne,
      flush: jest.fn(async () => {}),
      begin: jest.fn(async () => {}),
      getKysely: () => createSalesDocumentLockKyselyFixture(quoteId),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      fork: () => em,
    }

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      em: asValue(em),
      customerReferenceReader: asValue(customerReferenceReader),
      dataEngine: asValue({ markOrmEntityChange: jest.fn() }),
    })

    const ctx: any = {
      container,
      auth: { tenantId, orgId: organizationId, sub: 'user-1' },
      selectedOrganizationId: organizationId,
      organizationScope: null,
      organizationIds: null,
    }

    const handler = commandRegistry.get<DocumentUpdateInput, { quote: SalesQuote }>('sales.quotes.update')
    expect(handler).toBeTruthy()

    await handler?.execute({ id: quoteId, customerEntityId: customerId }, ctx)

    const customerRead = findOne.mock.calls.find(
      ([entity]) => typeof entity === 'function' && entity.name === 'CustomerEntity',
    )
    expect(customerRead).toEqual([
      expect.any(Function),
      { id: customerId, organizationId, tenantId },
      { populate: ['personProfile', 'companyProfile'] },
    ])
    expect(quote.customerEntityId).toBe(customerId)
    expect(quote.customerSnapshot?.customer?.id).toBe(customerId)
    expect(quote.customerSnapshot?.customer?.primaryEmail).toBe('new@example.com')

    expect(invalidateMock).toHaveBeenCalledWith(
      container,
      'sales.quote',
      { id: quoteId, organizationId, tenantId },
      tenantId,
      'updated'
    )
  })
})
