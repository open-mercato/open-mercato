/** @jest-environment node */

/**
 * Invoice write path for imported invoices (#7336,
 * `.ai/specs/2026-11-06-sales-invoice-import-write-path.md`).
 *
 * Covers custom fields on create and update, the row-locked phased update, line
 * replacement, and the stale-checked undo of create and update. The database is
 * replaced by a small in-memory EntityManager fake that keeps one invoice, its
 * lines and its custom-field values, and rolls them back when a transaction
 * fails, so atomicity is observable.
 */

import { LockMode } from '@mikro-orm/core'
import { asValue, createContainer, InjectionMode } from 'awilix'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { sanitizeRichTextHtml } from '@open-mercato/shared/lib/html/sanitizeRichText'
import { E } from '#generated/entities.ids.generated'
import {
  SalesCreditMemo,
  SalesInvoice,
  SalesInvoiceLine,
  SalesNote,
  SalesOrderLine,
  SalesPaymentAllocation,
  SalesRecurringPeriod,
} from '../../data/entities'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { CatalogService } from '@open-mercato/core/modules/catalog/data/entities'
import { invoiceUpdateInputSchema } from '../../data/validators'
import { INVOICE_LINES_HELD_BY_PAYMENT_CODE } from '../shared'
import { withExactInvoiceInput } from '../../lib/exactAmountFields'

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
  return { ...actual, invalidateCrudCache: jest.fn(async () => undefined) }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(
    (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) =>
      em.findOne(entity, where, options),
  ),
  findWithDecryption: jest.fn(
    (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) =>
      em.find(entity, where, options),
  ),
}))

const lockMock = jest.fn(async (..._args: unknown[]) => true)

jest.mock('../shared', () => {
  const actual = jest.requireActual('../shared')
  return { ...actual, lockSalesDocumentRow: (...args: unknown[]) => lockMock(...args) }
})

type CustomFieldStore = Map<string, Record<string, unknown>>
const customFieldStore: CustomFieldStore = new Map()
let failNextCustomFieldWrite = false
const setRecordCustomFieldsMock = jest.fn(
  async (_em: unknown, options: { recordId: string; values: Record<string, unknown> }) => {
    if (failNextCustomFieldWrite) {
      failNextCustomFieldWrite = false
      throw new Error('custom field value cannot be stored')
    }
    const current = { ...(customFieldStore.get(options.recordId) ?? {}) }
    for (const [key, value] of Object.entries(options.values)) current[key] = value
    customFieldStore.set(options.recordId, current)
  },
)

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/entities/lib/helpers')
  return {
    ...actual,
    setRecordCustomFields: (...args: unknown[]) =>
      setRecordCustomFieldsMock(...(args as Parameters<typeof setRecordCustomFieldsMock>)),
  }
})

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/custom-fields')
  return {
    ...actual,
    loadCustomFieldValues: jest.fn(async ({ recordIds }: { recordIds: string[] }) => {
      const out: Record<string, Record<string, unknown>> = {}
      for (const id of recordIds) {
        const stored = customFieldStore.get(id)
        if (!stored) continue
        out[id] = Object.fromEntries(Object.entries(stored).map(([key, value]) => [`cf_${key}`, value]))
      }
      return out
    }),
  }
})

const sanitizeMock = jest.fn(async (_em: unknown, opts: { values: Record<string, unknown> }) =>
  Object.fromEntries(
    Object.entries(opts.values).map(([key, value]) => [
      key,
      typeof value === 'string' ? sanitizeRichTextHtml(value) : value,
    ]),
  ),
)

jest.mock('@open-mercato/core/modules/entities/lib/htmlRichTextSanitizer', () => ({
  sanitizeCustomFieldHtmlRichTextValuesServer: (...args: unknown[]) =>
    sanitizeMock(...(args as Parameters<typeof sanitizeMock>)),
}))

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ORG_ID = '55555555-5555-4555-8555-555555555555'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const INVOICE_ID = '33333333-3333-4333-8333-333333333333'
const LINE_ID = '44444444-4444-4444-8444-444444444444'
const ORDER_LINE_ID = '66666666-6666-4666-8666-666666666666'
const FOREIGN_ORDER_LINE_ID = '77777777-7777-4777-8777-777777777777'
const SOFT_DELETED_ORDER_LINE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const GONE_ORDER_LINE_ID = '99999999-9999-4999-8999-999999999999'
const SERVICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ARCHIVED_SERVICE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const FOREIGN_SERVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

type Row = Record<string, unknown>

type FakeState = {
  invoice: SalesInvoice | null
  lines: Row[]
  dependants: { allocations: number; creditMemos: number; notes: number }
}

const orderLines: Row[] = [
  { id: ORDER_LINE_ID, organizationId: ORG_ID, tenantId: TENANT_ID, deletedAt: null },
  { id: FOREIGN_ORDER_LINE_ID, organizationId: OTHER_ORG_ID, tenantId: TENANT_ID, deletedAt: null },
  {
    id: SOFT_DELETED_ORDER_LINE_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    deletedAt: new Date('2026-11-02T00:00:00.000Z'),
  },
]

const services: Row[] = [
  { id: SERVICE_ID, organizationId: ORG_ID, tenantId: TENANT_ID, deletedAt: null },
  {
    id: ARCHIVED_SERVICE_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    deletedAt: new Date('2026-11-02T00:00:00.000Z'),
  },
  { id: FOREIGN_SERVICE_ID, organizationId: OTHER_ORG_ID, tenantId: TENANT_ID, deletedAt: null },
]

function makeInvoice(overrides: Partial<SalesInvoice> = {}): SalesInvoice {
  return Object.assign(new SalesInvoice(), {
    id: INVOICE_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    invoiceNumber: 'INV-1',
    orderId: null,
    statusEntryId: null,
    status: null,
    issueDate: new Date('2026-11-01T00:00:00.000Z'),
    dueDate: null,
    currencyCode: 'EUR',
    subtotalNetAmount: '100',
    subtotalGrossAmount: '123',
    discountTotalAmount: '0',
    taxTotalAmount: '23',
    grandTotalNetAmount: '100',
    grandTotalGrossAmount: '123',
    paidTotalAmount: '0',
    outstandingAmount: '123',
    metadata: null,
    customFieldSetId: null,
    deletedAt: null,
    ...overrides,
  })
}

function makeLine(overrides: Row = {}): Row {
  return {
    id: LINE_ID,
    invoice: INVOICE_ID,
    orderLine: null,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    lineNumber: 1,
    kind: 'product',
    serviceId: null,
    name: 'Widget',
    sku: null,
    description: null,
    quantity: '1',
    quantityUnit: null,
    normalizedQuantity: '1',
    normalizedUnit: null,
    uomSnapshot: null,
    currencyCode: 'EUR',
    unitPriceNet: '100',
    unitPriceGross: '123',
    discountAmount: '0',
    discountPercent: '0',
    taxRate: '23',
    taxAmount: '23',
    totalNetAmount: '100',
    totalGrossAmount: '123',
    metadata: null,
    ...overrides,
  }
}

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'invoice') {
      const toId = (ref: unknown) => (typeof ref === 'string' ? ref : (ref as { id?: string } | undefined)?.id)
      return toId(row.invoice) === toId(value)
    }
    return row[key] === value
  })
}

