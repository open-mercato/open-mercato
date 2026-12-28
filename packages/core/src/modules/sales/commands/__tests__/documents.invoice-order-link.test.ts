/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesInvoice, SalesOrder } from '../../data/entities'

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_invoice: 'sales:sales_invoice',
      sales_invoice_line: 'sales:sales_invoice_line',
    },
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => undefined),
}))

jest.mock('../shared', () => {
  const actual = jest.requireActual('../shared')
  return { ...actual, lockSalesDocumentRow: jest.fn(async () => true) }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(),
}))

const TEST_TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const TEST_ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const TEST_ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const TEST_INVOICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const scope = { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID }

function buildInput(extra: Record<string, unknown> = {}) {
  return {
    organizationId: TEST_ORG_ID,
    tenantId: TEST_TENANT_ID,
    currencyCode: 'USD',
    ...extra,
  }
}

function buildHarness() {
  const persisted: Record<string, unknown>[] = []
  let em: Record<string, unknown>
  em = {
    fork: () => em,
    create: (_entity: unknown, data: Record<string, unknown>) => ({ ...data }),
    persist: (entity: Record<string, unknown>) => {
      persisted.push(entity)
    },
    find: async () => [],
    findOne: async () => null,
    nativeDelete: async () => 0,
    remove: jest.fn(),
    flush: jest.fn(async () => undefined),
    clear: jest.fn(),
    begin: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    getReference: jest.fn((_entity: unknown, id: unknown) => ({ id })),
  }

  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  const markOrmEntityChange = jest.fn()
  container.register({
    em: asValue(em),
    dataEngine: asValue({ markOrmEntityChange }),
    salesDocumentNumberGenerator: asValue({
      generate: async () => ({ number: 'INV-GENERATED' }),
    }),
  })

  const ctx: CommandRuntimeContext = {
    container,
    auth: { sub: 'user-1', tenantId: TEST_TENANT_ID, orgId: TEST_ORG_ID },
    organizationScope: null,
    selectedOrganizationId: TEST_ORG_ID,
    organizationIds: [TEST_ORG_ID],
  }

  return { em, persisted, markOrmEntityChange, ctx }
}

