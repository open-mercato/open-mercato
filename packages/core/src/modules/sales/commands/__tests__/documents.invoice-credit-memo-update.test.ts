/** @jest-environment node */

import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer, InjectionMode } from 'awilix'
import type { z } from 'zod'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import {
  creditMemoUpdateSchema,
  invoiceUpdateSchema,
} from '../../data/validators'
import { SalesCreditMemo, SalesInvoice } from '../../data/entities'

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
    invalidateCrudCache: jest.fn(async () => undefined),
  }
})

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/custom-fields')
  return { ...actual, loadCustomFieldValues: jest.fn(async () => ({})) }
})

const lockSalesDocumentRowMock = jest.fn(async (..._args: unknown[]) => true)

jest.mock('../shared', () => {
  const actual = jest.requireActual('../shared')
  return {
    ...actual,
    lockSalesDocumentRow: (...args: unknown[]) => lockSalesDocumentRowMock(...args),
  }
})

const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const INVOICE_ID = '33333333-3333-4333-8333-333333333333'
const CREDIT_MEMO_ID = '44444444-4444-4444-8444-444444444444'

type InvoiceUpdateInput = z.infer<typeof invoiceUpdateSchema>
type CreditMemoUpdateInput = z.infer<typeof creditMemoUpdateSchema>

type InvoiceUpdateResult = { invoiceId: string }
type CreditMemoUpdateResult = { creditMemoId: string }

const invoiceHeaderKeys = [
  'invoiceNumber',
  'statusEntryId',
  'status',
  'issueDate',
  'dueDate',
  'currencyCode',
  'subtotalNetAmount',
  'subtotalGrossAmount',
  'discountTotalAmount',
  'taxTotalAmount',
  'grandTotalNetAmount',
  'grandTotalGrossAmount',
  'paidTotalAmount',
  'outstandingAmount',
  'metadata',
] as const

const creditMemoHeaderKeys = [
  'creditMemoNumber',
  'statusEntryId',
  'status',
  'reason',
  'issueDate',
  'currencyCode',
  'subtotalNetAmount',
  'subtotalGrossAmount',
  'taxTotalAmount',
  'grandTotalNetAmount',
  'grandTotalGrossAmount',
  'metadata',
] as const

function makeInvoice(): SalesInvoice {
  return Object.assign(new SalesInvoice(), {
    id: INVOICE_ID,
    organizationId: ORGANIZATION_ID,
    tenantId: TENANT_ID,
    invoiceNumber: 'INV-OLD',
    statusEntryId: null,
    status: null,
    issueDate: new Date('2026-07-01T00:00:00.000Z'),
    dueDate: new Date('2026-07-31T00:00:00.000Z'),
    currencyCode: 'USD',
    subtotalNetAmount: '100',
    subtotalGrossAmount: '123',
    discountTotalAmount: '5',
    taxTotalAmount: '23',
    grandTotalNetAmount: '95',
    grandTotalGrossAmount: '118',
    paidTotalAmount: '40',
    outstandingAmount: '78',
    metadata: { source: 'stored' },
    deletedAt: null,
  })
}

function makeCreditMemo(): SalesCreditMemo {
  return Object.assign(new SalesCreditMemo(), {
    id: CREDIT_MEMO_ID,
    organizationId: ORGANIZATION_ID,
    tenantId: TENANT_ID,
    creditMemoNumber: 'CM-OLD',
    statusEntryId: null,
    status: null,
    reason: 'Stored reason',
    issueDate: new Date('2026-07-02T00:00:00.000Z'),
    currencyCode: 'EUR',
    subtotalNetAmount: '50',
    subtotalGrossAmount: '61.5',
    taxTotalAmount: '11.5',
    grandTotalNetAmount: '50',
    grandTotalGrossAmount: '61.5',
    metadata: { source: 'stored' },
    deletedAt: null,
  })
}

