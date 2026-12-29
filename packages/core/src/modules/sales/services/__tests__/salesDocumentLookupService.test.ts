import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  SalesDocumentCreationKey,
  SalesOrder,
  SalesOrderLine,
  SalesPaymentOperationKey,
  SalesQuote,
  SalesQuoteLine,
} from '../../data/entities'
import { resolveStatusEntryIdByValue } from '../../lib/statusHelpers'
import { SALES_DOCUMENT_AMOUNT_FIELDS } from '../../lib/types'
import { createSalesDocumentLookupService } from '../salesDocumentLookupService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('../../lib/statusHelpers', () => ({
  resolveStatusEntryIdByValue: jest.fn(),
}))

const findOneMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const findManyMock = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const resolveStatusMock = resolveStatusEntryIdByValue as jest.MockedFunction<typeof resolveStatusEntryIdByValue>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ORDER_ID = '33333333-3333-4333-8333-333333333333'
const QUOTE_ID = '44444444-4444-4444-8444-444444444444'
const PAYMENT_ID = '55555555-5555-4555-8555-555555555555'
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
const em = {} as never

type Row = Record<string, unknown>

function stubReads(options: {
  headers?: (entity: unknown, where: Row) => Row | null
  lines?: Row[]
  ledger?: Row | null
  creationKey?: Row | null
}) {
  findOneMock.mockImplementation(async (_em, entity, where) => {
    if (entity === SalesPaymentOperationKey) return (options.ledger ?? null) as never
    if (entity === SalesDocumentCreationKey) return (options.creationKey ?? null) as never
    return (options.headers?.(entity, where as Row) ?? null) as never
  })
  findManyMock.mockImplementation(async () => (options.lines ?? []) as never)
}

function orderHeader(overrides: Row = {}): Row {
  const totals = Object.fromEntries(SALES_DOCUMENT_AMOUNT_FIELDS.map((field, index) => [field, `${index + 1}.50`]))
  return { id: ORDER_ID, orderNumber: 'SO-1', status: 'draft', currencyCode: 'EUR', ...totals, ...overrides }
}

function quoteHeader(): Row {
  return {
    id: QUOTE_ID,
    quoteNumber: 'SQ-1',
    status: 'open',
    currencyCode: 'USD',
    subtotalNetAmount: '10',
    subtotalGrossAmount: '12.3',
    discountTotalAmount: '0',
    taxTotalAmount: '2.3',
    grandTotalNetAmount: '10',
    grandTotalGrossAmount: '12.3',
  }
}

function allWhereClauses(): Row[] {
  return [
    ...findOneMock.mock.calls.map((call) => call[2] as Row),
    ...findManyMock.mock.calls.map((call) => call[2] as Row),
  ]
}

function allReadOptions(): Row[] {
  return [
    ...findOneMock.mock.calls.map((call) => call[3] as Row),
    ...findManyMock.mock.calls.map((call) => call[3] as Row),
  ]
}

