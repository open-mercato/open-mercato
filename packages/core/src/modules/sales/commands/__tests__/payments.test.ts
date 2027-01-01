/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesPaymentAllocation } from '../../data/entities'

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

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

// Real UUID v4 values required by Zod schema validators
const TEST_TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const TEST_ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const TEST_ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const TEST_PAYMENT_ID = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'
const TEST_METHOD_ID = 'eeeeeeee-eeee-4eee-aeee-eeeeeeeeeeee'

function buildMockEm(overrides: Record<string, unknown> = {}) {
  return {
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockImplementation(
      (_entity: unknown, data: Record<string, unknown>) => ({ ...data, id: data.id ?? TEST_PAYMENT_ID })
    ),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    getReference: jest.fn().mockImplementation((_entity: unknown, id: unknown) => ({ id })),
    transactional: jest.fn().mockImplementation(async (callback: (tx: any) => Promise<any>) => {
      const self = buildMockEm(overrides)
      return callback(self)
    }),
    ...overrides,
  }
}

function buildCommandCtx(emOverrides: Record<string, unknown> = {}) {
  const em = buildMockEm(emOverrides)
  const container = {
    resolve: jest.fn().mockImplementation((name: string) => {
      if (name === 'em') return { fork: jest.fn().mockReturnValue(em) }
      if (name === 'dataEngine') return {}
      return {}
    }),
  }
  const ctx = {
    container,
    auth: { tenantId: TEST_TENANT_ID, orgId: TEST_ORG_ID },
    selectedOrganizationId: TEST_ORG_ID,
    organizationIds: [TEST_ORG_ID],
    request: {} as Request,
    organizationScope: null,
  }
  return { em, container, ctx }
}

function buildPaymentSnapshot(overrides?: Record<string, unknown>) {
  return {
    id: TEST_PAYMENT_ID,
    orderId: TEST_ORDER_ID,
    organizationId: TEST_ORG_ID,
    tenantId: TEST_TENANT_ID,
    paymentMethodId: TEST_METHOD_ID,
    paymentReference: null,
    statusEntryId: null,
    status: null,
    amount: 100,
    currencyCode: 'USD',
    capturedAmount: 0,
    refundedAmount: 0,
    receivedAt: null,
    capturedAt: null,
    metadata: null,
    allocations: [],
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Existing: buildLog contract tests
// ---------------------------------------------------------------------------

describe('createPaymentCommand buildLog — orderPaymentMethodIdBefore in undo payload', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../payments')
  })

  const getCreateBuildLog = () =>
    commandRegistry.get('sales.payments.create')?.buildLog as NonNullable<
      ReturnType<typeof commandRegistry.get>
    >['buildLog']

  it('stores orderPaymentMethodIdBefore=null in undo payload when order had no method before', async () => {
    const buildLog = getCreateBuildLog()
    expect(buildLog).toBeInstanceOf(Function)

    const after = buildPaymentSnapshot()
    const log = (await buildLog?.({
      result: { paymentId: 'payment-1', orderPaymentMethodIdBefore: null, orderPaymentMethodCodeBefore: null },
      snapshots: { after },
    } as any)) as any

    expect(log.payload?.undo?.orderPaymentMethodIdBefore).toBeNull()
    expect(log.payload?.undo?.orderPaymentMethodCodeBefore).toBeNull()
  })

  it('stores orderPaymentMethodIdBefore in undo payload when order already had a method', async () => {
    const buildLog = getCreateBuildLog()
    expect(buildLog).toBeInstanceOf(Function)

    const after = buildPaymentSnapshot()
    const log = (await buildLog?.({
      result: {
        paymentId: 'payment-1',
        orderPaymentMethodIdBefore: 'existing-method-id',
        orderPaymentMethodCodeBefore: 'existing-code',
      },
      snapshots: { after },
    } as any)) as any

    expect(log.payload?.undo?.orderPaymentMethodIdBefore).toBe('existing-method-id')
    expect(log.payload?.undo?.orderPaymentMethodCodeBefore).toBe('existing-code')
  })

  it('returns null log when no after snapshot is available', async () => {
    const buildLog = getCreateBuildLog()
    expect(buildLog).toBeInstanceOf(Function)

    const log = await buildLog?.({
      result: { paymentId: 'payment-1', orderPaymentMethodIdBefore: null, orderPaymentMethodCodeBefore: null },
      snapshots: {},
    } as any)

    expect(log).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Fix 1: loadPaymentSnapshot forwards scope to findOneWithDecryption
// ---------------------------------------------------------------------------

describe('loadPaymentSnapshot — scope forwarding to findOneWithDecryption', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockClear()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
  })

  it('passes the provided scope as the 5th argument', async () => {
    const { loadPaymentSnapshot } = await import('../payments')
    const mockEm = {} as any
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

    await loadPaymentSnapshot(mockEm, 'payment-1', scope)

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      { id: 'payment-1' },
      expect.anything(),
      scope,
    )
  })

  it('forwards undefined scope when called without a scope argument', async () => {
    const { loadPaymentSnapshot } = await import('../payments')
    const mockEm = {} as any

    await loadPaymentSnapshot(mockEm, 'payment-1')

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      { id: 'payment-1' },
      expect.anything(),
      undefined,
    )
  })
})