function makeHarness(entity: SalesInvoice | SalesCreditMemo) {
  const findOneOrFail = jest.fn(async () => entity)
  // The invoice update reads under a row lock inside a transaction.
  const findOne = jest.fn(async () => entity)
  const flush = jest.fn(async () => undefined)
  const entityManager = {
    findOneOrFail,
    findOne,
    find: jest.fn(async () => []),
    flush,
    clear: jest.fn(),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    fork: jest.fn(),
  }
  entityManager.fork.mockReturnValue(entityManager)

  const markOrmEntityChange = jest.fn((_change: unknown) => undefined)
  const userHasAllFeatures = jest.fn(async () => true)
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue(entityManager as unknown as EntityManager),
    dataEngine: asValue({ markOrmEntityChange }),
    rbacService: asValue({ userHasAllFeatures }),
  })

  const ctx: CommandRuntimeContext = {
    container,
    auth: {
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
      sub: 'user-1',
    },
    selectedOrganizationId: ORGANIZATION_ID,
    organizationScope: null,
    organizationIds: [ORGANIZATION_ID],
  }

  return {
    ctx,
    container,
    entityManager,
    findOneOrFail,
    findOne,
    flush,
    markOrmEntityChange,
    userHasAllFeatures,
  }
}

function expectNoDiffObjects(
  entity: SalesInvoice | SalesCreditMemo,
  keys: readonly string[],
): void {
  const values = entity as unknown as Record<string, unknown>
  const receivedDiffObject = keys.some((key) => {
    const value = values[key]
    return value !== null
      && typeof value === 'object'
      && 'from' in value
      && 'to' in value
  })

  expect(receivedDiffObject).toBe(false)
}

function buildInvoiceSnapshot(
  overrides: Partial<ReturnType<typeof buildInvoiceSnapshot>['invoice']> = {},
) {
  return {
    invoice: {
      id: INVOICE_ID,
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      invoiceNumber: 'INV-BEFORE',
      orderId: null,
      statusEntryId: null,
      status: null,
      issueDate: null,
      dueDate: null,
      currencyCode: 'USD',
      subtotalNetAmount: '100',
      subtotalGrossAmount: '123',
      discountTotalAmount: '5',
      taxTotalAmount: '23',
      grandTotalNetAmount: '95',
      grandTotalGrossAmount: '118',
      paidTotalAmount: '40',
      outstandingAmount: '78',
      metadata: null,
      customFieldSetId: null,
      customFields: null,
      ...overrides,
    },
    lines: [],
  }
}

function buildCreditMemoSnapshot(
  overrides: Partial<ReturnType<typeof buildCreditMemoSnapshot>['creditMemo']> = {},
) {
  return {
    creditMemo: {
      id: CREDIT_MEMO_ID,
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      creditMemoNumber: 'CM-BEFORE',
      orderId: null,
      invoiceId: null,
      statusEntryId: null,
      status: null,
      reason: 'Before reason',
      issueDate: null,
      currencyCode: 'EUR',
      subtotalNetAmount: '50',
      subtotalGrossAmount: '61.5',
      taxTotalAmount: '11.5',
      grandTotalNetAmount: '50',
      grandTotalGrossAmount: '61.5',
      metadata: null,
      customFieldSetId: null,
      customFields: null,
      ...overrides,
    },
    lines: [],
  }
}

function getInvoiceUpdateHandler() {
  const handler = commandRegistry.get<InvoiceUpdateInput, InvoiceUpdateResult>(
    'sales.invoices.update',
  )
  if (!handler) throw new Error('[internal] sales.invoices.update was not registered')
  return handler
}

function getCreditMemoUpdateHandler() {
  const handler = commandRegistry.get<CreditMemoUpdateInput, CreditMemoUpdateResult>(
    'sales.credit_memos.update',
  )
  if (!handler) throw new Error('[internal] sales.credit_memos.update was not registered')
  return handler
}

