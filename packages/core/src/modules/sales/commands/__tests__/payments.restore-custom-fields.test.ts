/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { setRecordCustomFields } from '@open-mercato/core/modules/entities/lib/helpers'
import { SalesPayment } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string) => key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn().mockResolvedValue(null),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn().mockResolvedValue({}),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('../../../notifications/lib/notificationService', () => ({
  resolveNotificationService: jest.fn().mockReturnValue({
    createForFeature: jest.fn().mockResolvedValue(undefined),
  }),
}))

jest.mock('../../notifications', () => ({
  notificationTypes: [],
}))

jest.mock('../../lib/dictionaries', () => ({
  resolveDictionaryEntryValue: jest.fn().mockResolvedValue(null),
}))

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PAYMENT_ID = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'
const FIELD_SET_ID = 'eeeeeeee-eeee-4eee-aeee-eeeeeeeeeeee'

describe('restorePaymentSnapshot custom fields (issue #6449)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('restores custom fields under their definition keys and preserves nested values', async () => {
    const { restorePaymentSnapshot } = await import('../payments')
    const em = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn(),
      remove: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
      getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    }

    await restorePaymentSnapshot(em as unknown as EntityManager, {
      id: PAYMENT_ID,
      orderId: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      paymentMethodId: null,
      paymentReference: null,
      statusEntryId: null,
      status: null,
      amount: 10,
      currencyCode: 'USD',
      capturedAmount: 0,
      refundedAmount: 0,
      receivedAt: null,
      capturedAt: null,
      metadata: null,
      allocations: [],
      customFields: { cf_bank_ref: 'B-1', cf_tags: ['a', 'b'], cf_details: { source: 'bank' } },
    })

    expect(setRecordCustomFields).toHaveBeenCalledTimes(1)
    expect(setRecordCustomFields).toHaveBeenCalledWith(
      em,
      expect.objectContaining({
        values: {
          bank_ref: 'B-1',
          tags: ['a', 'b'],
          details: { source: 'bank' },
        },
      }),
    )
  })

  it('restores a legacy field set ID and exact amounts when creating a payment from a snapshot', async () => {
    const { restorePaymentSnapshot } = await import('../payments')
    const create = jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data }))
    const em = {
      create,
      persist: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
    }
    const snapshot = {
      id: PAYMENT_ID,
      orderId: null,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      paymentMethodId: null,
      paymentReference: null,
      statusEntryId: null,
      status: null,
      amount: 10,
      amountExact: '10.000000000000000001',
      capturedAmount: 8,
      capturedAmountExact: '8.000000000000000001',
      refundedAmount: 1,
      refundedAmountExact: '1.000000000000000001',
      currencyCode: 'USD',
      receivedAt: null,
      capturedAt: null,
      metadata: null,
      custom_field_set_id: FIELD_SET_ID,
      allocations: [],
    }

    await restorePaymentSnapshot(em as unknown as EntityManager, snapshot)

    expect(create).toHaveBeenCalledWith(
      SalesPayment,
      expect.objectContaining({
        id: PAYMENT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        customFieldSetId: FIELD_SET_ID,
        amount: '10.000000000000000001',
        capturedAmount: '8.000000000000000001',
        refundedAmount: '1.000000000000000001',
      }),
    )
    expect(setRecordCustomFields).not.toHaveBeenCalled()
  })
})