// ---------------------------------------------------------------------------
// Fix 3: createPaymentCommand.execute — tenant-scoped entity lookups
// ---------------------------------------------------------------------------

describe('createPaymentCommand.execute — tenant-scoped entity lookups', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockClear()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
  })

  it('includes tenantId and organizationId when querying SalesOrder', async () => {
    const execute = commandRegistry.get('sales.payments.create')?.execute
    expect(execute).toBeInstanceOf(Function)

    const { ctx } = buildCommandCtx()
    // findOneWithDecryption returns null → assertFound throws CrudHttpError(404)

    await expect(
      execute?.(
        { orderId: TEST_ORDER_ID, tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID, amount: 100, currencyCode: 'USD' },
        ctx as any,
      )
    ).rejects.toBeDefined()

    const orderCall = (findOneWithDecryption as jest.Mock).mock.calls.find(
      ([_em, _entity, filter]: [unknown, unknown, Record<string, unknown>]) => filter?.id === TEST_ORDER_ID
    )
    expect(orderCall).toBeDefined()
    expect(orderCall[2]).toMatchObject({ id: TEST_ORDER_ID })
    expect(orderCall[4]).toMatchObject({ tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID })
  })

  it('includes tenantId and organizationId when querying SalesPaymentMethod', async () => {
    const execute = commandRegistry.get('sales.payments.create')?.execute
    expect(execute).toBeInstanceOf(Function)

    const mockOrder = {
      id: TEST_ORDER_ID,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
      deletedAt: null,
      currencyCode: 'USD',
      paymentMethodId: null,
      paymentMethodCode: null,
      orderNumber: 'ORD-001',
      grandTotalGrossAmount: '0',
    }

    // First call returns the order; subsequent calls return null (method lookup → assertFound throws)
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(mockOrder).mockResolvedValue(null)

    const { ctx } = buildCommandCtx()

    await expect(
      execute?.(
        {
          orderId: TEST_ORDER_ID,
          paymentMethodId: TEST_METHOD_ID,
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
          amount: 100,
          currencyCode: 'USD',
        },
        ctx as any,
      )
    ).rejects.toBeDefined()

    const methodCall = (findOneWithDecryption as jest.Mock).mock.calls.find(
      ([_em, _entity, filter]: [unknown, unknown, Record<string, unknown>]) => filter?.id === TEST_METHOD_ID
    )
    expect(methodCall).toBeDefined()
    expect(methodCall[2]).toMatchObject({ id: TEST_METHOD_ID })
    expect(methodCall[4]).toMatchObject({ tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID })
  })
})

// ---------------------------------------------------------------------------
// Fix 2: updatePaymentCommand.execute — atomic scalar mutations + allocation sync
// ---------------------------------------------------------------------------