describe('invoice and credit memo header updates', () => {
  const invalidateMock = jest.mocked(invalidateCrudCache)

  beforeAll(async () => {
    commandRegistry.clear()
    await import('../documents')
  })

  afterEach(() => {
    invalidateMock.mockClear()
  })

  it.each([
    { numberField: 'invoiceNumber', makeEntity: makeInvoice, getHandler: getInvoiceUpdateHandler },
    { numberField: 'creditMemoNumber', makeEntity: makeCreditMemo, getHandler: getCreditMemoUpdateHandler },
  ] as const)('checks permission only when changing $numberField', async ({ numberField, makeEntity, getHandler }) => {
    const entity = makeEntity()
    const { ctx, flush, userHasAllFeatures } = makeHarness(entity)
    userHasAllFeatures.mockResolvedValue(false)
    const handler = getHandler()
    const input = { id: entity.id, organizationId: ORGANIZATION_ID, tenantId: TENANT_ID }
    const existingNumber = 'invoiceNumber' in entity ? entity.invoiceNumber : entity.creditMemoNumber
    const existingCurrency = entity.currencyCode

    await expect(handler.execute({ ...input, [numberField]: 'MANUAL-1', currencyCode: 'PLN' }, ctx))
      .rejects.toMatchObject({ status: 403 })
    expect(entity).toMatchObject({ [numberField]: existingNumber, currencyCode: existingCurrency })
    expect(flush).not.toHaveBeenCalled()

    userHasAllFeatures.mockClear()
    await handler.execute({ ...input, [numberField]: existingNumber, currencyCode: 'PLN' }, ctx)
    expect(entity).toMatchObject({ [numberField]: existingNumber, currencyCode: 'PLN' })
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('sales.invoices.update assigns scalar values, normalizes numbers, and preserves omitted fields', async () => {
    const invoice = makeInvoice()
    const originalDueDate = invoice.dueDate
    const originalDiscount = invoice.discountTotalAmount
    const { ctx, container, entityManager, findOne, markOrmEntityChange } = makeHarness(invoice)
    const handler = getInvoiceUpdateHandler()
    const issueDate = new Date('2026-08-10T00:00:00.000Z')

    const result = await handler.execute({
      id: INVOICE_ID,
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      invoiceNumber: 'INV-UPDATED',
      issueDate,
      currencyCode: 'PLN',
      subtotalNetAmount: 125.5,
      taxTotalAmount: 28.865,
      grandTotalGrossAmount: 154.365,
      metadata: { source: 'updated' },
    }, ctx)

    expect(handler.id).toBe('sales.invoices.update')
    expect(result).toStrictEqual({ invoiceId: INVOICE_ID })
    expect(findOne).toHaveBeenCalledWith(
      SalesInvoice,
      {
        id: INVOICE_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
        deletedAt: null,
      },
      {},
    )
    expect(lockSalesDocumentRowMock).toHaveBeenCalledWith(
      entityManager,
      'sales_invoices',
      INVOICE_ID,
      { organizationId: ORGANIZATION_ID, tenantId: TENANT_ID },
    )
    expect(entityManager.begin).toHaveBeenCalledTimes(1)
    expect(entityManager.commit).toHaveBeenCalledTimes(1)
    // The header is flushed inside the transaction, before it commits.
    expect(entityManager.flush).toHaveBeenCalled()
    expect(entityManager.flush.mock.invocationCallOrder[0]).toBeLessThan(
      entityManager.commit.mock.invocationCallOrder[0],
    )
    expect(invoice).toMatchObject({
      invoiceNumber: 'INV-UPDATED',
      issueDate,
      dueDate: originalDueDate,
      currencyCode: 'PLN',
      subtotalNetAmount: '125.5',
      subtotalGrossAmount: '123',
      discountTotalAmount: originalDiscount,
      taxTotalAmount: '28.865',
      grandTotalGrossAmount: '154.365',
      paidTotalAmount: '40',
      outstandingAmount: '78',
      metadata: { source: 'updated' },
    })
    expectNoDiffObjects(invoice, invoiceHeaderKeys)
    expect(markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'updated',
      entity: invoice,
      identifiers: {
        id: INVOICE_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
      },
      events: expect.objectContaining({}),
      indexer: expect.objectContaining({ entityType: expect.stringContaining('invoice') }),
    }))
    expect(invalidateMock).toHaveBeenCalledWith(
      container,
      'sales.invoice',
      {
        id: INVOICE_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
      },
      TENANT_ID,
      'updated',
    )
  })

  it('sales.invoices.update builds audit changes from snapshots without duplicate undo graphs', async () => {
    const invoice = makeInvoice()
    const { ctx } = makeHarness(invoice)
    const handler = getInvoiceUpdateHandler()
    const before = buildInvoiceSnapshot()
    const after = buildInvoiceSnapshot({
      invoiceNumber: 'INV-AFTER',
      subtotalNetAmount: '125.5',
    })

    const metadata = await handler.buildLog?.({
      input: {
        id: INVOICE_ID,
        invoiceNumber: 'INPUT-MUST-NOT-DRIVE-THE-DIFF',
        subtotalNetAmount: 999,
      },
      result: { invoiceId: INVOICE_ID },
      ctx,
      snapshots: { before, after },
    })

    expect(metadata?.snapshotBefore).toBe(before)
    expect(metadata?.snapshotAfter).toBe(after)
    expect(metadata?.changes).toStrictEqual({
      invoiceNumber: { from: 'INV-BEFORE', to: 'INV-AFTER' },
      subtotalNetAmount: { from: '100', to: '125.5' },
    })
    expect(metadata?.snapshotBefore).toBe(before)
    expect(metadata?.snapshotAfter).toBe(after)
    expect(metadata?.payload).toBeUndefined()
  })

  it('sales.invoices.update omits equal-valued dates and metadata from audit changes', async () => {
    const invoice = makeInvoice()
    const { ctx } = makeHarness(invoice)
    const handler = getInvoiceUpdateHandler()
    const beforeMetadata = { source: 'stored', nested: { first: 1, second: 2 } }
    const afterMetadata = { nested: { second: 2, first: 1 }, source: 'stored' }
    const before = buildInvoiceSnapshot({
      issueDate: new Date('2026-08-10T00:00:00.000Z'),
      dueDate: new Date('2026-08-31T00:00:00.000Z'),
      metadata: beforeMetadata,
    })
    const after = buildInvoiceSnapshot({
      issueDate: new Date('2026-08-10T00:00:00.000Z'),
      dueDate: new Date('2026-08-31T00:00:00.000Z'),
      metadata: afterMetadata,
    })

    expect(after.invoice.issueDate).not.toBe(before.invoice.issueDate)
    expect(after.invoice.dueDate).not.toBe(before.invoice.dueDate)
    expect(after.invoice.metadata).not.toBe(before.invoice.metadata)

    const metadata = await handler.buildLog?.({
      input: {
        id: INVOICE_ID,
        issueDate: new Date('2026-08-10T00:00:00.000Z'),
        dueDate: new Date('2026-08-31T00:00:00.000Z'),
        metadata: { source: 'stored', nested: { first: 1, second: 2 } },
      },
      result: { invoiceId: INVOICE_ID },
      ctx,
      snapshots: { before, after },
    })

    expect(metadata?.changes).toBeNull()
    expect(metadata?.snapshotBefore).toBe(before)
    expect(metadata?.snapshotAfter).toBe(after)
    expect(metadata?.payload).toBeUndefined()
  })

  it('sales.credit_memos.update assigns scalar values, normalizes numbers, and preserves omitted fields', async () => {
    const creditMemo = makeCreditMemo()
    const originalIssueDate = creditMemo.issueDate
    const originalMetadata = creditMemo.metadata
    const { ctx, container, entityManager, flush, markOrmEntityChange } = makeHarness(creditMemo)
    const handler = getCreditMemoUpdateHandler()

    const result = await handler.execute({
      id: CREDIT_MEMO_ID,
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      creditMemoNumber: 'CM-UPDATED',
      reason: 'Corrected amount',
      currencyCode: 'PLN',
      subtotalGrossAmount: 75.25,
      taxTotalAmount: 14.07,
      grandTotalNetAmount: 61.18,
    }, ctx)

    expect(handler.id).toBe('sales.credit_memos.update')
    expect(result).toStrictEqual({ creditMemoId: CREDIT_MEMO_ID })
    const where = {
      id: CREDIT_MEMO_ID,
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      deletedAt: null,
    }
    expect(entityManager.findOne).toHaveBeenNthCalledWith(1, SalesCreditMemo, where, {
      lockMode: LockMode.PESSIMISTIC_WRITE,
      refresh: true,
    })
    expect(entityManager.findOne).toHaveBeenNthCalledWith(2, SalesCreditMemo, where, { refresh: true })
    expect(creditMemo).toMatchObject({
      creditMemoNumber: 'CM-UPDATED',
      reason: 'Corrected amount',
      issueDate: originalIssueDate,
      currencyCode: 'PLN',
      subtotalNetAmount: '50',
      subtotalGrossAmount: '75.25',
      taxTotalAmount: '14.07',
      grandTotalNetAmount: '61.18',
      grandTotalGrossAmount: '61.5',
      metadata: originalMetadata,
    })
    expectNoDiffObjects(creditMemo, creditMemoHeaderKeys)
    expect(flush).toHaveBeenCalledTimes(2)
    const [lock, refresh] = entityManager.findOne.mock.invocationCallOrder
    const [writeFlush, snapshotFlush] = flush.mock.invocationCallOrder
    expect(entityManager.begin.mock.invocationCallOrder[0]).toBeLessThan(lock)
    expect(lock).toBeLessThan(writeFlush)
    expect(writeFlush).toBeLessThan(refresh)
    expect(refresh).toBeLessThan(snapshotFlush)
    expect(snapshotFlush).toBeLessThan(entityManager.commit.mock.invocationCallOrder[0])
    expect(entityManager.commit.mock.invocationCallOrder[0]).toBeLessThan(markOrmEntityChange.mock.invocationCallOrder[0])
    expect(markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'updated',
      entity: creditMemo,
      identifiers: {
        id: CREDIT_MEMO_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
      },
      events: expect.objectContaining({}),
      indexer: expect.objectContaining({ entityType: expect.stringContaining('credit_memo') }),
    }))
    expect(invalidateMock).toHaveBeenCalledWith(
      container,
      'sales.credit_memo',
      {
        id: CREDIT_MEMO_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
      },
      TENANT_ID,
      'updated',
    )
  })

  it('sales.credit_memos.update builds audit changes from snapshots without duplicate undo graphs', async () => {
    const creditMemo = makeCreditMemo()
    const { ctx } = makeHarness(creditMemo)
    const handler = getCreditMemoUpdateHandler()
    const before = buildCreditMemoSnapshot()
    const after = buildCreditMemoSnapshot({
      reason: 'After reason',
      grandTotalGrossAmount: '75.25',
    })

    const metadata = await handler.buildLog?.({
      input: {
        id: CREDIT_MEMO_ID,
        reason: 'INPUT-MUST-NOT-DRIVE-THE-DIFF',
        grandTotalGrossAmount: 999,
      },
      result: { creditMemoId: CREDIT_MEMO_ID },
      ctx,
      snapshots: { before, after },
    })

    expect(metadata?.snapshotBefore).toBe(before)
    expect(metadata?.snapshotAfter).toBe(after)
    expect(metadata?.changes).toStrictEqual({
      reason: { from: 'Before reason', to: 'After reason' },
      grandTotalGrossAmount: { from: '61.5', to: '75.25' },
    })
    expect(metadata?.snapshotBefore).toBe(before)
    expect(metadata?.snapshotAfter).toBe(after)
    expect(metadata?.payload).toBeUndefined()
  })

  it('sales.credit_memos.update omits equal-valued dates and metadata from audit changes', async () => {
    const creditMemo = makeCreditMemo()
    const { ctx } = makeHarness(creditMemo)
    const handler = getCreditMemoUpdateHandler()
    const beforeMetadata = { source: 'stored', nested: { first: 1, second: 2 } }
    const afterMetadata = { nested: { second: 2, first: 1 }, source: 'stored' }
    const before = buildCreditMemoSnapshot({
      issueDate: new Date('2026-08-10T00:00:00.000Z'),
      metadata: beforeMetadata,
    })
    const after = buildCreditMemoSnapshot({
      issueDate: new Date('2026-08-10T00:00:00.000Z'),
      metadata: afterMetadata,
    })

    expect(after.creditMemo.issueDate).not.toBe(before.creditMemo.issueDate)
    expect(after.creditMemo.metadata).not.toBe(before.creditMemo.metadata)

    const metadata = await handler.buildLog?.({
      input: {
        id: CREDIT_MEMO_ID,
        issueDate: new Date('2026-08-10T00:00:00.000Z'),
        metadata: { source: 'stored', nested: { first: 1, second: 2 } },
      },
      result: { creditMemoId: CREDIT_MEMO_ID },
      ctx,
      snapshots: { before, after },
    })

    expect(metadata?.changes).toBeNull()
    expect(metadata?.snapshotBefore).toBe(before)
    expect(metadata?.snapshotAfter).toBe(after)
    expect(metadata?.payload).toBeUndefined()
  })
})
