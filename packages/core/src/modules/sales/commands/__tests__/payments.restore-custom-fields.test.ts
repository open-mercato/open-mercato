/** @jest-environment node */

<<<<<<< HEAD
import { setRecordCustomFields } from '@open-mercato/core/modules/entities/lib/helpers'
=======
import type { EntityManager } from '@mikro-orm/postgresql'
import { setRecordCustomFields, setRecordCustomFieldsBatch } from '@open-mercato/core/modules/entities/lib/helpers'
import { SalesPayment, SalesPaymentAllocation } from '../../data/entities'
import type { PaymentSnapshot } from '../payments'
>>>>>>> 40ea67d936 (fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes (#12772))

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
<<<<<<< HEAD
=======
const ALLOCATION_ID = 'eeeeeeee-eeee-4eee-aeee-eeeeeeeeeeee'
const STALE_ALLOCATION_ID = 'ffffffff-ffff-4fff-afff-ffffffffffff'
const FIELD_SET_ID = '11111111-1111-4111-8111-111111111111'
>>>>>>> 40ea67d936 (fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes (#12772))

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
<<<<<<< HEAD
=======

  it('purges stale allocation custom fields and restores each allocation under its original id (issue #8068)', async () => {
    const { restorePaymentSnapshot } = await import('../payments')
    const em = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([{ id: STALE_ALLOCATION_ID }]),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn(),
      remove: jest.fn(),
      nativeDelete: jest.fn().mockResolvedValue(0),
      flush: jest.fn().mockResolvedValue(undefined),
      getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    }

    const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
    ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([{ id: STALE_ALLOCATION_ID }])

    const snapshot: PaymentSnapshot = {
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
      allocations: [
        {
          id: ALLOCATION_ID,
          orderId: ORDER_ID,
          invoiceId: null,
          amount: 10,
          currencyCode: 'USD',
          metadata: null,
          customFields: { priority: 'high' },
        },
      ],
    }
    await restorePaymentSnapshot(em as unknown as EntityManager, snapshot)

    expect(em.nativeDelete).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        recordId: { $in: [STALE_ALLOCATION_ID] },
        $or: [{ tenantId: TENANT_ID }, { tenantId: null }],
      }),
    )
    const allocationCreateCall = (em.create as jest.Mock).mock.calls.find(
      (args: unknown[]) => args[0] === SalesPaymentAllocation,
    )
    expect(allocationCreateCall?.[1]).toMatchObject({ id: ALLOCATION_ID })
    const batchCall = (setRecordCustomFieldsBatch as jest.Mock).mock.calls.find(
      (args: unknown[]) => (args[1] as Record<string, unknown>)?.entityId !== undefined,
    )
    expect(batchCall).toBeDefined()
    const items = (batchCall?.[1] as Record<string, unknown>)?.items as Array<Record<string, unknown>>
    const allocationCustomFieldsEntry = items.find((entry) => entry.recordId === ALLOCATION_ID)
    expect(allocationCustomFieldsEntry).toMatchObject({ values: { priority: 'high' } })
  })
>>>>>>> 40ea67d936 (fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes (#12772))
})