describe('updatePaymentCommand.execute — atomic allocation rebuild (#2336)', () => {
  it('rebuilds allocations inside an atomic em.transactional() block', async () => {
    const execute = commandRegistry.get('sales.payments.update')?.execute
    expect(execute).toBeInstanceOf(Function)

    let transactionalCalled = false
    let transactionalDepth = 0
    let allocationQueriedInsideTransaction = false

    const mockPayment = {
      id: TEST_PAYMENT_ID,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
      order: {
        id: TEST_ORDER_ID,
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
        grandTotalGrossAmount: '100',
        paidTotalAmount: '0',
        refundedTotalAmount: '0',
        outstandingAmount: '100',
      },
      paymentMethod: null,
      paymentReference: null,
      statusEntryId: null,
      status: null,
      amount: '100',
      currencyCode: 'USD',
      capturedAmount: '0',
      refundedAmount: '0',
      receivedAt: null,
      capturedAt: null,
      metadata: null,
      customFieldSetId: null,
      updatedAt: new Date(),
    }

    // Both scopeSeed and payment lookups in updatePaymentCommand.execute use findOneWithDecryption
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce(mockPayment)  // scopeSeed lookup
      .mockResolvedValueOnce(mockPayment)  // payment lookup (with populate: ['order'])

    // The existing-allocations query (filter.payment) must run inside the transaction
    // so the scalar mutations and the allocation rebuild commit all-or-nothing.
    ;(findWithDecryption as jest.Mock).mockImplementation((_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
      if (filter?.payment !== undefined && transactionalDepth > 0) {
        allocationQueriedInsideTransaction = true
      }
      return Promise.resolve([])
    })

    const { ctx } = buildCommandCtx({
      transactional: jest.fn().mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        transactionalCalled = true
        transactionalDepth++
        try {
          return await callback(buildMockEm())
        } finally {
          transactionalDepth--
        }
      }),
    })

    await execute?.(
      {
        id: TEST_PAYMENT_ID,
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
        allocations: [],
      },
      ctx as any,
    )

    expect(transactionalCalled).toBe(true)
    expect(allocationQueriedInsideTransaction).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Fix 4: createPaymentCommand.undo — tenant-scoped SalesOrder lookup
// ---------------------------------------------------------------------------

describe('createPaymentCommand.undo — tenant-scoped SalesOrder lookup', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockClear()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
    ;(findWithDecryption as jest.Mock).mockClear()
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])
  })

  it('uses tenantId and organizationId from the snapshot when fetching the order', async () => {
    const undo = commandRegistry.get('sales.payments.create')?.undo
    expect(undo).toBeInstanceOf(Function)

    const after = buildPaymentSnapshot()

    // Payment lookup returns existing payment; subsequent calls (SalesOrder) return null
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce({ id: TEST_PAYMENT_ID, order: { id: TEST_ORDER_ID } })
      .mockResolvedValue(null)

    const { ctx } = buildCommandCtx()

    const logEntry = {
      payload: {
        undo: { after, orderPaymentMethodIdBefore: null, orderPaymentMethodCodeBefore: null },
      },
    }

    await undo?.({ logEntry: logEntry as any, ctx: ctx as any })

    // The order lookup inside the undo loop must carry tenantId and organizationId as scope
    const scopedOrderCall = (findOneWithDecryption as jest.Mock).mock.calls.find(
      ([_em, _entity, filter]: [unknown, unknown, Record<string, unknown>]) =>
        filter?.id === TEST_ORDER_ID
    )
    expect(scopedOrderCall).toBeDefined()
    expect(scopedOrderCall[2]).toMatchObject({ id: TEST_ORDER_ID })
    expect(scopedOrderCall[4]).toMatchObject({
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })
  })
})

// ---------------------------------------------------------------------------
// Regression: payment balance corruption — transaction wrapping (issue #1414)
// ---------------------------------------------------------------------------