describe('sales.invoices — order relation link (relation-vs-scalar mismatch)', () => {
  beforeEach(() => { jest.mocked(findOneWithDecryption).mockReset() })

  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documents')
  })

  function getCreateHandler() {
    const handler = commandRegistry.get<Record<string, unknown>, { invoiceId: string }>('sales.invoices.create')
    expect(handler).toBeTruthy()
    return handler!
  }

  function getDeleteHandler() {
    const handler = commandRegistry.get<Record<string, unknown>, { invoiceId: string }>('sales.invoices.delete')
    expect(handler).toBeTruthy()
    return handler!
  }

  function getUpdateHandler() {
    const handler = commandRegistry.get<Record<string, unknown>, { invoiceId: string }>('sales.invoices.update')
    expect(handler).toBeTruthy()
    return handler!
  }

  it('sales.invoices.create assigns the order relation via a reference, not a plain orderId key', async () => {
    const { em, persisted, ctx } = buildHarness()
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ id: TEST_ORDER_ID })

    await getCreateHandler().execute(buildInput({ orderId: TEST_ORDER_ID }) as never, ctx)

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em, SalesOrder, { id: TEST_ORDER_ID, ...scope, deletedAt: null }, {}, scope,
    )
    expect(em.getReference).toHaveBeenCalledWith(SalesOrder, TEST_ORDER_ID)
    expect(persisted).toHaveLength(1)
    const invoice = persisted[0]
    expect(invoice.order).toEqual({ id: TEST_ORDER_ID })
    expect(invoice).not.toHaveProperty('orderId')
  })

  it('sales.invoices.create links no order when none was supplied', async () => {
    const { persisted, ctx } = buildHarness()

    await getCreateHandler().execute(buildInput() as never, ctx)

    expect(persisted).toHaveLength(1)
    expect(persisted[0].order).toBeNull()
  })

  it('captureAfter (loadInvoiceSnapshot) reads the order id off the real relation, not a nonexistent scalar', async () => {
    const { em, ctx } = buildHarness()
    em.findOne = async () => ({
      id: TEST_INVOICE_ID,
      organizationId: TEST_ORG_ID,
      tenantId: TEST_TENANT_ID,
      invoiceNumber: 'INV-1',
      order: { id: TEST_ORDER_ID },
      statusEntryId: null,
      status: null,
      issueDate: null,
      dueDate: null,
      currencyCode: 'USD',
      subtotalNetAmount: '0',
      subtotalGrossAmount: '0',
      discountTotalAmount: '0',
      taxTotalAmount: '0',
      grandTotalNetAmount: '0',
      grandTotalGrossAmount: '0',
      paidTotalAmount: '0',
      outstandingAmount: '0',
      metadata: null,
      customFieldSetId: null,
    })

    const snapshot = await getCreateHandler().captureAfter?.(
      buildInput({ orderId: TEST_ORDER_ID }) as never,
      { invoiceId: TEST_INVOICE_ID },
      ctx,
    )

    expect((snapshot as { invoice: { orderId: string | null } } | null)?.invoice.orderId).toBe(TEST_ORDER_ID)
  })

  it('undoing a delete restores the existing scoped invoice without reinserting its graph', async () => {
    const { em, persisted, markOrmEntityChange, ctx } = buildHarness()
    const deletedAt = new Date(0)
    const invoice = {
      id: TEST_INVOICE_ID,
      organizationId: TEST_ORG_ID,
      tenantId: TEST_TENANT_ID,
      order: { id: TEST_ORDER_ID },
      deletedAt,
      updatedAt: deletedAt,
    }
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(invoice)
    const before = {
      invoice: {
        id: invoice.id,
        organizationId: invoice.organizationId,
        tenantId: invoice.tenantId,
        orderId: TEST_ORDER_ID,
      },
      lines: [{ id: 'retained-invoice-line' }],
    }

    await getDeleteHandler().undo?.({
      logEntry: { payload: { undo: { before } } } as never,
      ctx,
    } as never)

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em, SalesInvoice, { id: TEST_INVOICE_ID, ...scope, deletedAt: { $ne: null } }, {}, scope,
    )
    expect(persisted).toHaveLength(0)
    expect(invoice.deletedAt).toBeNull()
    expect(invoice.updatedAt.getTime()).toBeGreaterThan(deletedAt.getTime())
    expect(invoice.order).toEqual({ id: TEST_ORDER_ID })
    expect(markOrmEntityChange).toHaveBeenCalledTimes(1)
    expect(markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'created',
      entity: invoice,
      identifiers: { id: TEST_INVOICE_ID, ...scope },
      events: undefined,
      indexer: { entityType: 'sales:sales_invoice' },
    }))
  })

  it('rejects delete undo when the scoped soft-deleted invoice is unavailable', async () => {
    const { em, markOrmEntityChange, ctx } = buildHarness()
    const before = { invoice: { id: TEST_INVOICE_ID, ...scope }, lines: [] }
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)

    await expect(getDeleteHandler().undo!({
      input: { id: TEST_INVOICE_ID, ...scope },
      logEntry: { commandPayload: { undo: { before } } },
      ctx,
    })).rejects.toMatchObject({ status: 400, body: { error: 'Document not found.' } })
    expect(em.flush).not.toHaveBeenCalled()
    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })

  it.each([{ tenantId: TEST_ORG_ID }, { organizationId: TEST_TENANT_ID }])(
    'rejects delete undo outside the caller scope before looking up the invoice (%o)',
    async (foreignScope) => {
      const { em, markOrmEntityChange, ctx } = buildHarness()
      const before = { invoice: { id: TEST_INVOICE_ID, ...scope, ...foreignScope }, lines: [] }

      await expect(getDeleteHandler().undo!({
        input: { id: TEST_INVOICE_ID, ...scope },
        logEntry: { commandPayload: { undo: { before } } },
        ctx,
      })).rejects.toMatchObject({ status: 'tenantId' in foreignScope ? 404 : 403 })
      expect(findOneWithDecryption).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(markOrmEntityChange).not.toHaveBeenCalled()
    },
  )

  function storedInvoice(order: { id: string } | null) {
    return {
      id: TEST_INVOICE_ID,
      ...scope,
      invoiceNumber: 'INV-NEW',
      order,
      statusEntryId: null,
      status: null,
      issueDate: null,
      dueDate: null,
      currencyCode: 'USD',
      subtotalNetAmount: '0',
      subtotalGrossAmount: '0',
      discountTotalAmount: '0',
      taxTotalAmount: '0',
      grandTotalNetAmount: '0',
      grandTotalGrossAmount: '0',
      paidTotalAmount: '0',
      outstandingAmount: '0',
      metadata: null,
      customFieldSetId: null,
      deletedAt: null,
    }
  }

  it.each([
    { beforeId: TEST_ORDER_ID, currentOrder: null },
    { beforeId: null, currentOrder: { id: TEST_ORDER_ID } },
    { beforeId: TEST_ORDER_ID, currentOrder: { id: TEST_ORDER_ID } },
  ])('undoing a header update preserves the current order link (before $beforeId, current $currentOrder)', async ({
    beforeId, currentOrder,
  }) => {
    const { em, ctx } = buildHarness()
    const invoice = storedInvoice(currentOrder)
    em.findOne = async () => invoice
    const after = await getCreateHandler().captureAfter!(buildInput() as never, { invoiceId: invoice.id }, ctx) as {
      invoice: Record<string, unknown>
    }
    const before = { ...after, invoice: { ...after.invoice, invoiceNumber: 'INV-OLD', orderId: beforeId } }
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(invoice)

    await getUpdateHandler().undo!({
      input: { id: invoice.id, ...scope },
      logEntry: { commandPayload: { undo: { before, after } } },
      ctx,
    })

    expect(invoice.invoiceNumber).toBe('INV-OLD')
    expect(invoice.order).toBe(currentOrder)
    expect(em.getReference).not.toHaveBeenCalled()
  })

  it('refuses a header update undo when the order link changed after the update', async () => {
    const { em, ctx } = buildHarness()
    const invoice = storedInvoice({ id: TEST_ORDER_ID })
    em.findOne = async () => invoice
    const after = await getCreateHandler().captureAfter!(buildInput() as never, { invoiceId: invoice.id }, ctx) as {
      invoice: Record<string, unknown>
    }
    const staleAfter = { ...after, invoice: { ...after.invoice, orderId: null } }
    const before = { ...staleAfter, invoice: { ...staleAfter.invoice, invoiceNumber: 'INV-OLD' } }

    await expect(getUpdateHandler().undo!({
      input: { id: invoice.id, ...scope },
      logEntry: { commandPayload: { undo: { before, after: staleAfter } } },
      ctx,
    })).rejects.toMatchObject({ status: 409 })
    expect(invoice.invoiceNumber).toBe('INV-NEW')
    expect(invoice.order).toEqual({ id: TEST_ORDER_ID })
  })
})