function makeFakeEm(state: FakeState) {
  let pending: Row[] = []
  let savepoint: { invoice: Row | null; invoiceRef: SalesInvoice | null; lines: Row[]; cf: CustomFieldStore } | null = null
  const calls = { lineDeletes: 0, invoiceDeletes: 0, commits: 0, rollbacks: 0 }

  const em = {
    calls,
    fork: () => em,
    begin: jest.fn(async () => {
      savepoint = {
        invoice: state.invoice ? { ...state.invoice } : null,
        invoiceRef: state.invoice,
        lines: state.lines.map((line) => ({ ...line })),
        cf: new Map(Array.from(customFieldStore.entries()).map(([id, values]) => [id, { ...values }])),
      }
    }),
    commit: jest.fn(async () => {
      calls.commits += 1
      savepoint = null
    }),
    rollback: jest.fn(async () => {
      calls.rollbacks += 1
      if (!savepoint) return
      state.invoice = savepoint.invoiceRef
      if (state.invoice && savepoint.invoice) Object.assign(state.invoice, savepoint.invoice)
      state.lines = savepoint.lines
      customFieldStore.clear()
      for (const [id, values] of savepoint.cf) customFieldStore.set(id, values)
      pending = []
      savepoint = null
    }),
    transactional: async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => {
      await em.begin()
      try {
        const result = await cb(em)
        await em.commit()
        return result
      } catch (err) {
        await em.rollback()
        throw err
      }
    },
    findOne: jest.fn(async (entity: unknown, where: Row) => {
      if (entity !== SalesInvoice || !state.invoice) return null
      const invoice = state.invoice as unknown as Row
      const filter = { ...where }
      if (filter.deletedAt === null && invoice.deletedAt) return null
      delete filter.deletedAt
      return matchesWhere(invoice, filter) ? state.invoice : null
    }),
    find: jest.fn(async (entity: unknown, where: Row) => {
      if (entity === SalesOrderLine) {
        const ids = (where.id as { $in: string[] }).$in
        return orderLines.filter(
          (row) =>
            ids.includes(row.id as string) &&
            row.organizationId === where.organizationId &&
            row.tenantId === where.tenantId,
        )
      }
      if (entity === CatalogService) {
        const ids = (where.id as { $in: string[] }).$in
        return services.filter(
          (row) =>
            ids.includes(row.id as string) &&
            row.organizationId === where.organizationId &&
            row.tenantId === where.tenantId &&
            (where.deletedAt !== null || row.deletedAt === null),
        )
      }
      if (entity !== SalesInvoiceLine) return []
      return state.lines.filter((line) => matchesWhere(line, where))
    }),
    count: jest.fn(async (entity: unknown, where: Row = {}) => {
      if (entity === SalesOrderLine) {
        const ids = (where.id as { $in: string[] }).$in
        return orderLines.filter(
          (row) =>
            ids.includes(row.id as string) &&
            row.organizationId === where.organizationId &&
            row.tenantId === where.tenantId &&
            row.deletedAt === null,
        ).length
      }
      if (entity === SalesPaymentAllocation) return state.dependants.allocations
      if (entity === SalesCreditMemo) return state.dependants.creditMemos
      if (entity === SalesNote) return state.dependants.notes
      return 0
    }),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    create: jest.fn((entity: unknown, data: Row) => {
      if (entity === SalesInvoice) return Object.assign(new SalesInvoice(), data)
      return { __entity: entity, ...data }
    }),
    persist: jest.fn((entity: Row) => {
      if (entity instanceof SalesInvoice) {
        state.invoice = entity
        return
      }
      pending.push(entity)
    }),
    nativeDelete: jest.fn(async (entity: unknown, where: Row) => {
      if (entity === SalesInvoiceLine) {
        calls.lineDeletes += 1
        state.lines = state.lines.filter((line) => !matchesWhere(line, { invoice: where.invoice }))
      }
      if (entity === SalesInvoice) {
        calls.invoiceDeletes += 1
        state.invoice = null
      }
      if (entity === CustomFieldValue && typeof where.recordId === 'string') {
        customFieldStore.delete(where.recordId)
      }
      return 1
    }),
    flush: jest.fn(async () => {
      for (const entity of pending) {
        const { __entity: _ignored, ...row } = entity
        state.lines.push(row)
      }
      pending = []
    }),
    clear: jest.fn(),
  }
  return em
}

function makeCtx(em: unknown, overrides: Partial<CommandRuntimeContext> = {}) {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  const markOrmEntityChange = jest.fn()
  const userHasAllFeatures = jest.fn(async () => true)
  container.register({
    em: asValue(em),
    dataEngine: asValue({ markOrmEntityChange }),
    salesDocumentNumberGenerator: asValue({ generate: async () => ({ number: 'INV-GEN' }) }),
    rbacService: asValue({ userHasAllFeatures }),
  })
  const ctx: CommandRuntimeContext = {
    container,
    auth: { tenantId: TENANT_ID, orgId: ORG_ID, sub: 'user-1' },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: [ORG_ID],
    ...overrides,
  }
  return { ctx, markOrmEntityChange, userHasAllFeatures }
}

function handler<TInput = Row, TResult = { invoiceId: string }>(id: string): CommandHandler<TInput, TResult> {
  const found = commandRegistry.get<TInput, TResult>(id)
  if (!found) throw new Error(`[internal] ${id} was not registered`)
  return found
}

/** Runs update the way the command bus does: execute, captureAfter, buildLog. */
async function runUpdate(input: Row, ctx: CommandRuntimeContext) {
  const update = handler('sales.invoices.update')
  const prepared = (await update.prepare?.(input as never, ctx)) ?? {}
  const result = await update.execute(input as never, ctx)
  const after = await update.captureAfter?.(input as never, result, ctx)
  const log = await update.buildLog?.({
    input: input as never,
    result,
    ctx,
    snapshots: { before: (prepared as Row).before, after },
  })
  return { result, log }
}

/** The action log stores the undo payload as JSON, so dates come back as strings. */
async function runUndo(commandId: string, undo: Row, ctx: CommandRuntimeContext) {
  await handler(commandId).undo?.({
    logEntry: JSON.parse(JSON.stringify({ snapshotBefore: undo.before, snapshotAfter: undo.after })),
    ctx,
    input: {},
  } as never)
}

async function expectStatus(promise: Promise<unknown>, status: number) {
  await expect(promise).rejects.toMatchObject({ status })
}

function baseState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    invoice: makeInvoice(),
    lines: [makeLine()],
    dependants: { allocations: 0, creditMemos: 0, notes: 0 },
    ...overrides,
  }
}

const updateScope = { id: INVOICE_ID, organizationId: ORG_ID, tenantId: TENANT_ID }
const zeroTotals = {
  subtotalNetAmount: 0,
  subtotalGrossAmount: 0,
  taxTotalAmount: 0,
  grandTotalNetAmount: 0,
  grandTotalGrossAmount: 0,
}