describe('createPaymentCommand.execute — transaction wrapping for race condition prevention', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockClear()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
    ;(findWithDecryption as jest.Mock).mockClear()
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])
  })

  it('wraps order lookup and payment creation in em.transactional()', async () => {
    const execute = commandRegistry.get('sales.payments.create')?.execute
    expect(execute).toBeInstanceOf(Function)

    let transactionalCalled = false
    const mockOrder = {
      id: TEST_ORDER_ID,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
      deletedAt: null,
      currencyCode: 'USD',
      paymentMethodId: null,
      paymentMethodCode: null,
      orderNumber: 'ORD-001',
      grandTotalGrossAmount: '100',
      paidTotalAmount: '0',
      refundedTotalAmount: '0',
      outstandingAmount: '100',
    }

    const innerEm = buildMockEm({
      transactional: jest.fn().mockImplementation(async (callback: (tx: any) => Promise<any>) => {
        transactionalCalled = true
        const txEm = buildMockEm()
        ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(mockOrder)
        return callback(txEm)
      }),
    })

    const container = {
      resolve: jest.fn().mockImplementation((name: string) => {
        if (name === 'em') return { fork: jest.fn().mockReturnValue(innerEm) }
        if (name === 'dataEngine') return {}
        return {}
      }),
    }
    const ctx = {
      container,
      auth: { tenantId: TEST_TENANT_ID, orgId: TEST_ORG_ID },
      selectedOrganizationId: TEST_ORG_ID,
      organizationIds: [TEST_ORG_ID],
      request: {} as Request,
      organizationScope: null,
    }

    await execute?.(
      { orderId: TEST_ORDER_ID, tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID, amount: 50, currencyCode: 'USD' },
      ctx as any,
    )

    expect(transactionalCalled).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Security: payment allocation lookups validate tenant scope (issue S-01)
// ---------------------------------------------------------------------------

const FOREIGN_ORDER_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const FOREIGN_INVOICE_ID = 'aaaaaaaa-eeee-4eee-8eee-eeeeeeeeeeee'
const SECOND_ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccd'

function buildScopedOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: TEST_ORDER_ID,
    tenantId: TEST_TENANT_ID,
    organizationId: TEST_ORG_ID,
    deletedAt: null,
    currencyCode: 'USD',
    paymentMethodId: null,
    paymentMethodCode: null,
    orderNumber: 'ORD-001',
    grandTotalGrossAmount: '100',
    paidTotalAmount: '0',
    refundedTotalAmount: '0',
    outstandingAmount: '100',
    ...overrides,
  }
}

