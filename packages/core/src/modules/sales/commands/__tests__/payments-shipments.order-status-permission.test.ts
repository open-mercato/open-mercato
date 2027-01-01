/** @jest-environment node */

/**
 * Regression test for issue #14656: payment and shipment commands accept
 * `documentStatusEntryId` (order status) and `lineStatusEntryId` (order line
 * status). Whenever either field is present on a request, the caller must hold
 * `sales.orders.manage` in the order's tenant/organization scope before any
 * lookup or write occurs. Requests without those two fields stay unaffected.
 */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesOrderLine } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ locale: 'en', dict: {}, t: (key: string) => key, translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn().mockResolvedValue(null),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({ loadCustomFieldValues: jest.fn().mockResolvedValue({}) }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({ emitCrudSideEffects: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({ invalidateCrudCache: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn().mockResolvedValue(undefined),
  setRecordCustomFieldsBatch: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('../../../notifications/lib/notificationService', () => ({
  resolveNotificationService: jest.fn().mockReturnValue({ createForFeature: jest.fn().mockResolvedValue(undefined) }),
}))
jest.mock('../../notifications', () => ({ notificationTypes: [] }))
jest.mock('../../events', () => ({ emitSalesEvent: jest.fn().mockResolvedValue(undefined) }))
jest.mock('../../lib/orderCancellationGuard', () => ({
  ...jest.requireActual('../../lib/orderCancellationGuard'),
  assertOrderCanBeCancelled: jest.fn().mockResolvedValue(undefined),
}))

const TARGET_ORDER_STATUS_ID = '99999999-9999-4999-8999-999999999999'
const TARGET_LINE_STATUS_ID = '88888888-8888-4888-8888-888888888888'
const INITIAL_ORDER_STATUS_ID = '66666666-6666-4666-8666-666666666666'
const INITIAL_LINE_STATUS_ID = '55555555-5555-4555-8555-555555555555'

jest.mock('../../lib/dictionaries', () => ({
  resolveDictionaryEntryValue: jest.fn(async (_em: unknown, id: string | null) => {
    if (id === '99999999-9999-4999-8999-999999999999') return 'canceled'
    if (id === '88888888-8888-4888-8888-888888888888') return 'packed'
    return null
  }),
}))

const USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const OTHER_TENANT_ID = '99999999-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const OTHER_ORG_ID = 'bbbbbbbb-cccc-4bbb-abbb-bbbbbbbbbbbb'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PAYMENT_ID = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'
const SHIPMENT_ID = 'eeeeeeee-eeee-4eee-aeee-eeeeeeeeeeee'
const LINE_ID = 'ffffffff-ffff-4fff-afff-ffffffffffff'

const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

function makeOrder() {
  return {
    id: ORDER_ID,
    orderNumber: 'ORD-14656',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    statusEntryId: INITIAL_ORDER_STATUS_ID,
    status: 'confirmed',
    currencyCode: 'USD',
    paidTotalAmount: '0',
    refundedTotalAmount: '0',
    grandTotalGrossAmount: '100',
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    deletedAt: null,
  }
}

function makeOrderLine(order: ReturnType<typeof makeOrder>) {
  return {
    id: LINE_ID,
    order,
    lineNumber: 1,
    quantity: '2',
    serviceId: null,
    statusEntryId: INITIAL_LINE_STATUS_ID,
    status: 'pending',
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    deletedAt: null,
  }
}

function buildRowLockQuery() {
  const query: Record<string, jest.Mock> = {}
  for (const method of ['selectFrom', 'select', 'where', 'forNoKeyUpdate', 'forUpdate']) {
    query[method] = jest.fn(() => query)
  }
  query.executeTakeFirst = jest.fn().mockResolvedValue({ id: ORDER_ID })
  query.execute = jest.fn().mockResolvedValue([])
  return query
}

function buildTx() {
  return {
    getKysely: jest.fn(() => buildRowLockQuery()),
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data, id: data.id ?? 'new-id' })),
    persist: jest.fn(),
    remove: jest.fn(),
    nativeUpdate: jest.fn().mockResolvedValue(1),
    nativeDelete: jest.fn().mockResolvedValue(0),
    flush: jest.fn().mockResolvedValue(undefined),
    getReference: jest.fn((_entity: unknown, id: unknown) => ({ id })),
  }
}

function buildHarness(options: {
  allowOrderManage?: boolean
  withRequest?: boolean
  withSub?: boolean
  homeOrgId?: string
  selectedOrganizationId?: string
  organizationIds?: string[]
} = {}) {
  const {
    allowOrderManage = false,
    withRequest = true,
    withSub = true,
    homeOrgId = ORG_ID,
    selectedOrganizationId = ORG_ID,
    organizationIds = [ORG_ID],
  } = options
  const tx = buildTx()
  const em = {
    ...buildTx(),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => callback(tx)),
  }
  const rootEm = {
    ...buildTx(),
    fork: jest.fn().mockReturnValue(em),
  }
  const userHasAllFeatures = jest.fn(async (_sub: string, features: string[]) =>
    features.includes('sales.orders.manage') ? allowOrderManage : true,
  )
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return rootEm
      if (name === 'rbacService') return { userHasAllFeatures }
      return {}
    }),
  }
  const ctx = {
    container,
    auth: {
      ...(withSub ? { sub: USER_ID } : {}),
      tenantId: TENANT_ID,
      orgId: homeOrgId,
    },
    selectedOrganizationId,
    organizationIds,
    ...(withRequest ? { request: {} as Request } : {}),
    organizationScope: null,
  } as never
  return { ctx, em, rootEm, tx, userHasAllFeatures }
}