describe('sales invoice write path (#7336)', () => {
  beforeAll(async () => {
    commandRegistry.clear()
    await import('../documents')
  })

  beforeEach(() => {
    customFieldStore.clear()
    failNextCustomFieldWrite = false
    lockMock.mockReset()
    lockMock.mockResolvedValue(true)
    setRecordCustomFieldsMock.mockClear()
    sanitizeMock.mockClear()
  })

  describe('create', () => {
    it('rejects a negative line whose total is sent as null, before any transaction', async () => {
      const state = baseState({ invoice: null, lines: [] })
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await expect(
        handler('sales.invoices.create').execute(
          {
            organizationId: ORG_ID,
            tenantId: TENANT_ID,
            currencyCode: 'EUR',
            lines: [{ quantity: 1, currencyCode: 'EUR', unitPriceNet: -5, totalNetAmount: -5, totalGrossAmount: null }],
          } as never,
          ctx,
        ),
      ).rejects.toMatchObject({
        issues: [expect.objectContaining({ path: ['lines', 0, 'totalGrossAmount'] })],
      })

      expect(em.begin).not.toHaveBeenCalled()
      expect(state.invoice).toBeNull()
    })

    it('stores custom fields without a customFieldSetId, sanitized, in the same transaction', async () => {
      const state = baseState({ invoice: null, lines: [] })
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      const { invoiceId } = await handler('sales.invoices.create').execute(
        {
          organizationId: ORG_ID,
          tenantId: TENANT_ID,
          currencyCode: 'EUR',
          customFields: { xero_company_id: 'company-1', note: 'ok<SCRIPT>x</SCRIPT>' },
          lines: [{ quantity: 1, currencyCode: 'EUR', totalNetAmount: 100, totalGrossAmount: 123 }],
        } as never,
        ctx,
      )

      expect(sanitizeMock).toHaveBeenCalledTimes(1)
      expect(customFieldStore.get(invoiceId)).toEqual({ xero_company_id: 'company-1', note: 'ok' })
      expect(state.lines).toHaveLength(1)
      expect(em.calls.commits).toBe(1)
    })

    it('captures the after snapshot inside the transaction, not after commit', async () => {
      const state = baseState({ invoice: null, lines: [] })
      const { ctx } = makeCtx(makeFakeEm(state))
      const create = handler('sales.invoices.create')
      const input = { organizationId: ORG_ID, tenantId: TENANT_ID, currencyCode: 'EUR', grandTotalGrossAmount: 50 }

      const result = await create.execute(input as never, ctx)
      // Another actor writes between commit and captureAfter.
      state.invoice!.grandTotalGrossAmount = '999'
      const after = (await create.captureAfter?.(input as never, result, ctx)) as { invoice: Row }

      expect(after.invoice.grandTotalGrossAmount).toBe('50')
    })

    it.each([null, 'not-an-object', ['a'], {}])('stores no custom fields for %p', async (customFields) => {
      const em = makeFakeEm(baseState({ invoice: null, lines: [] }))
      const { ctx } = makeCtx(em)

      await handler('sales.invoices.create').execute(
        { organizationId: ORG_ID, tenantId: TENANT_ID, currencyCode: 'EUR', customFields } as never,
        ctx,
      )

      expect(setRecordCustomFieldsMock).not.toHaveBeenCalled()
    })

    it('rolls the invoice back when the custom-field write fails', async () => {
      const state = baseState({ invoice: null, lines: [] })
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)
      failNextCustomFieldWrite = true

      await expect(
        handler('sales.invoices.create').execute(
          {
            organizationId: ORG_ID,
            tenantId: TENANT_ID,
            currencyCode: 'EUR',
            customFields: { amount: 'not-a-number' },
            lines: [{ quantity: 1, currencyCode: 'EUR' }],
          } as never,
          ctx,
        ),
      ).rejects.toThrow('custom field value cannot be stored')

      expect(em.calls.rollbacks).toBe(1)
      expect(state.invoice).toBeNull()
      expect(state.lines).toHaveLength(0)
    })

    it('links each line to its order line and records the link in the snapshot', async () => {
      const state = baseState({ invoice: null, lines: [] })
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)
      const create = handler('sales.invoices.create')
      const input = {
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        currencyCode: 'EUR',
        lines: [
          { quantity: 1, currencyCode: 'EUR', orderLineId: ORDER_LINE_ID },
          { quantity: 1, currencyCode: 'EUR' },
        ],
      }

      const result = await create.execute(input as never, ctx)
      const after = (await create.captureAfter?.(input as never, result, ctx)) as { lines: Row[] }

      expect(state.lines.map((line) => line.orderLine)).toEqual([{ id: ORDER_LINE_ID }, null])
      expect(after.lines.map((line) => line.orderLineId)).toEqual([ORDER_LINE_ID, null])
    })

    it.each([
      ['another organization', FOREIGN_ORDER_LINE_ID],
      ['no stored order line', '88888888-8888-4888-8888-888888888888'],
      ['a soft-deleted order line', SOFT_DELETED_ORDER_LINE_ID],
    ])('answers 400 and stores nothing for an order line in %s', async (_label, orderLineId) => {
      const state = baseState({ invoice: null, lines: [] })
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await expect(
        handler('sales.invoices.create').execute(
          {
            organizationId: ORG_ID,
            tenantId: TENANT_ID,
            currencyCode: 'EUR',
            lines: [
              { quantity: 1, currencyCode: 'EUR', orderLineId: ORDER_LINE_ID },
              { quantity: 1, currencyCode: 'EUR', orderLineId },
            ],
          } as never,
          ctx,
        ),
      ).rejects.toMatchObject({ status: 400, body: { error: 'sales.documents.errors.invoiceOrderLineNotFound' } })
      expect(state.invoice).toBeNull()
      expect(state.lines).toHaveLength(0)
      expect(em.begin).not.toHaveBeenCalled()
    })
  })

  describe('update', () => {
    it('updates the header under the sales_invoices row lock and leaves lines alone without replaceLines', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      const { result, log } = await runUpdate(
        {
          ...updateScope,
          invoiceNumber: 'INV-2',
          lines: [{ quantity: 2, currencyCode: 'EUR', totalNetAmount: 1, totalGrossAmount: 1 }],
        },
        ctx,
      )

      expect(result).toStrictEqual({ invoiceId: INVOICE_ID })
      expect(lockMock).toHaveBeenCalledWith(em, 'sales_invoices', INVOICE_ID, {
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      })
      expect(state.invoice?.invoiceNumber).toBe('INV-2')
      expect(state.lines).toEqual([makeLine()])
      expect(em.calls.lineDeletes).toBe(0)
      expect(log?.snapshotBefore).toMatchObject({ invoice: { invoiceNumber: 'INV-1' } })
      expect(log?.snapshotAfter).toMatchObject({ invoice: { invoiceNumber: 'INV-2' } })
      expect(log?.changes).toStrictEqual({ invoiceNumber: { from: 'INV-1', to: 'INV-2' } })
    })

    it('rejects replaceLines with a header total sent as null, before any transaction', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await expect(
        handler('sales.invoices.update').execute(
          {
            ...updateScope,
            replaceLines: true,
            lines: [{ quantity: 1, currencyCode: 'EUR', totalNetAmount: 100, totalGrossAmount: 123 }],
            subtotalNetAmount: 100,
            subtotalGrossAmount: 123,
            taxTotalAmount: null,
            grandTotalNetAmount: 100,
            grandTotalGrossAmount: 123,
          } as never,
          ctx,
        ),
      ).rejects.toMatchObject({
        issues: [expect.objectContaining({ path: ['taxTotalAmount'] })],
      })

      expect(em.begin).not.toHaveBeenCalled()
      expect(state.lines).toEqual([makeLine()])
    })

    it('answers 403 and rolls back when the caller changes the number without sales.documents.number.edit', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx, userHasAllFeatures } = makeCtx(em)
      userHasAllFeatures.mockResolvedValue(false)

      await expect(
        handler('sales.invoices.update').execute(
          { ...updateScope, invoiceNumber: 'INV-2', customFields: { company: 'c-2' } } as never,
          ctx,
        ),
      ).rejects.toMatchObject({ status: 403 })

      expect(lockMock).toHaveBeenCalledTimes(1)
      expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['sales.documents.number.edit'], {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      expect(em.calls.rollbacks).toBe(1)
      expect(state.invoice?.invoiceNumber).toBe('INV-1')
      expect(setRecordCustomFieldsMock).not.toHaveBeenCalled()
    })

    it('compares the sent number with the row read under the lock, so resending it needs no extra feature', async () => {
      const state = baseState()
      const { ctx, userHasAllFeatures } = makeCtx(makeFakeEm(state))
      userHasAllFeatures.mockResolvedValue(false)

      await handler('sales.invoices.update').execute(
        { ...updateScope, invoiceNumber: 'INV-1', currencyCode: 'PLN' } as never,
        ctx,
      )

      expect(userHasAllFeatures).not.toHaveBeenCalled()
      expect(state.invoice?.currencyCode).toBe('PLN')
    })

    it('answers 404 for a missing invoice and when the lock finds no live row', async () => {
      const { ctx } = makeCtx(makeFakeEm(baseState({ invoice: null })))
      await expectStatus(handler('sales.invoices.update').execute(updateScope as never, ctx), 404)

      lockMock.mockResolvedValueOnce(false)
      const { ctx: lockedCtx } = makeCtx(makeFakeEm(baseState()))
      await expectStatus(handler('sales.invoices.update').execute(updateScope as never, lockedCtx), 404)
    })

    it('answers 404 for an invoice in another organization than the request organization', async () => {
      const state = baseState({ invoice: makeInvoice({ organizationId: OTHER_ORG_ID }) })
      const { ctx } = makeCtx(makeFakeEm(state))
      await expectStatus(handler('sales.invoices.update').execute(updateScope as never, ctx), 404)
    })

    it('answers 403 for an invoice id from another tenant, as before, and execute finds nothing outside the tenant', async () => {
      const state = baseState({ invoice: makeInvoice({ tenantId: '77777777-7777-4777-8777-777777777777' }) })
      const { ctx } = makeCtx(makeFakeEm(state))
      const update = handler('sales.invoices.update')

      await expectStatus(Promise.resolve(update.prepare?.(updateScope as never, ctx)), 403)
      await expectStatus(update.execute(updateScope as never, ctx), 404)
    })

    it('answers 403 when the invoice organization is outside the caller scope', async () => {
      const state = baseState({ invoice: makeInvoice({ organizationId: OTHER_ORG_ID }) })
      const { ctx } = makeCtx(makeFakeEm(state))
      await expectStatus(
        Promise.resolve(handler('sales.invoices.update').prepare?.(updateScope as never, ctx)),
        403,
      )
    })

    it('answers 409 when the expected version no longer matches the invoice read under the row lock', async () => {
      const lockedVersion = new Date('2026-11-02T10:00:00.000Z')
      const state = baseState({ invoice: makeInvoice({ updatedAt: lockedVersion }) })
      const em = makeFakeEm(state)
      const withExpectedVersion = (expected: string) =>
        makeCtx(em, {
          request: new Request('http://localhost/api/sales/invoices', {
            method: 'PUT',
            headers: { 'x-om-ext-optimistic-lock-expected-updated-at': expected },
          }),
        }).ctx

      await expect(
        handler('sales.invoices.update').execute(
          { ...updateScope, taxTotalAmount: 30 } as never,
          withExpectedVersion('2026-11-02T09:00:00.000Z'),
        ),
      ).rejects.toMatchObject({ status: 409, body: expect.objectContaining({ code: 'optimistic_lock_conflict' }) })
      expect(lockMock).toHaveBeenCalledTimes(1)
      expect(state.invoice?.taxTotalAmount).toBe('23')

      await handler('sales.invoices.update').execute(
        { ...updateScope, taxTotalAmount: 30 } as never,
        withExpectedVersion(lockedVersion.toISOString()),
      )
      expect(state.invoice?.taxTotalAmount).toBe('30')
    })

    it('stores header and custom fields together and records custom fields in the audit changes', async () => {
      const state = baseState()
      customFieldStore.set(INVOICE_ID, { company: 'c-1' })
      const { ctx } = makeCtx(makeFakeEm(state))

      const { log } = await runUpdate(
        {
          ...updateScope,
          taxTotalAmount: 24,
          customFieldSetId: '66666666-6666-4666-8666-666666666666',
          customFields: { company: 'c-2', note: '<script>x</script>hi' },
        },
        ctx,
      )

      expect(state.invoice?.taxTotalAmount).toBe('24')
      expect(state.invoice?.customFieldSetId).toBeNull()
      expect(customFieldStore.get(INVOICE_ID)).toEqual({ company: 'c-2', note: 'hi' })
      expect(log?.changes).toMatchObject({
        taxTotalAmount: { from: '23', to: '24' },
        customFields: { from: { cf_company: 'c-1' }, to: { cf_company: 'c-2', cf_note: 'hi' } },
      })
    })

    it('rolls the header back when the custom-field write fails', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)
      failNextCustomFieldWrite = true

      await expect(
        handler('sales.invoices.update').execute(
          { ...updateScope, invoiceNumber: 'INV-2', customFields: { amount: 'x' } } as never,
          ctx,
        ),
      ).rejects.toThrow('custom field value cannot be stored')

      expect(em.calls.rollbacks).toBe(1)
      expect(state.invoice?.invoiceNumber).toBe('INV-1')
    })

    it('leaves the old header and lines when a replaceLines update fails', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)
      failNextCustomFieldWrite = true

      await expect(
        handler('sales.invoices.update').execute(
          {
            ...updateScope,
            replaceLines: true,
            lines: [{ quantity: 5, currencyCode: 'EUR', totalNetAmount: 5, totalGrossAmount: 5 }],
            subtotalNetAmount: 5,
            subtotalGrossAmount: 5,
            taxTotalAmount: 0,
            grandTotalNetAmount: 5,
            grandTotalGrossAmount: 5,
            customFields: { amount: 'x' },
          } as never,
          ctx,
        ),
      ).rejects.toThrow('custom field value cannot be stored')

      expect(em.calls.rollbacks).toBe(1)
      expect(state.lines).toEqual([makeLine()])
      expect(state.invoice?.grandTotalGrossAmount).toBe('123')
    })

    it('leaves the lines alone with replaceLines: false', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await runUpdate({ ...updateScope, replaceLines: false, lines: [{ quantity: 9, currencyCode: 'EUR' }] }, ctx)

      expect(em.calls.lineDeletes).toBe(0)
      expect(state.lines).toEqual([makeLine()])
    })

    it('answers 409 and rolls back a line replacement while a payment allocation references the invoice', async () => {
      const state = baseState()
      state.dependants = { allocations: 1, creditMemos: 0, notes: 0 }
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await expect(
        handler('sales.invoices.update').execute(
          {
            ...updateScope,
            replaceLines: true,
            lines: [{ quantity: 3, currencyCode: 'EUR', totalNetAmount: 30, totalGrossAmount: 36.9 }],
            subtotalNetAmount: 30,
            subtotalGrossAmount: 36.9,
            taxTotalAmount: 6.9,
            grandTotalNetAmount: 30,
            grandTotalGrossAmount: 36.9,
          } as never,
          ctx,
        ),
      ).rejects.toMatchObject({ status: 409, body: { code: INVOICE_LINES_HELD_BY_PAYMENT_CODE } })

      const lockedRead = em.findOne.mock.calls.findIndex(
        ([, , options]) => (options as Row | undefined)?.lockMode === LockMode.PESSIMISTIC_WRITE,
      )
      const allocationCount = em.count.mock.calls.findIndex(([entity]) => entity === SalesPaymentAllocation)
      expect(lockedRead).toBeGreaterThanOrEqual(0)
      expect(em.findOne.mock.invocationCallOrder[lockedRead]).toBeLessThan(
        em.count.mock.invocationCallOrder[allocationCount],
      )
      expect(em.count).toHaveBeenCalledWith(SalesPaymentAllocation, {
        invoice: INVOICE_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      })
      expect(em.calls.rollbacks).toBe(1)
      expect(em.calls.lineDeletes).toBe(0)
      expect(state.lines).toEqual([makeLine()])
      expect(state.invoice?.grandTotalGrossAmount).toBe('123')
    })

    it('updates the header of an invoice with a payment allocation, without the stronger lock or the count', async () => {
      const state = baseState()
      state.dependants = { allocations: 1, creditMemos: 0, notes: 0 }
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await handler('sales.invoices.update').execute(
        { ...updateScope, outstandingAmount: 23, lines: [{ quantity: 1, currencyCode: 'EUR' }] } as never,
        ctx,
      )

      expect(state.invoice?.outstandingAmount).toBe('23')
      expect(state.lines).toEqual([makeLine()])
      expect(em.count).not.toHaveBeenCalledWith(SalesPaymentAllocation, expect.anything())
      expect(
        em.findOne.mock.calls.some(([, , options]) => (options as Row | undefined)?.lockMode !== undefined),
      ).toBe(false)
    })

    it('replaces every line with replaceLines and removes the old lines from the index', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx, markOrmEntityChange } = makeCtx(em)

      const { log } = await runUpdate(
        {
          ...updateScope,
          replaceLines: true,
          lines: [
            { quantity: 1, currencyCode: 'EUR', totalNetAmount: 100, totalGrossAmount: 123 },
            { quantity: 1, currencyCode: 'EUR', kind: 'discount', totalNetAmount: -10, totalGrossAmount: -12.3 },
          ],
          subtotalNetAmount: 90,
          subtotalGrossAmount: 110.7,
          taxTotalAmount: 20.7,
          grandTotalNetAmount: 90,
          grandTotalGrossAmount: 110.7,
        },
        ctx,
      )

      expect(em.calls.lineDeletes).toBe(1)
      expect(state.lines).toHaveLength(2)
      expect(state.lines.map((line) => line.id)).not.toContain(LINE_ID)
      expect(state.lines[1]).toMatchObject({ kind: 'discount', totalNetAmount: '-10', totalGrossAmount: '-12.3' })
      expect(state.invoice).toMatchObject({ grandTotalGrossAmount: '110.7', outstandingAmount: '123' })
      expect((log?.snapshotBefore as { lines: Row[] }).lines.map((line) => line.id)).toEqual([LINE_ID])
      expect((log?.snapshotAfter as { lines: Row[] }).lines).toHaveLength(2)
      expect(markOrmEntityChange).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'deleted',
          identifiers: expect.objectContaining({ id: LINE_ID }),
          indexer: { entityType: E.sales.sales_invoice_line },
        }),
      )
    })

    it('keeps every digit of replacement line and header amounts the route parsed into numbers', async () => {
      const state = baseState()
      const { ctx } = makeCtx(makeFakeEm(state))
      const longAmount = '1234567890.123456789012345'
      const longNegative = '-0.123456789012345678'
      const body = {
        ...updateScope,
        replaceLines: true,
        lines: [
          { quantity: 1, currencyCode: 'EUR', unitPriceNet: longAmount, totalNetAmount: longAmount, totalGrossAmount: longAmount },
          { quantity: 1, currencyCode: 'EUR', kind: 'discount', totalNetAmount: longNegative, totalGrossAmount: longNegative },
        ],
        subtotalNetAmount: longAmount,
        subtotalGrossAmount: longAmount,
        taxTotalAmount: 0,
        grandTotalNetAmount: longAmount,
        grandTotalGrossAmount: longAmount,
      }
      const routeInput = withExactInvoiceInput(invoiceUpdateInputSchema.parse(body), body)
      expect(typeof routeInput.grandTotalGrossAmount).toBe('number')

      await runUpdate(routeInput as Row, ctx)

      expect(state.lines[0]).toMatchObject({ unitPriceNet: longAmount, totalNetAmount: longAmount, totalGrossAmount: longAmount })
      expect(state.lines[1]).toMatchObject({ totalNetAmount: longNegative, totalGrossAmount: longNegative })
      expect(state.invoice).toMatchObject({ subtotalNetAmount: longAmount, grandTotalGrossAmount: longAmount })
    })

    it('stores a replacement line with a net of 0 and a positive gross the same way as create', async () => {
      const state = baseState()
      const { ctx } = makeCtx(makeFakeEm(state))

      await runUpdate(
        {
          ...updateScope,
          replaceLines: true,
          lines: [{ quantity: 1, currencyCode: 'EUR', taxRate: 23, totalNetAmount: 0, totalGrossAmount: 123 }],
          subtotalNetAmount: 100,
          subtotalGrossAmount: 123,
          taxTotalAmount: 23,
          grandTotalNetAmount: 100,
          grandTotalGrossAmount: 123,
        },
        ctx,
      )

      expect(state.lines[0]).toMatchObject({ totalNetAmount: '100', totalGrossAmount: '123' })
    })

    it('answers 400 before the row lock for a replacement line linked outside the scope', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await expect(
        handler('sales.invoices.update').execute(
          {
            ...updateScope,
            replaceLines: true,
            lines: [{ quantity: 1, currencyCode: 'EUR', orderLineId: FOREIGN_ORDER_LINE_ID }],
            ...zeroTotals,
          } as never,
          ctx,
        ),
      ).rejects.toMatchObject({ status: 400 })
      expect(lockMock).not.toHaveBeenCalled()
      expect(state.lines).toEqual([makeLine()])
      expect(em.calls.rollbacks).toBe(1)
    })

    it('stores the service of a replacement service line, an archived service included', async () => {
      const state = baseState()
      const { ctx } = makeCtx(makeFakeEm(state))

      await runUpdate(
        {
          ...updateScope,
          replaceLines: true,
          lines: [
            { quantity: 1, currencyCode: 'EUR', kind: 'service', serviceId: SERVICE_ID },
            { quantity: 1, currencyCode: 'EUR', kind: 'service', serviceId: ARCHIVED_SERVICE_ID },
          ],
          ...zeroTotals,
        },
        ctx,
      )

      expect(state.lines.map((line) => line.serviceId)).toEqual([SERVICE_ID, ARCHIVED_SERVICE_ID])
    })

    it('answers 400 before the row lock for a replacement line whose service is outside the organization', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await expect(
        handler('sales.invoices.update').execute(
          {
            ...updateScope,
            replaceLines: true,
            lines: [{ quantity: 1, currencyCode: 'EUR', kind: 'service', serviceId: FOREIGN_SERVICE_ID }],
            ...zeroTotals,
          } as never,
          ctx,
        ),
      ).rejects.toThrow('sales.errors.serviceNotFound')
      expect(lockMock).not.toHaveBeenCalled()
      expect(state.lines).toEqual([makeLine()])
    })

    it('rejects a replacement product line that references a service, before any transaction', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await expect(
        handler('sales.invoices.update').execute(
          {
            ...updateScope,
            replaceLines: true,
            lines: [{ quantity: 1, currencyCode: 'EUR', serviceId: SERVICE_ID }],
            ...zeroTotals,
          } as never,
          ctx,
        ),
      ).rejects.toThrow('sales.errors.serviceReferenceRequiresServiceKind')
      expect(em.begin).not.toHaveBeenCalled()
      expect(state.lines).toEqual([makeLine()])
    })

    it('does not check order lines when the update keeps the lines', async () => {
      const state = baseState()
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await runUpdate(
        { ...updateScope, lines: [{ quantity: 1, currencyCode: 'EUR', orderLineId: FOREIGN_ORDER_LINE_ID }] },
        ctx,
      )

      expect(em.count).not.toHaveBeenCalledWith(SalesOrderLine, expect.anything())
      expect(state.lines).toEqual([makeLine()])
    })

    it('rejects replaceLines without lines or totals before touching the invoice', async () => {
      const state = baseState()
      const { ctx } = makeCtx(makeFakeEm(state))

      await expect(
        handler('sales.invoices.update').execute({ ...updateScope, replaceLines: true, lines: [] } as never, ctx),
      ).rejects.toThrow('sales.invoices.errors.replaceLinesRequiresLines')
      expect(lockMock).not.toHaveBeenCalled()
      expect(state.lines).toEqual([makeLine()])
    })
  })

  describe('update undo', () => {
    async function updateAndCapture(state: FakeState, input: Row) {
      const { ctx } = makeCtx(makeFakeEm(state))
      const { log } = await runUpdate({ ...updateScope, ...input }, ctx)
      return { before: log?.snapshotBefore, after: log?.snapshotAfter } as Row
    }

    it('restores the header and custom fields and clears a field the update added', async () => {
      const state = baseState()
      customFieldStore.set(INVOICE_ID, { company: 'c-1' })
      const undo = await updateAndCapture(state, {
        grandTotalNetAmount: -5,
        customFields: { company: 'c-2', added: 'new' },
      })
      const em = makeFakeEm(state)
      const { ctx, markOrmEntityChange } = makeCtx(em)

      lockMock.mockClear()
      await runUndo('sales.invoices.update', undo, ctx)

      expect(lockMock).toHaveBeenCalledWith(em, 'sales_invoices', INVOICE_ID, {
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      })
      // The lock is taken before the current state is read for the stale check.
      expect(lockMock.mock.invocationCallOrder[0]).toBeLessThan(em.findOne.mock.invocationCallOrder[0])
      expect(state.invoice?.grandTotalNetAmount).toBe('100')
      expect(customFieldStore.get(INVOICE_ID)).toEqual({ company: 'c-1', added: null })
      expect(state.lines).toEqual([makeLine()])
      expect(em.calls.lineDeletes).toBe(0)
      expect(markOrmEntityChange).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'updated', indexer: { entityType: E.sales.sales_invoice } }),
      )
    })

    it('answers 409 and keeps the replacement when a payment was allocated to the invoice afterwards', async () => {
      const state = baseState()
      const undo = await updateAndCapture(state, {
        replaceLines: true,
        lines: [{ quantity: 3, currencyCode: 'EUR', totalNetAmount: 30, totalGrossAmount: 36.9 }],
        subtotalNetAmount: 30,
        subtotalGrossAmount: 36.9,
        taxTotalAmount: 6.9,
        grandTotalNetAmount: 30,
        grandTotalGrossAmount: 36.9,
      })
      const replacedLineId = state.lines[0].id
      state.dependants = { allocations: 1, creditMemos: 0, notes: 0 }
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await expect(runUndo('sales.invoices.update', undo, ctx)).rejects.toMatchObject({
        status: 409,
        body: { code: INVOICE_LINES_HELD_BY_PAYMENT_CODE },
      })

      const lockedRead = em.findOne.mock.calls.findIndex(
        ([, , options]) => (options as Row | undefined)?.lockMode === LockMode.PESSIMISTIC_WRITE,
      )
      const allocationCount = em.count.mock.calls.findIndex(([entity]) => entity === SalesPaymentAllocation)
      expect(lockedRead).toBeGreaterThanOrEqual(0)
      expect(em.findOne.mock.invocationCallOrder[lockedRead]).toBeLessThan(
        em.count.mock.invocationCallOrder[allocationCount],
      )
      expect(em.count).toHaveBeenCalledWith(SalesPaymentAllocation, {
        invoice: INVOICE_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      })
      expect(em.calls.rollbacks).toBe(1)
      expect(state.lines.map((line) => line.id)).toEqual([replacedLineId])
      expect(state.invoice?.grandTotalGrossAmount).toBe('36.9')
    })

    it('undoes a header-only update of an invoice with a payment allocation', async () => {
      const state = baseState()
      state.dependants = { allocations: 1, creditMemos: 0, notes: 0 }
      const undo = await updateAndCapture(state, { outstandingAmount: 23 })
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await runUndo('sales.invoices.update', undo, ctx)

      expect(state.invoice?.outstandingAmount).toBe('123')
      expect(em.count).not.toHaveBeenCalledWith(SalesPaymentAllocation, expect.anything())
    })

    it('restores the original lines with their ids after a line replacement', async () => {
      const state = baseState()
      const undo = await updateAndCapture(state, {
        replaceLines: true,
        lines: [{ quantity: 3, currencyCode: 'EUR', totalNetAmount: 30, totalGrossAmount: 36.9 }],
        subtotalNetAmount: 30,
        subtotalGrossAmount: 36.9,
        taxTotalAmount: 6.9,
        grandTotalNetAmount: 30,
        grandTotalGrossAmount: 36.9,
      })
      const addedLineId = state.lines[0].id
      const { ctx, markOrmEntityChange } = makeCtx(makeFakeEm(state))

      await runUndo('sales.invoices.update', undo, ctx)

      expect(state.lines).toHaveLength(1)
      const { invoice: restoredInvoice, ...restoredLine } = state.lines[0]
      const { invoice: _seedInvoice, ...seedLine } = makeLine()
      expect(restoredLine).toEqual(seedLine)
      expect(restoredInvoice).toBe(state.invoice)
      expect(state.invoice?.grandTotalGrossAmount).toBe('123')
      expect(markOrmEntityChange).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'deleted',
          identifiers: { id: addedLineId, organizationId: ORG_ID, tenantId: TENANT_ID },
          indexer: { entityType: E.sales.sales_invoice_line },
        }),
      )
    })

    it('restores the service of a replaced service line', async () => {
      const state = baseState({ lines: [makeLine({ kind: 'service', serviceId: SERVICE_ID })] })
      const undo = await updateAndCapture(state, {
        replaceLines: true,
        lines: [{ quantity: 1, currencyCode: 'EUR' }],
        ...zeroTotals,
      })
      expect(state.lines[0].serviceId).toBeNull()
      const { ctx } = makeCtx(makeFakeEm(state))

      await runUndo('sales.invoices.update', undo, ctx)

      expect(state.lines).toEqual([expect.objectContaining({ id: LINE_ID, kind: 'service', serviceId: SERVICE_ID })])
    })

    it('restores the order line link of a replaced line', async () => {
      const state = baseState({ lines: [makeLine({ orderLine: { id: ORDER_LINE_ID } })] })
      const undo = await updateAndCapture(state, {
        replaceLines: true,
        lines: [{ quantity: 3, currencyCode: 'EUR' }],
        ...zeroTotals,
      })
      expect(state.lines[0].orderLine).toBeNull()
      const { ctx } = makeCtx(makeFakeEm(state))

      await runUndo('sales.invoices.update', undo, ctx)

      expect(state.lines).toHaveLength(1)
      expect(state.lines[0]).toMatchObject({ id: LINE_ID, orderLine: { id: ORDER_LINE_ID } })
    })

    it('restores a replaced line without its order line once that order line row is gone', async () => {
      const state = baseState({ lines: [makeLine({ orderLine: { id: GONE_ORDER_LINE_ID } })] })
      const undo = await updateAndCapture(state, {
        replaceLines: true,
        lines: [{ quantity: 3, currencyCode: 'EUR' }],
        ...zeroTotals,
      })
      const { ctx } = makeCtx(makeFakeEm(state))

      await runUndo('sales.invoices.update', undo, ctx)

      expect(state.lines).toHaveLength(1)
      expect(state.lines[0]).toMatchObject({ id: LINE_ID, orderLine: null })
    })

    it.each([
      ['a header field', (state: FakeState) => Object.assign(state.invoice!, { invoiceNumber: 'INV-LATER' })],
      ['only a custom field', () => customFieldStore.set(INVOICE_ID, { company: 'c-later' })],
      ['a custom field set to 0', () => customFieldStore.set(INVOICE_ID, { company: 'c-2', score: 0 })],
      ['a custom field set to false', () => customFieldStore.set(INVOICE_ID, { company: 'c-2', flag: false })],
      ['the soft-deleted invoice', (state: FakeState) => Object.assign(state.invoice!, { deletedAt: new Date() })],
      ['the removed invoice', (state: FakeState) => Object.assign(state, { invoice: null })],
    ])('answers 409 and changes nothing after a later change to %s', async (_label, laterChange) => {
      const state = baseState()
      const undo = await updateAndCapture(state, { customFields: { company: 'c-2' } })
      laterChange(state)
      if (!state.invoice || state.invoice.deletedAt) lockMock.mockResolvedValueOnce(false)
      const storedInvoice = state.invoice ? { ...state.invoice } : null
      const storedCustomFields = { ...(customFieldStore.get(INVOICE_ID) ?? {}) }
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await expectStatus(runUndo('sales.invoices.update', undo, ctx), 409)

      expect(state.invoice ? { ...state.invoice } : null).toEqual(storedInvoice)
      expect(customFieldStore.get(INVOICE_ID) ?? {}).toEqual(storedCustomFields)
    })

    it('rolls back a half-applied undo and leaves header, lines and custom fields as the update left them', async () => {
      const state = baseState()
      customFieldStore.set(INVOICE_ID, { company: 'c-1' })
      const undo = await updateAndCapture(state, {
        replaceLines: true,
        lines: [{ quantity: 3, currencyCode: 'EUR', totalNetAmount: 30, totalGrossAmount: 36.9 }],
        subtotalNetAmount: 30,
        subtotalGrossAmount: 36.9,
        taxTotalAmount: 6.9,
        grandTotalNetAmount: 30,
        grandTotalGrossAmount: 36.9,
        customFields: { company: 'c-2' },
      })
      const updatedLines = state.lines.map((line) => ({ ...line }))
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)
      // The header and lines are restored first; the custom-field reset then fails.
      failNextCustomFieldWrite = true

      await expect(runUndo('sales.invoices.update', undo, ctx)).rejects.toThrow('custom field value cannot be stored')

      expect(em.calls.rollbacks).toBe(1)
      expect(state.invoice?.grandTotalGrossAmount).toBe('36.9')
      expect(state.lines.map((line) => line.id)).toEqual(updatedLines.map((line) => line.id))
      expect(customFieldStore.get(INVOICE_ID)).toEqual({ company: 'c-2' })
    })

    it('undoes an entry written before deployment, built the old way', async () => {
      // Pre-deployment `after` came from a fresh fork after commit; it has the same
      // shape, with dates stored as ISO strings and custom fields keyed `cf_<key>`.
      const legacyInvoice = {
        id: INVOICE_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        invoiceNumber: 'INV-1',
        orderId: null,
        statusEntryId: null,
        status: null,
        issueDate: '2026-11-01T00:00:00.000Z',
        dueDate: null,
        currencyCode: 'EUR',
        subtotalNetAmount: '100',
        subtotalGrossAmount: '123',
        discountTotalAmount: '0',
        taxTotalAmount: '23',
        grandTotalNetAmount: '100',
        grandTotalGrossAmount: '123',
        paidTotalAmount: '0',
        outstandingAmount: '123',
        metadata: null,
        customFieldSetId: null,
        customFields: { cf_company: 'c-1' },
      }
      const {
        invoice: _ref,
        orderLine: _orderLine,
        organizationId: _o,
        tenantId: _t,
        serviceId: _serviceId,
        ...legacyLine
      } = makeLine()
      const undo = {
        before: { invoice: legacyInvoice, lines: [{ ...legacyLine, orderLineId: null }] },
        after: {
          invoice: { ...legacyInvoice, invoiceNumber: 'INV-2', customFields: { cf_company: 'c-2' } },
          lines: [{ ...legacyLine, orderLineId: null }],
        },
      }
      const state = baseState({ invoice: makeInvoice({ invoiceNumber: 'INV-2' }) })
      customFieldStore.set(INVOICE_ID, { company: 'c-2' })
      const { ctx } = makeCtx(makeFakeEm(state))

      await runUndo('sales.invoices.update', undo, ctx)

      expect(state.invoice?.invoiceNumber).toBe('INV-1')
      expect(state.invoice?.issueDate).toEqual(new Date('2026-11-01T00:00:00.000Z'))
      expect(customFieldStore.get(INVOICE_ID)).toEqual({ company: 'c-1' })
    })

    it('answers 409 when the row lock finds no live row, even though the invoice reads unchanged', async () => {
      const state = baseState()
      const undo = await updateAndCapture(state, { invoiceNumber: 'INV-2' })
      lockMock.mockResolvedValueOnce(false)
      const { ctx } = makeCtx(makeFakeEm(state))

      await expectStatus(runUndo('sales.invoices.update', undo, ctx), 409)
      expect(state.invoice?.invoiceNumber).toBe('INV-2')
    })

    it('answers 403 for a caller outside the organization even when the invoice is gone', async () => {
      const state = baseState()
      const undo = await updateAndCapture(state, { invoiceNumber: 'INV-2' })
      state.invoice = null
      const { ctx } = makeCtx(makeFakeEm(state), { selectedOrganizationId: OTHER_ORG_ID })

      await expectStatus(runUndo('sales.invoices.update', undo, ctx), 403)
    })

    it('treats a cleared scalar or multi-value custom field as unchanged', async () => {
      const state = baseState()
      customFieldStore.set(INVOICE_ID, { company: 'c-1', tags: ['a'] })
      const undo = (await updateAndCapture(state, { customFields: { company: 'c-2' } })) as {
        after: { invoice: { customFields: Row } }
      }
      // A clear stored as `null` / `[]` reads back differently from a missing key.
      customFieldStore.set(INVOICE_ID, { company: 'c-2', tags: ['a'], cleared: null, empty: [] })
      undo.after.invoice.customFields = { cf_company: 'c-2', cf_tags: ['a'], cf_other: '' }
      const { ctx } = makeCtx(makeFakeEm(state))

      await runUndo('sales.invoices.update', undo, ctx)

      expect(customFieldStore.get(INVOICE_ID)).toMatchObject({ company: 'c-1' })
    })

    it.each([
      ['the invoice metadata', (state: FakeState) => state.invoice!],
      ['a line metadata', (state: FakeState) => state.lines[0]],
    ])('answers 409 and keeps the later edit when another actor reorders an array in %s', async (_label, target) => {
      const state = baseState()
      target(state).metadata = { schedule: ['deposit', 'balance'] }
      const undo = await updateAndCapture(state, { invoiceNumber: 'INV-2' })
      target(state).metadata = { schedule: ['balance', 'deposit'] }
      const { ctx } = makeCtx(makeFakeEm(state))

      await expectStatus(runUndo('sales.invoices.update', undo, ctx), 409)

      expect(state.invoice?.invoiceNumber).toBe('INV-2')
      expect(target(state).metadata).toEqual({ schedule: ['balance', 'deposit'] })
    })

    it('still undoes when a multi-value custom field reads back in another order', async () => {
      const state = baseState()
      customFieldStore.set(INVOICE_ID, { company: 'c-1', tags: ['a', 'b'] })
      const undo = await updateAndCapture(state, { customFields: { company: 'c-2' } })
      customFieldStore.set(INVOICE_ID, { company: 'c-2', tags: ['b', 'a'] })
      const { ctx } = makeCtx(makeFakeEm(state))

      await runUndo('sales.invoices.update', undo, ctx)

      expect(customFieldStore.get(INVOICE_ID)).toMatchObject({ company: 'c-1' })
    })

    it.each([
      ['a changed value', ['a', 'c']],
      ['a duplicated value', ['a', 'a', 'b']],
    ])('answers 409 and keeps the later edit when a multi-value custom field gets %s', async (_label, laterTags) => {
      const state = baseState()
      customFieldStore.set(INVOICE_ID, { company: 'c-1', tags: ['a', 'b'] })
      const undo = await updateAndCapture(state, { customFields: { company: 'c-2' } })
      customFieldStore.set(INVOICE_ID, { company: 'c-2', tags: laterTags })
      const { ctx } = makeCtx(makeFakeEm(state))

      await expectStatus(runUndo('sales.invoices.update', undo, ctx), 409)

      expect(customFieldStore.get(INVOICE_ID)).toEqual({ company: 'c-2', tags: laterTags })
    })

    it('answers 403 for a caller outside the invoice organization, before locking', async () => {
      const state = baseState()
      const undo = await updateAndCapture(state, { invoiceNumber: 'INV-2' })
      const { ctx } = makeCtx(makeFakeEm(state), { selectedOrganizationId: OTHER_ORG_ID })
      lockMock.mockClear()

      await expectStatus(runUndo('sales.invoices.update', undo, ctx), 403)
      expect(lockMock).not.toHaveBeenCalled()
    })
  })

  describe('create undo', () => {
    async function createAndCapture(state: FakeState, input: Row = {}) {
      const { ctx } = makeCtx(makeFakeEm(state))
      const create = handler('sales.invoices.create')
      const payload = {
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        currencyCode: 'EUR',
        lines: [{ quantity: 1, currencyCode: 'EUR', totalNetAmount: 10, totalGrossAmount: 12.3 }],
        ...input,
      }
      const result = await create.execute(payload as never, ctx)
      const after = await create.captureAfter?.(payload as never, result, ctx)
      const log = await create.buildLog?.({ input: payload as never, result, ctx, snapshots: { after } })
      return { undo: { before: log?.snapshotBefore, after: log?.snapshotAfter } as Row, invoiceId: result.invoiceId }
    }

    it('deletes the invoice, its lines and its custom-field rows and removes them from the index', async () => {
      const state = baseState({ invoice: null, lines: [] })
      const { undo, invoiceId } = await createAndCapture(state, { customFields: { company: 'c-1', tags: ['a'] } })
      const lineId = state.lines[0].id
      const em = makeFakeEm(state)
      const { ctx, markOrmEntityChange } = makeCtx(em)

      await runUndo('sales.invoices.create', undo, ctx)

      // `FOR UPDATE` so an allocation insert in flight blocks the undo until it commits.
      expect(em.findOne).toHaveBeenCalledWith(
        SalesInvoice,
        { id: invoiceId, deletedAt: null, organizationId: ORG_ID, tenantId: TENANT_ID },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      expect(em.findOne.mock.invocationCallOrder[0]).toBeLessThan(em.count.mock.invocationCallOrder[0])
      expect(state.invoice).toBeNull()
      expect(state.lines).toHaveLength(0)
      expect(em.nativeDelete).toHaveBeenCalledWith(CustomFieldValue, {
        entityId: E.sales.sales_invoice,
        recordId: invoiceId,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      })
      expect(customFieldStore.has(invoiceId)).toBe(false)
      expect(markOrmEntityChange).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'deleted', identifiers: expect.objectContaining({ id: invoiceId }) }),
      )
      expect(markOrmEntityChange).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'deleted',
          identifiers: expect.objectContaining({ id: lineId }),
          indexer: { entityType: E.sales.sales_invoice_line },
        }),
      )
    })

    it.each([
      ['a payment allocation', { allocations: 1, creditMemos: 0, notes: 0 }],
      ['a credit memo', { allocations: 0, creditMemos: 1, notes: 0 }],
      ['a note', { allocations: 0, creditMemos: 0, notes: 1 }],
    ])('answers 409 and keeps everything linked when %s references the invoice', async (_label, dependants) => {
      const state = baseState({ invoice: null, lines: [] })
      const { undo } = await createAndCapture(state)
      state.dependants = dependants
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em)

      await expectStatus(runUndo('sales.invoices.create', undo, ctx), 409)

      expect(state.invoice).not.toBeNull()
      expect(state.lines).toHaveLength(1)
      expect(em.calls.invoiceDeletes).toBe(0)
    })

    it('answers 403 for a caller outside the organization, before locking', async () => {
      const state = baseState({ invoice: null, lines: [] })
      const { undo } = await createAndCapture(state)
      state.invoice = null
      const em = makeFakeEm(state)
      const { ctx } = makeCtx(em, { selectedOrganizationId: OTHER_ORG_ID })

      await expectStatus(runUndo('sales.invoices.create', undo, ctx), 403)
      expect(em.findOne).not.toHaveBeenCalled()
    })

    it('answers 409 and keeps the invoice when another actor reorders an array in its metadata', async () => {
      const state = baseState({ invoice: null, lines: [] })
      const { undo } = await createAndCapture(state, { metadata: { schedule: ['deposit', 'balance'] } })
      state.invoice!.metadata = { schedule: ['balance', 'deposit'] }
      const { ctx } = makeCtx(makeFakeEm(state))

      await expectStatus(runUndo('sales.invoices.create', undo, ctx), 409)

      expect(state.invoice?.metadata).toEqual({ schedule: ['balance', 'deposit'] })
      expect(state.lines).toHaveLength(1)
    })

    it('answers 409 after a later update by another actor and for a soft-deleted invoice', async () => {
      const state = baseState({ invoice: null, lines: [] })
      const { undo } = await createAndCapture(state)
      state.invoice!.grandTotalGrossAmount = '999'
      const { ctx } = makeCtx(makeFakeEm(state))
      await expectStatus(runUndo('sales.invoices.create', undo, ctx), 409)

      state.invoice!.deletedAt = new Date()
      const { ctx: deletedCtx } = makeCtx(makeFakeEm(state))
      await expectStatus(runUndo('sales.invoices.create', undo, deletedCtx), 409)
      expect(state.invoice).not.toBeNull()
    })
  })

  describe('invoices issued by a recurring order', () => {
    function makeRecurringEm(state: FakeState) {
      const em = makeFakeEm(state)
      const find = em.find.getMockImplementation()
      em.find.mockImplementation(async (entity: unknown, where: Row) => {
        if (entity === SalesRecurringPeriod) return [{ id: 'period-1' }]
        return find ? find(entity, where) : []
      })
      return em
    }

    it.each([
      ['an amount change', { grandTotalGrossAmount: 999 }],
      [
        'a line replacement',
        {
          ...zeroTotals,
          replaceLines: true,
          lines: [{ quantity: 1, currencyCode: 'EUR', totalNetAmount: 0, totalGrossAmount: 0 }],
        },
      ],
    ])('refuses %s and leaves the invoice as issued', async (_label, input) => {
      const state = baseState()
      const { ctx } = makeCtx(makeRecurringEm(state))

      await expect(
        handler('sales.invoices.update').execute({ ...updateScope, ...input } as never, ctx),
      ).rejects.toMatchObject({ status: 409, body: { code: 'recurring_invoice' } })

      expect(state.invoice?.grandTotalGrossAmount).toBe('123')
      expect(state.lines).toEqual([makeLine()])
    })

    it('undoes a header update after a later payment and keeps the recomputed amounts', async () => {
      const state = baseState()
      const { log } = await runUpdate(
        { ...updateScope, metadata: { note: 'edited' } },
        makeCtx(makeRecurringEm(state)).ctx,
      )
      Object.assign(state.invoice!, { paidTotalAmount: '50', outstandingAmount: '73' })

      await runUndo(
        'sales.invoices.update',
        { before: log?.snapshotBefore, after: log?.snapshotAfter },
        makeCtx(makeRecurringEm(state)).ctx,
      )

      expect(state.invoice).toMatchObject({ metadata: null, paidTotalAmount: '50', outstandingAmount: '73' })
    })

    it("does not clear the caller's manager when it joins the caller's transaction", async () => {
      const state = baseState({ invoice: null, lines: [] })
      const fake = makeFakeEm(state)
      const em = Object.assign(fake, {
        isInTransaction: () => fake.begin.mock.calls.length > 0,
        getContext: () => ({ getTransactionContext: () => undefined }),
      })
      const { ctx } = makeCtx(em)
      const create = handler('sales.invoices.create')
      const input = { organizationId: ORG_ID, tenantId: TENANT_ID, currencyCode: 'EUR' }

      await withAtomicFlush(
        em as never,
        [
          async () => {
            const ambientCtx = {
              ...ctx,
              transactionalEm: em as never,
              transactionLifetime: getTransactionLifetime(em as never) ?? undefined,
            }
            const result = await create.execute(input as never, ambientCtx)
            await expect(create.captureAfter?.(input as never, result, ambientCtx)).resolves.toMatchObject({
              invoice: { id: result.invoiceId },
            })
          },
        ],
        { transaction: true },
      )

      expect(em.clear).not.toHaveBeenCalled()
      expect(em.begin).toHaveBeenCalledTimes(1)
    })
  })
})