describe('createPaymentCommand.execute — allocation orderId/invoiceId are tenant-scoped (S-01)', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockClear()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
    ;(findWithDecryption as jest.Mock).mockClear()
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])
  })

  it('rejects an allocation whose orderId is not in scope', async () => {
    const execute = commandRegistry.get('sales.payments.create')?.execute
    expect(execute).toBeInstanceOf(Function)

    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
        if (filter?.id === TEST_ORDER_ID) return buildScopedOrder()
        // Cross-tenant allocation order id → repo returns null → assertFound throws 404
        return null
      },
    )

    const { ctx } = buildCommandCtx()

    await expect(
      execute?.(
        {
          orderId: TEST_ORDER_ID,
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
          amount: 100,
          currencyCode: 'USD',
          allocations: [
            { orderId: FOREIGN_ORDER_ID, amount: 100, currencyCode: 'USD' },
          ],
        },
        ctx as any,
      )
    ).rejects.toMatchObject({ status: 404 })

    const allocationLookup = (findOneWithDecryption as jest.Mock).mock.calls.find(
      ([_em, _entity, filter]: [unknown, unknown, Record<string, unknown>]) =>
        filter?.id === FOREIGN_ORDER_ID
    )
    expect(allocationLookup).toBeDefined()
    expect(allocationLookup[4]).toMatchObject({
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })
  })

  it('rejects an allocation whose invoiceId is not in scope', async () => {
    const execute = commandRegistry.get('sales.payments.create')?.execute
    expect(execute).toBeInstanceOf(Function)

    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
        if (filter?.id === TEST_ORDER_ID) return buildScopedOrder()
        // Cross-tenant invoice id → repo returns null → assertFound throws 404
        return null
      },
    )

    const { ctx } = buildCommandCtx()

    await expect(
      execute?.(
        {
          orderId: TEST_ORDER_ID,
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
          amount: 100,
          currencyCode: 'USD',
          allocations: [
            { orderId: TEST_ORDER_ID, invoiceId: FOREIGN_INVOICE_ID, amount: 100, currencyCode: 'USD' },
          ],
        },
        ctx as any,
      )
    ).rejects.toMatchObject({ status: 404 })

    const invoiceLookup = (findOneWithDecryption as jest.Mock).mock.calls.find(
      ([_em, _entity, filter]: [unknown, unknown, Record<string, unknown>]) =>
        filter?.id === FOREIGN_INVOICE_ID
    )
    expect(invoiceLookup).toBeDefined()
    expect(invoiceLookup[4]).toMatchObject({
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })
  })

  it('reuses the scope-validated order without a second lookup when allocation.orderId matches input.orderId', async () => {
    const execute = commandRegistry.get('sales.payments.create')?.execute
    expect(execute).toBeInstanceOf(Function)

    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
        if (filter?.id === TEST_ORDER_ID) return buildScopedOrder()
        return null
      },
    )

    const { ctx } = buildCommandCtx()

    await execute?.(
      {
        orderId: TEST_ORDER_ID,
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
        amount: 100,
        currencyCode: 'USD',
        allocations: [
          { orderId: TEST_ORDER_ID, amount: 100, currencyCode: 'USD' },
        ],
      },
      ctx as any,
    )

    const orderLookups = (findOneWithDecryption as jest.Mock).mock.calls.filter(
      ([_em, _entity, filter, options]: [unknown, unknown, Record<string, unknown>, Record<string, unknown> | undefined]) =>
        filter?.id === TEST_ORDER_ID && !options?.lockMode
    )
    // Exactly one validation lookup for the main order; the matching allocation reuses it from the cache.
    // The separate projection lock on the same order is scope-filtered and counted apart.
    expect(orderLookups.length).toBe(1)
  })

  it('accepts a different in-scope allocation orderId and scope-validates it via findOneWithDecryption', async () => {
    const execute = commandRegistry.get('sales.payments.create')?.execute
    expect(execute).toBeInstanceOf(Function)

    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
        if (filter?.id === TEST_ORDER_ID) return buildScopedOrder()
        if (filter?.id === SECOND_ORDER_ID) {
          return buildScopedOrder({ id: SECOND_ORDER_ID, orderNumber: 'ORD-002' })
        }
        return null
      },
    )

    const { ctx } = buildCommandCtx()

    await expect(
      execute?.(
        {
          orderId: TEST_ORDER_ID,
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
          amount: 100,
          currencyCode: 'USD',
          allocations: [
            { orderId: SECOND_ORDER_ID, amount: 100, currencyCode: 'USD' },
          ],
        },
        ctx as any,
      )
    ).resolves.toBeDefined()

    const secondOrderLookup = (findOneWithDecryption as jest.Mock).mock.calls.find(
      ([_em, _entity, filter]: [unknown, unknown, Record<string, unknown>]) =>
        filter?.id === SECOND_ORDER_ID
    )
    expect(secondOrderLookup).toBeDefined()
    expect(secondOrderLookup[4]).toMatchObject({
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })
  })

  it.each([
    ['one allocation exceeds the payment', [{ orderId: TEST_ORDER_ID, amount: '1.01', currencyCode: 'USD' }]],
    ['allocations exceed the payment together', [
      { orderId: TEST_ORDER_ID, amount: '0.6', currencyCode: 'USD' },
      { orderId: TEST_ORDER_ID, amount: '0.6', currencyCode: 'USD' },
    ]],
    ['an allocation currency differs from the payment', [{ orderId: TEST_ORDER_ID, amount: '1', currencyCode: 'JPY' }]],
  ])('rejects create when %s', async (_label, allocations) => {
    const execute = commandRegistry.get('sales.payments.create')!.execute
    const { ctx } = buildCommandCtx()
    await expect(execute({
      orderId: TEST_ORDER_ID,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
      amount: '1',
      currencyCode: 'USD',
      allocations,
    }, ctx as any)).rejects.toMatchObject({ status: 400 })
  })

  it('rejects create when an allocation currency differs from its target order', async () => {
    const execute = commandRegistry.get('sales.payments.create')!.execute
    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
        if (filter?.id === TEST_ORDER_ID) return buildScopedOrder()
        if (filter?.id === SECOND_ORDER_ID) return buildScopedOrder({ id: SECOND_ORDER_ID, currencyCode: 'JPY' })
        return null
      },
    )
    const { ctx } = buildCommandCtx()
    await expect(execute({
      orderId: TEST_ORDER_ID,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
      amount: '1',
      currencyCode: 'USD',
      allocations: [{ orderId: SECOND_ORDER_ID, amount: '1', currencyCode: 'USD' }],
    }, ctx as any)).rejects.toMatchObject({ status: 400 })
  })

  it('accepts create allocations that exactly sum to the payment', async () => {
    const execute = commandRegistry.get('sales.payments.create')!.execute
    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) =>
        filter?.id === TEST_ORDER_ID ? buildScopedOrder() : null,
    )
    const { ctx } = buildCommandCtx()
    await expect(execute({
      orderId: TEST_ORDER_ID,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
      amount: '0.3',
      currencyCode: 'USD',
      allocations: [
        { orderId: TEST_ORDER_ID, amount: '0.1', currencyCode: 'USD' },
        { orderId: TEST_ORDER_ID, amount: '0.2', currencyCode: 'USD' },
      ],
    }, ctx as any)).resolves.toBeDefined()
  })
})