describe('payment and shipment order-status write permission (issue #14656)', () => {
  beforeAll(async () => {
    await import('../payments')
    await import('../shipments')
  })

  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockReset()
    ;(findWithDecryption as jest.Mock).mockReset()
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])
  })

  const statusFieldCases = [
    ['documentStatusEntryId', { documentStatusEntryId: TARGET_ORDER_STATUS_ID }],
    ['lineStatusEntryId', { lineStatusEntryId: TARGET_LINE_STATUS_ID }],
  ] as const

  const commandCases = [
    [
      'sales.payments.create',
      (extra: Record<string, unknown>) => ({
        ...scope,
        orderId: ORDER_ID,
        amount: 25,
        currencyCode: 'USD',
        ...extra,
      }),
    ],
    [
      'sales.payments.update',
      (extra: Record<string, unknown>) => ({
        ...scope,
        id: PAYMENT_ID,
        ...extra,
      }),
    ],
    [
      'sales.shipments.create',
      (extra: Record<string, unknown>) => ({
        ...scope,
        orderId: ORDER_ID,
        items: [{ orderLineId: LINE_ID, quantity: 1 }],
        ...extra,
      }),
    ],
    [
      'sales.shipments.update',
      (extra: Record<string, unknown>) => ({
        ...scope,
        id: SHIPMENT_ID,
        ...extra,
      }),
    ],
  ] as const

  for (const [commandId, makeInput] of commandCases) {
    for (const [fieldName, statusField] of statusFieldCases) {
      it(`rejects ${commandId} with ${fieldName} as 403 before writes when caller lacks sales.orders.manage`, async () => {
        const order = makeOrder()
        const line = makeOrderLine(order)
        const payment = { id: PAYMENT_ID, ...scope, order, status: 'received', amount: '25', capturedAmount: '0', refundedAmount: '0' }
        const shipment = { id: SHIPMENT_ID, ...scope, order, status: 'shipped', deletedAt: null }
        ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) => {
          if (where?.id === PAYMENT_ID) return payment
          if (where?.id === SHIPMENT_ID) return shipment
          return order
        })
        ;(findWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) =>
          entity === SalesOrderLine ? [line] : [],
        )

        const { ctx, em, tx, userHasAllFeatures } = buildHarness({ allowOrderManage: false })
        await expect(
          commandRegistry.get(commandId)!.execute!(makeInput(statusField), ctx),
        ).rejects.toMatchObject({ status: 403 })

        expect(userHasAllFeatures).toHaveBeenCalledTimes(1)
        expect(userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['sales.orders.manage'], scope)
        expect(em.transactional).not.toHaveBeenCalled()
        expect(tx.create).not.toHaveBeenCalled()
        expect(tx.persist).not.toHaveBeenCalled()
        expect(tx.flush).not.toHaveBeenCalled()
        expect(order.status).toBe('confirmed')
        expect(order.statusEntryId).toBe(INITIAL_ORDER_STATUS_ID)
        expect(line.status).toBe('pending')
        expect(line.statusEntryId).toBe(INITIAL_LINE_STATUS_ID)
      })
    }
  }

  it('enforces sales.orders.manage in the resolved order scope when sales.payments.update omits tenantId/organizationId', async () => {
    const order = makeOrder()
    const payment = { id: PAYMENT_ID, ...scope, order, status: 'received', amount: '25', capturedAmount: '0', refundedAmount: '0' }
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) =>
      where?.id === PAYMENT_ID ? payment : order,
    )

    const { ctx, em, tx, userHasAllFeatures } = buildHarness({ allowOrderManage: false })
    await expect(
      commandRegistry.get('sales.payments.update')!.execute!(
        { id: PAYMENT_ID, documentStatusEntryId: TARGET_ORDER_STATUS_ID },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 403 })

    expect(userHasAllFeatures).toHaveBeenCalledTimes(1)
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['sales.orders.manage'], scope)
    expect(em.transactional).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
    expect(tx.flush).not.toHaveBeenCalled()
    expect(order.status).toBe('confirmed')
  })

  it.each(commandCases)(
    'returns 403 before record lookup when %s targets an unknown record with documentStatusEntryId',
    async (commandId, makeInput) => {
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)

      const { ctx, userHasAllFeatures } = buildHarness({ allowOrderManage: false })
      await expect(
        commandRegistry.get(commandId)!.execute!(
          makeInput({ documentStatusEntryId: TARGET_ORDER_STATUS_ID }),
          ctx,
        ),
      ).rejects.toMatchObject({ status: 403 })

      expect(userHasAllFeatures).toHaveBeenCalledTimes(1)
      expect(findOneWithDecryption).not.toHaveBeenCalled()
    },
  )

  it('rejects a request with documentStatusEntryId as 403 when auth.sub is absent', async () => {
    const { ctx, em, userHasAllFeatures } = buildHarness({ allowOrderManage: true, withSub: false })
    await expect(
      commandRegistry.get('sales.payments.create')!.execute!(
        { ...scope, orderId: ORDER_ID, amount: 25, currencyCode: 'USD', documentStatusEntryId: TARGET_ORDER_STATUS_ID },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 403 })

    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(em.transactional).not.toHaveBeenCalled()
  })

  it('does not ask for sales.orders.manage when payment and shipment requests omit both status fields', async () => {
    const order = makeOrder()
    const line = makeOrderLine(order)
    const payment = { id: PAYMENT_ID, ...scope, order, status: 'received', amount: '25', capturedAmount: '0', refundedAmount: '0' }
    const shipment = { id: SHIPMENT_ID, ...scope, order, status: 'shipped', deletedAt: null }
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) => {
      if (where?.id === PAYMENT_ID) return payment
      if (where?.id === SHIPMENT_ID) return shipment
      return order
    })
    ;(findWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) =>
      entity === SalesOrderLine ? [line] : [],
    )

    for (const [commandId, input] of [
      ['sales.payments.create', { ...scope, orderId: ORDER_ID, amount: 25, currencyCode: 'USD' }],
      ['sales.payments.update', { ...scope, id: PAYMENT_ID, paymentReference: 'REF-1' }],
      ['sales.shipments.create', { ...scope, orderId: ORDER_ID, items: [{ orderLineId: LINE_ID, quantity: 1 }] }],
      ['sales.shipments.update', { ...scope, id: SHIPMENT_ID, carrierName: 'DHL' }],
    ] as const) {
      const { ctx, userHasAllFeatures } = buildHarness({ allowOrderManage: false })
      await commandRegistry.get(commandId)!.execute!(input, ctx)
      expect(userHasAllFeatures).not.toHaveBeenCalled()
    }
  })

  it('skips the request-only RBAC check for internal calls without ctx.request', async () => {
    const order = makeOrder()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(order)

    const { ctx, userHasAllFeatures } = buildHarness({ allowOrderManage: false, withRequest: false })
    await commandRegistry.get('sales.payments.create')!.execute!(
      { ...scope, orderId: ORDER_ID, amount: 25, currencyCode: 'USD', documentStatusEntryId: TARGET_ORDER_STATUS_ID },
      ctx,
    )

    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(order.status).toBe('canceled')
    expect(order.statusEntryId).toBe(TARGET_ORDER_STATUS_ID)
  })

  it('allows status updates when caller holds sales.orders.manage', async () => {
    const order = makeOrder()
    const line = makeOrderLine(order)
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(order)
    ;(findWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) =>
      entity === SalesOrderLine ? [line] : [],
    )

    const { ctx, userHasAllFeatures } = buildHarness({ allowOrderManage: true })
    await commandRegistry.get('sales.shipments.create')!.execute!(
      {
        ...scope,
        orderId: ORDER_ID,
        items: [{ orderLineId: LINE_ID, quantity: 1 }],
        documentStatusEntryId: TARGET_ORDER_STATUS_ID,
        lineStatusEntryId: TARGET_LINE_STATUS_ID,
      },
      ctx,
    )

    expect(userHasAllFeatures).toHaveBeenCalledTimes(1)
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['sales.orders.manage'], scope)
    expect(order.status).toBe('canceled')
    expect(order.statusEntryId).toBe(TARGET_ORDER_STATUS_ID)
    expect(line.status).toBe('packed')
    expect(line.statusEntryId).toBe(TARGET_LINE_STATUS_ID)
  })

  it.each([
    ['sales.payments.update', PAYMENT_ID],
    ['sales.shipments.update', SHIPMENT_ID],
  ] as const)(
    'rejects %s in prepare() with 403 before snapshot lookup for foreign-tenant and unknown ids',
    async (commandId, recordId) => {
      const foreignRecord = {
        id: recordId,
        tenantId: OTHER_TENANT_ID,
        organizationId: OTHER_ORG_ID,
      }
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(foreignRecord)
      const { ctx, rootEm, userHasAllFeatures } = buildHarness({ allowOrderManage: false })
      rootEm.findOne.mockResolvedValue(foreignRecord)

      for (const field of statusFieldCases) {
        userHasAllFeatures.mockClear()
        ;(findOneWithDecryption as jest.Mock).mockClear()
        rootEm.findOne.mockClear()

        await expect(
          commandRegistry.get(commandId)!.prepare!({ ...scope, id: recordId, ...field[1] }, ctx),
        ).rejects.toMatchObject({ status: 403 })

        expect(userHasAllFeatures).toHaveBeenCalledTimes(1)
        expect(userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['sales.orders.manage'], scope)
        expect(findOneWithDecryption).not.toHaveBeenCalled()
        expect(rootEm.findOne).not.toHaveBeenCalled()
      }
    },
  )

  it.each(commandCases)(
    'evaluates sales.orders.manage against target organizationId rather than auth.orgId in %s',
    async (commandId, makeInput) => {
      const { ctx, userHasAllFeatures } = buildHarness({
        allowOrderManage: false,
        homeOrgId: ORG_ID,
        selectedOrganizationId: OTHER_ORG_ID,
        organizationIds: [ORG_ID, OTHER_ORG_ID],
      })
      const input = {
        ...makeInput({ documentStatusEntryId: TARGET_ORDER_STATUS_ID }),
        organizationId: OTHER_ORG_ID,
      }

      await expect(commandRegistry.get(commandId)!.execute!(input, ctx)).rejects.toMatchObject({ status: 403 })

      expect(userHasAllFeatures).toHaveBeenCalledTimes(1)
      expect(userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['sales.orders.manage'], {
        tenantId: TENANT_ID,
        organizationId: OTHER_ORG_ID,
      })
    },
  )
})
