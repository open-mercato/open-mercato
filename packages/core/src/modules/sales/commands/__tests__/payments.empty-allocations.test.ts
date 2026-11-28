/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesOrder, SalesPayment, SalesPaymentAllocation } from '../../data/entities'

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

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn().mockResolvedValue(undefined),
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

const TEST_TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const TEST_ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const TEST_ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const TEST_PAYMENT_ID = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'

type CreatedRecord = { entity: unknown; data: Record<string, unknown> }
type UpdateExecute = NonNullable<ReturnType<typeof commandRegistry.get>>['execute']

function buildOrder() {
  return {
    id: TEST_ORDER_ID,
    tenantId: TEST_TENANT_ID,
    organizationId: TEST_ORG_ID,
    currencyCode: 'USD',
    grandTotalGrossAmount: '100',
    paidTotalAmount: '0',
    refundedTotalAmount: '0',
    outstandingAmount: '100',
    deletedAt: null,
    updatedAt: new Date(),
  }
}

function buildPayment(order: ReturnType<typeof buildOrder>) {
  return {
    id: TEST_PAYMENT_ID,
    tenantId: TEST_TENANT_ID,
    organizationId: TEST_ORG_ID,
    order,
    paymentMethod: null,
    paymentReference: null,
    statusEntryId: null,
    status: null,
    amount: '40',
    currencyCode: 'USD',
    capturedAmount: '0',
    refundedAmount: '0',
    receivedAt: null,
    capturedAt: null,
    metadata: null,
    customFieldSetId: null,
    updatedAt: new Date(),
  }
}

function buildCtx(created: CreatedRecord[]) {
  const buildEm = (): Record<string, unknown> => ({
    create: jest.fn().mockImplementation((entity: unknown, data: Record<string, unknown>) => {
      created.push({ entity, data })
      return { ...data }
    }),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    nativeUpdate: jest.fn().mockResolvedValue(undefined),
    getReference: jest.fn().mockImplementation((_entity: unknown, id: unknown) => ({ id })),
    transactional: jest.fn().mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback(buildEm())),
  })
  const em = buildEm()
  return {
    container: {
      resolve: jest.fn().mockImplementation((name: string) => {
        if (name === 'em') return { fork: jest.fn().mockReturnValue(em) }
        return {}
      }),
    },
    auth: { tenantId: TEST_TENANT_ID, orgId: TEST_ORG_ID },
    selectedOrganizationId: TEST_ORG_ID,
    organizationIds: [TEST_ORG_ID],
    request: {} as Request,
    organizationScope: null,
  }
}

function createdAllocations(created: CreatedRecord[]) {
  return created.filter((record) => record.entity === SalesPaymentAllocation).map((record) => record.data)
}

describe('updatePaymentCommand.execute — explicit empty allocations', () => {
  let execute: UpdateExecute

  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../payments')
    execute = commandRegistry.get('sales.payments.update')!.execute
  })

  beforeEach(() => {
    ;(findWithDecryption as jest.Mock).mockReset()
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])
    ;(findOneWithDecryption as jest.Mock).mockReset()
  })

  function arrange() {
    const order = buildOrder()
    const payment = buildPayment(order)
    ;(findOneWithDecryption as jest.Mock).mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === SalesPayment) return Promise.resolve(payment)
      if (entity === SalesOrder) return Promise.resolve(order)
      return Promise.resolve(null)
    })
    const created: CreatedRecord[] = []
    return { order, payment, created, ctx: buildCtx(created) }
  }

  it('keeps the payment allocated to its order when the amount changes together with allocations: []', async () => {
    const { order, created, ctx } = arrange()

    await execute(
      { id: TEST_PAYMENT_ID, tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID, amount: 70, allocations: [] },
      ctx as Parameters<UpdateExecute>[1],
    )

    const allocations = createdAllocations(created)
    expect(allocations).toHaveLength(1)
    expect(allocations[0]).toMatchObject({
      order,
      invoice: null,
      amount: '70',
      currencyCode: 'USD',
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })
  })

  it('allocates the current payment amount when allocations: [] is sent alone', async () => {
    const { order, created, ctx } = arrange()

    await execute(
      { id: TEST_PAYMENT_ID, tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID, allocations: [] },
      ctx as Parameters<UpdateExecute>[1],
    )

    const allocations = createdAllocations(created)
    expect(allocations).toHaveLength(1)
    expect(allocations[0]).toMatchObject({ order, invoice: null, amount: '40', currencyCode: 'USD' })
  })

  it('stores explicit allocations as sent', async () => {
    const { order, created, ctx } = arrange()

    await execute(
      {
        id: TEST_PAYMENT_ID,
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
        amount: 70,
        allocations: [{ orderId: TEST_ORDER_ID, amount: 30, currencyCode: 'USD' }],
      },
      ctx as Parameters<UpdateExecute>[1],
    )

    const allocations = createdAllocations(created)
    expect(allocations).toHaveLength(1)
    expect(allocations[0]).toMatchObject({ order, amount: '30' })
  })
})