describe('updatePaymentCommand.execute — allocation orderId/invoiceId are tenant-scoped (S-01)', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockClear()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
    ;(findWithDecryption as jest.Mock).mockClear()
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])
  })

  const buildScopedPayment = (overrides: Record<string, unknown> = {}) => ({
    id: TEST_PAYMENT_ID,
    tenantId: TEST_TENANT_ID,
    organizationId: TEST_ORG_ID,
    order: buildScopedOrder(),
    paymentMethod: null,
    paymentReference: null,
    statusEntryId: null,
    status: null,
    amount: '100',
    currencyCode: 'USD',
    capturedAmount: '0',
    refundedAmount: '0',
    receivedAt: null,
    capturedAt: null,
    metadata: null,
    customFieldSetId: null,
    updatedAt: new Date(),
    ...overrides,
  })

  it('rejects allocation update where orderId is not in scope', async () => {
    const execute = commandRegistry.get('sales.payments.update')?.execute
    expect(execute).toBeInstanceOf(Function)

    const payment = buildScopedPayment()
    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
        if (filter?.id === TEST_PAYMENT_ID) return payment
        if (filter?.id === SECOND_ORDER_ID) return null
        return null
      },
    )

    const { ctx } = buildCommandCtx()

    await expect(
      execute?.(
        {
          id: TEST_PAYMENT_ID,
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
          allocations: [
            { orderId: SECOND_ORDER_ID, amount: 100, currencyCode: 'USD' },
          ],
        },
        ctx as any,
      )
    ).rejects.toMatchObject({ status: 404 })

    const allocationLookup = (findOneWithDecryption as jest.Mock).mock.calls.find(
      ([_em, _entity, filter]: [unknown, unknown, Record<string, unknown>]) =>
        filter?.id === SECOND_ORDER_ID
    )
    expect(allocationLookup).toBeDefined()
    expect(allocationLookup[4]).toMatchObject({
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })
  })

  it('rejects allocation update where invoiceId is not in scope', async () => {
    const execute = commandRegistry.get('sales.payments.update')?.execute
    expect(execute).toBeInstanceOf(Function)

    const payment = buildScopedPayment()
    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
        if (filter?.id === TEST_PAYMENT_ID) return payment
        if (filter?.id === FOREIGN_INVOICE_ID) return null
        return null
      },
    )

    const { ctx } = buildCommandCtx()

    await expect(
      execute?.(
        {
          id: TEST_PAYMENT_ID,
          tenantId: TEST_TENANT_ID,
          organizationId: TEST_ORG_ID,
          allocations: [
            { orderId: TEST_ORDER_ID, invoiceId: FOREIGN_INVOICE_ID, amount: 100, currencyCode: 'USD' },
          ],
        },
        ctx as any,
      )
    ).rejects.toMatchObject({ status: 404 })

    const invoiceLookup = (findOneWithDecryption as jest.Mock).mock.calls.find(
      ([_em, _entity, filter]: [unknown, unknown, Record<string, unknown>]) =>
        filter?.id === FOREIGN_INVOICE_ID
    )
    expect(invoiceLookup).toBeDefined()
    expect(invoiceLookup[4]).toMatchObject({
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })
  })

  it.each([
    { label: 'with a new amount', input: { amount: 70 }, expectedOrderId: TEST_ORDER_ID, expectedAmount: '70' },
    { label: 'alone', input: {}, expectedOrderId: TEST_ORDER_ID, expectedAmount: '40' },
    { label: 'with a new order', input: { orderId: SECOND_ORDER_ID }, expectedOrderId: SECOND_ORDER_ID, expectedAmount: '40' },
  ])('keeps a default allocation on the payment order when allocations: [] is sent $label', async ({ input, expectedOrderId, expectedAmount }) => {
    const execute = commandRegistry.get('sales.payments.update')!.execute
    const payment = buildScopedPayment({ amount: '40', order: buildScopedOrder({ updatedAt: new Date() }) })
    const secondOrder = buildScopedOrder({ id: SECOND_ORDER_ID, updatedAt: new Date() })
    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
        if (filter?.id === TEST_PAYMENT_ID) return payment
        if (filter?.id === TEST_ORDER_ID) return payment.order
        if (filter?.id === SECOND_ORDER_ID) return secondOrder
        return null
      },
    )
    const created: Array<Record<string, unknown>> = []
    const { ctx } = buildCommandCtx({
      create: jest.fn().mockImplementation((entity: unknown, data: Record<string, unknown>) => {
        if (entity === SalesPaymentAllocation) created.push(data)
        return { ...data }
      }),
      nativeUpdate: jest.fn().mockResolvedValue(0),
    })

    await execute(
      { id: TEST_PAYMENT_ID, tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID, ...input, allocations: [] },
      ctx as Parameters<typeof execute>[1],
    )

    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({ order: { id: expectedOrderId }, invoice: null, amount: expectedAmount, currencyCode: 'USD' })
  })

  it.each([
    ['one allocation exceeds the payment', [{ orderId: TEST_ORDER_ID, amount: '1.01', currencyCode: 'USD' }]],
    ['allocations exceed the payment together', [
      { orderId: TEST_ORDER_ID, amount: '0.6', currencyCode: 'USD' },
      { orderId: TEST_ORDER_ID, amount: '0.6', currencyCode: 'USD' },
    ]],
    ['an allocation currency differs from the payment', [{ orderId: TEST_ORDER_ID, amount: '1', currencyCode: 'JPY' }]],
  ])('rejects update when %s', async (_label, allocations) => {
    const execute = commandRegistry.get('sales.payments.update')!.execute
    const payment = buildScopedPayment()
    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
        if (filter?.id === TEST_PAYMENT_ID) return payment
        if (filter?.id === TEST_ORDER_ID) return payment.order
        return null
      },
    )
    const { ctx } = buildCommandCtx()
    await expect(execute({
      id: TEST_PAYMENT_ID,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
      amount: '1',
      currencyCode: 'USD',
      allocations,
    }, ctx as any)).rejects.toMatchObject({ status: 400 })
  })

  it('accepts update allocations that exactly sum to the payment', async () => {
    const execute = commandRegistry.get('sales.payments.update')!.execute
    const payment = buildScopedPayment()
    ;(findOneWithDecryption as jest.Mock).mockImplementation(
      async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => {
        if (filter?.id === TEST_PAYMENT_ID) return payment
        if (filter?.id === TEST_ORDER_ID) return payment.order
        return null
      },
    )
    const { ctx } = buildCommandCtx({ nativeUpdate: jest.fn().mockResolvedValue(0) })
    await expect(execute({
      id: TEST_PAYMENT_ID,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
      amount: '0.3',
      currencyCode: 'USD',
      allocations: [
        { orderId: TEST_ORDER_ID, amount: '0.1', currencyCode: 'USD' },
        { orderId: TEST_ORDER_ID, amount: '0.2', currencyCode: 'USD' },
      ],
    }, ctx as any)).resolves.toBeDefined()
  })
})

describe('payment creation timestamp continuity', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(findOneWithDecryption).mockResolvedValue(null)
    jest.mocked(findWithDecryption).mockResolvedValue([])
  })

  it('captures and restores the original creation timestamp after a deleted payment is recreated', async () => {
    const { loadPaymentSnapshot, restorePaymentSnapshot } = await import('../payments')
    const createdAt = new Date('2026-01-02T03:04:05.123Z')
    const em = buildMockEm()
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      ...buildPaymentSnapshot(), createdAt, allocations: [],
    } as never)
    const snapshot = await loadPaymentSnapshot(em, TEST_PAYMENT_ID)
    expect(snapshot?.createdAt).toBe(createdAt.toISOString())
    if (!snapshot) throw new Error('[internal] payment snapshot fixture missing')
    await restorePaymentSnapshot(em, snapshot)
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: TEST_PAYMENT_ID, createdAt }))
  })

  it('continues restoring legacy snapshots without a creation timestamp', async () => {
    const { restorePaymentSnapshot } = await import('../payments')
    const em = buildMockEm()
    await restorePaymentSnapshot(em, buildPaymentSnapshot())
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: TEST_PAYMENT_ID, createdAt: expect.any(Date) }))
  })
})