describe('salesDocumentLookupService', () => {
  beforeEach(() => {
    findOneMock.mockReset()
    findManyMock.mockReset()
    resolveStatusMock.mockReset()
  })

  describe('scope', () => {
    const service = createSalesDocumentLookupService({ em })
    const calls: Array<[string, (params: Record<string, unknown>) => Promise<unknown>]> = [
      ['resolveOrderStatusEntryId', (params) => service.resolveOrderStatusEntryId({ ...params, value: 'draft' } as never)],
      ['findOrderByExternalReference', (params) => service.findOrderByExternalReference({ ...params, externalReference: 'ref' } as never)],
      ['findQuoteByExternalReference', (params) => service.findQuoteByExternalReference({ ...params, externalReference: 'ref' } as never)],
      ['findPaymentByOperationKey', (params) => service.findPaymentByOperationKey({ ...params, orderId: ORDER_ID, operationKey: 'key' } as never)],
    ]

    it.each(calls)('%s throws without a tenant or an organization and reads nothing', async (_name, call) => {
      await expect(call({ organizationId: ORG_ID })).rejects.toThrow('[internal]')
      await expect(call({ tenantId: TENANT_ID })).rejects.toThrow('[internal]')
      await expect(call({ tenantId: '', organizationId: ORG_ID })).rejects.toThrow('[internal]')
      await expect(call({ tenantId: TENANT_ID, organizationId: '  ' })).rejects.toThrow('[internal]')
      expect(findOneMock).not.toHaveBeenCalled()
      expect(findManyMock).not.toHaveBeenCalled()
      expect(resolveStatusMock).not.toHaveBeenCalled()
    })
  })

  describe('resolveOrderStatusEntryId', () => {
    it('resolves each supported value in the caller scope', async () => {
      resolveStatusMock.mockImplementation(async (_em, params) => `entry-${params.value}`)
      const service = createSalesDocumentLookupService({ em })
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'draft' })).resolves.toBe('entry-draft')
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'confirmed' })).resolves.toBe('entry-confirmed')
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'canceled' })).resolves.toBe('entry-canceled')
      expect(resolveStatusMock).toHaveBeenCalledWith(em, { ...scope, value: 'draft' })
    })

    it('falls back to the cancelled spelling only for canceled', async () => {
      resolveStatusMock.mockImplementation(async (_em, params) => (params.value === 'cancelled' ? 'entry-cancelled' : null))
      const service = createSalesDocumentLookupService({ em })
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'canceled' })).resolves.toBe('entry-cancelled')
      expect(resolveStatusMock.mock.calls.map((call) => call[1].value)).toEqual(['canceled', 'cancelled'])
    })

    it('does not fall back for draft or confirmed', async () => {
      resolveStatusMock.mockResolvedValue(null)
      const service = createSalesDocumentLookupService({ em })
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'draft' })).resolves.toBeNull()
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'confirmed' })).resolves.toBeNull()
      expect(resolveStatusMock.mock.calls.map((call) => call[1].value)).toEqual(['draft', 'confirmed'])
    })

    it('answers null for an unknown value without a read', async () => {
      const service = createSalesDocumentLookupService({ em })
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'shipped' } as never)).resolves.toBeNull()
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'cancelled' } as never)).resolves.toBeNull()
      expect(resolveStatusMock).not.toHaveBeenCalled()
    })
  })

  describe('documents by external reference', () => {
    it('returns the order projection with its twelve exact totals, currency and lines', async () => {
      stubReads({
        headers: (entity, where) => (entity === SalesOrder ? (where.id ? orderHeader() : { id: ORDER_ID }) : null),
        lines: [
          { id: 'line-1', metadata: { cartLineId: 'cart-line-1' } },
          { id: 'line-2', metadata: null },
          { id: 'line-3', metadata: { cartLineId: 42 } },
          { id: 'line-4', metadata: { cartLineId: '' } },
        ],
      })
      const service = createSalesDocumentLookupService({ em })

      const document = await service.findOrderByExternalReference({ ...scope, externalReference: '  checkout:s1:1  ' })

      expect(document).toEqual({
        id: ORDER_ID,
        number: 'SO-1',
        statusValue: 'draft',
        currencyCode: 'EUR',
        totals: Object.fromEntries(SALES_DOCUMENT_AMOUNT_FIELDS.map((field, index) => [field, `${index + 1}.50`])),
        lines: [
          { id: 'line-1', cartLineId: 'cart-line-1' },
          { id: 'line-2', cartLineId: null },
          { id: 'line-3', cartLineId: null },
          { id: 'line-4', cartLineId: null },
        ],
      })
      expect(Object.keys(document!.totals)).toHaveLength(12)
      const [byReference, byId] = findOneMock.mock.calls
      expect(byReference[1]).toBe(SalesOrder)
      expect(byReference[2]).toEqual({ ...scope, externalReference: 'checkout:s1:1', deletedAt: null })
      expect(byReference[3]).toMatchObject({ fields: ['id'], orderBy: { createdAt: 'desc', id: 'desc' }, disableIdentityMap: true })
      expect(byReference[4]).toEqual(scope)
      expect(byId[2]).toEqual({ id: ORDER_ID, ...scope, deletedAt: null })
      expect(byId[3]).toMatchObject({ disableIdentityMap: true })
      expect((byId[3] as { fields: string[] }).fields).not.toEqual(expect.arrayContaining(['metadata']))
      expect((byId[3] as { fields: string[] }).fields).not.toEqual(expect.arrayContaining(['totalsSnapshot']))
      expect(findManyMock).toHaveBeenCalledWith(
        em,
        SalesOrderLine,
        { order: ORDER_ID, ...scope, deletedAt: null },
        expect.objectContaining({ orderBy: { lineNumber: 'asc', id: 'asc' }, disableIdentityMap: true }),
        scope,
      )
    })

    it('returns the quote projection with its six exact totals', async () => {
      stubReads({
        headers: (entity, where) => (entity === SalesQuote ? (where.id ? quoteHeader() : { id: QUOTE_ID }) : null),
        lines: [{ id: 'quote-line-1', metadata: { cartLineId: 'cart-line-9' } }],
      })
      const service = createSalesDocumentLookupService({ em })

      const document = await service.findQuoteByExternalReference({ ...scope, externalReference: 'checkout:s1:1' })

      expect(document).toEqual({
        id: QUOTE_ID,
        number: 'SQ-1',
        statusValue: 'open',
        currencyCode: 'USD',
        totals: {
          subtotalNetAmount: '10',
          subtotalGrossAmount: '12.3',
          discountTotalAmount: '0',
          taxTotalAmount: '2.3',
          grandTotalNetAmount: '10',
          grandTotalGrossAmount: '12.3',
        },
        lines: [{ id: 'quote-line-1', cartLineId: 'cart-line-9' }],
      })
      expect(findManyMock).toHaveBeenCalledWith(
        em,
        SalesQuoteLine,
        { quote: QUOTE_ID, ...scope, deletedAt: null },
        expect.objectContaining({ disableIdentityMap: true }),
        scope,
      )
    })

    it('refuses to report a missing amount column as zero', async () => {
      stubReads({
        headers: (entity, where) => (entity === SalesOrder ? (where.id ? orderHeader({ outstandingAmount: null }) : { id: ORDER_ID }) : null),
      })
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findOrderByExternalReference({ ...scope, externalReference: 'ref' }))
        .rejects.toThrow('[internal] salesDocumentLookupService read no amount for outstandingAmount')
    })

    it('returns null when no live document matches', async () => {
      stubReads({})
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findOrderByExternalReference({ ...scope, externalReference: 'missing' })).resolves.toBeNull()
      await expect(service.findQuoteByExternalReference({ ...scope, externalReference: 'missing' })).resolves.toBeNull()
      expect(findManyMock).not.toHaveBeenCalled()
    })

    it('answers null for an empty reference without a read', async () => {
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findOrderByExternalReference({ ...scope, externalReference: '   ' })).resolves.toBeNull()
      await expect(service.findQuoteByExternalReference({ ...scope, externalReference: '' })).resolves.toBeNull()
      expect(findOneMock).not.toHaveBeenCalled()
    })
  })

  describe('findPaymentByOperationKey', () => {
    it('maps a ledger row with a payment to live and its original payment id', async () => {
      stubReads({ ledger: { paymentId: PAYMENT_ID, originalPaymentId: PAYMENT_ID } })
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findPaymentByOperationKey({ ...scope, orderId: ORDER_ID, operationKey: 'checkout:t1:payment' }))
        .resolves.toEqual({ paymentId: PAYMENT_ID, state: 'live' })
    })

    it('maps a retired ledger row to removed and keeps the original payment id', async () => {
      stubReads({ ledger: { paymentId: null, originalPaymentId: PAYMENT_ID } })
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findPaymentByOperationKey({ ...scope, orderId: ORDER_ID, operationKey: 'checkout:t1:payment' }))
        .resolves.toEqual({ paymentId: PAYMENT_ID, state: 'removed' })
    })

    it('reads the ledger with the trimmed key, in scope, outside the identity map', async () => {
      stubReads({})
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findPaymentByOperationKey({ ...scope, orderId: ORDER_ID, operationKey: '  checkout:t1:payment \n' }))
        .resolves.toBeNull()
      expect(findOneMock).toHaveBeenCalledWith(
        em,
        SalesPaymentOperationKey,
        { ...scope, orderId: ORDER_ID, operationKey: 'checkout:t1:payment' },
        { disableIdentityMap: true },
        expect.objectContaining(scope),
      )
    })

    it('answers null for a non-UUID order id or a blank key without a read', async () => {
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findPaymentByOperationKey({ ...scope, orderId: 'order-1', operationKey: 'key' })).resolves.toBeNull()
      await expect(service.findPaymentByOperationKey({ ...scope, orderId: ORDER_ID, operationKey: '   ' })).resolves.toBeNull()
      await expect(service.findPaymentByOperationKey({ ...scope, orderId: ORDER_ID, operationKey: null } as never)).resolves.toBeNull()
      expect(findOneMock).not.toHaveBeenCalled()
    })
  })

  describe('findDocumentByCreationKey', () => {
    it('returns a created order key with the order projection', async () => {
      stubReads({
        creationKey: { documentKind: 'order', documentId: ORDER_ID, state: 'created' },
        headers: (entity) => (entity === SalesOrder ? orderHeader() : null),
        lines: [{ id: 'line-1', metadata: { cartLineId: 'cart-line-1' } }],
      })
      const service = createSalesDocumentLookupService({ em })
      const result = await service.findDocumentByCreationKey({ ...scope, creationKey: '  checkout:attempt-1  ' })
      expect(result).toMatchObject({
        documentKind: 'order',
        state: 'created',
        document: { id: ORDER_ID, number: 'SO-1', currencyCode: 'EUR', lines: [{ id: 'line-1', cartLineId: 'cart-line-1' }] },
      })
      expect(findOneMock).toHaveBeenCalledWith(
        em,
        SalesDocumentCreationKey,
        { ...scope, creationKey: 'checkout:attempt-1' },
        { disableIdentityMap: true },
        scope,
      )
    })

    it('returns a created quote key with the quote projection', async () => {
      stubReads({
        creationKey: { documentKind: 'quote', documentId: QUOTE_ID, state: 'created' },
        headers: (entity) => (entity === SalesQuote ? quoteHeader() : null),
      })
      const service = createSalesDocumentLookupService({ em })
      const result = await service.findDocumentByCreationKey({ ...scope, creationKey: 'checkout:attempt-1' })
      expect(result).toMatchObject({ documentKind: 'quote', state: 'created', document: { id: QUOTE_ID, number: 'SQ-1' } })
    })

    it.each(['removed', 'retired'] as const)('returns a %s key with no document and no document read', async (state) => {
      stubReads({ creationKey: { documentKind: 'order', documentId: state === 'removed' ? ORDER_ID : null, state } })
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findDocumentByCreationKey({ ...scope, creationKey: 'k' })).resolves.toEqual({
        documentKind: 'order',
        state,
        document: null,
      })
      expect(findOneMock).toHaveBeenCalledTimes(1)
    })

    it('returns document null for a created key whose document cannot be loaded', async () => {
      stubReads({ creationKey: { documentKind: 'order', documentId: ORDER_ID, state: 'created' } })
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findDocumentByCreationKey({ ...scope, creationKey: 'k' })).resolves.toEqual({
        documentKind: 'order',
        state: 'created',
        document: null,
      })
    })

    it('answers null for a key that was never recorded', async () => {
      stubReads({})
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findDocumentByCreationKey({ ...scope, creationKey: 'k' })).resolves.toBeNull()
    })

    it('answers null for a blank key without a read and requires the scope', async () => {
      const service = createSalesDocumentLookupService({ em })
      await expect(service.findDocumentByCreationKey({ ...scope, creationKey: '   ' })).resolves.toBeNull()
      await expect(service.findDocumentByCreationKey({ ...scope, creationKey: null } as never)).resolves.toBeNull()
      expect(findOneMock).not.toHaveBeenCalled()
      await expect(service.findDocumentByCreationKey({ tenantId: TENANT_ID, organizationId: '', creationKey: 'k' })).rejects.toThrow('[internal]')
    })
  })

  it('scopes every entity read by tenant and organization and bypasses the identity map', async () => {
    stubReads({
      headers: (entity, where) => {
        if (entity === SalesOrder) return where.id ? orderHeader() : { id: ORDER_ID }
        if (entity === SalesQuote) return where.id ? quoteHeader() : { id: QUOTE_ID }
        return null
      },
      lines: [{ id: 'line-1', metadata: null }],
      ledger: { paymentId: PAYMENT_ID, originalPaymentId: PAYMENT_ID },
      creationKey: { documentKind: 'order', documentId: ORDER_ID, state: 'created' },
    })
    const service = createSalesDocumentLookupService({ em })
    await service.findOrderByExternalReference({ ...scope, externalReference: 'ref' })
    await service.findQuoteByExternalReference({ ...scope, externalReference: 'ref' })
    await service.findPaymentByOperationKey({ ...scope, orderId: ORDER_ID, operationKey: 'key' })
    await service.findDocumentByCreationKey({ ...scope, creationKey: 'key' })

    const clauses = allWhereClauses()
    expect(clauses).toHaveLength(10)
    for (const clause of clauses) expect(clause).toMatchObject(scope)
    for (const options of allReadOptions()) expect(options).toMatchObject({ disableIdentityMap: true })
  })
})
