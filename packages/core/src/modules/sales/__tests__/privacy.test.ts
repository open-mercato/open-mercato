import { asValue, createContainer } from 'awilix'
import { register as registerCustomers } from '../../customers/di'
import { CustomerPersonProfile } from '../../customers/data/entities'
import type { CustomerPersonLookupServiceLike } from '../lib/privacy'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import privacy from '../privacy'
import {
  SalesCreditMemo,
  SalesDocumentAddress,
  SalesDocumentCreationKey,
  SalesInvoice,
  SalesNote,
  SalesOrder,
  SalesOrderLine,
  SalesPayment,
  SalesQuote,
  SalesQuoteLine,
  SalesReturn,
  SalesShipment,
} from '../data/entities'
import {
  createSalesPrivacyHandler,
  reduceAddressSnapshotForLegalRetention,
  reduceCustomerSnapshotForLegalRetention,
  reduceTaxInfoForLegalRetention,
} from '../lib/privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, opts?: unknown) =>
    em.find(entity, where, opts),
  ),
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, opts?: unknown) =>
    em.findOne(entity, where, opts),
  ),
}))

const commonColumns = ['id', 'tenant_id', 'organization_id', 'created_at', 'updated_at']
const scheduleColumns = ['frequency', 'starts_on', 'anchor_day', 'period_count']

const referenceOnlySchemas = {
  sales_quote_recurrences: [...commonColumns, ...scheduleColumns, 'quote_id'],
  sales_order_recurrences: [
    ...commonColumns, ...scheduleColumns, 'order_id', 'ends_on', 'next_period_index', 'next_invoice_on',
    'status', 'schedule_version', 'cancel_requested_at', 'cancel_effective_on', 'cancel_settlement',
    'cancelled_by_user_id', 'cancel_idempotency_key', 'cancel_result', 'deleted_at',
  ],
  sales_recurring_periods: [
    ...commonColumns, 'order_id', 'period_index', 'period_start', 'period_end', 'invoice_id',
    'billed_factor', 'credit_memo_id', 'credited_factor', 'events_emitted_at',
  ],
}

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'
const PROFILE_ID = '44444444-4444-4444-8444-444444444444'
const ORDER_COMM_ID = '55555555-5555-4555-8555-555555555555'
const ORDER_OPEN_ID = '66666666-6666-4666-8666-666666666666'
const QUOTE_ID = '77777777-7777-4777-8777-777777777777'
const INVOICE_ID = '88888888-8888-4888-8888-888888888888'

describe('recurring Sales privacy classification', () => {
  it.each(Object.entries(referenceOnlySchemas))('requires a new privacy assessment when %s gains fields', (tableName, approvedColumns) => {
    const table = snapshot.tables.find((candidate) => candidate.name === tableName)
    expect(table).toBeDefined()
    if (!table) throw new Error('[internal] Recurrence table is missing from the migration snapshot')

    expect(privacy.exemptTables?.[tableName]).toBeDefined()
    expect(Object.keys(table.columns).sort()).toEqual([...approvedColumns].sort())
    expect(table.columns.tenant_id).toMatchObject({ type: 'uuid', nullable: false })
    expect(table.columns.organization_id).toMatchObject({ type: 'uuid', nullable: false })
  })
})

describe('sales privacy declaration', () => {
  it('validates and covers every snapshot table with zero extras', () => {
    const validated = validatePrivacyDeclaration('sales', privacy)
    const snapshotTables = snapshot.tables.map((t) => t.name).sort()
    const declared = [
      ...validated.dataClasses.flatMap((dc) => dc.tables),
      ...Object.keys(validated.exemptTables ?? {}),
    ].sort()
    expect(declared).toEqual(snapshotTables)
  })
})

describe('sales VAT Art. 226 snapshot reducers', () => {
  it('reduces customerSnapshot to strict allowlist and drops email/phone/contact', () => {
    const reduced = reduceCustomerSnapshotForLegalRetention({
      customer: {
        id: PERSON_ID,
        kind: 'person',
        displayName: 'Jan Kowalski',
        primaryEmail: 'jan@example.com',
        primaryPhone: '+48123456789',
        personProfile: { id: PROFILE_ID, firstName: 'Jan', lastName: 'Kowalski', preferredName: 'Janek' },
        companyProfile: { id: 'c1', legalName: 'Acme Sp. z o.o.', brandName: 'Acme', domain: 'acme.test' },
      },
      contact: { id: PROFILE_ID, firstName: 'Jan', jobTitle: 'CEO', department: 'Exec' },
    })

    expect(reduced).toEqual({
      customer: {
        id: PERSON_ID,
        kind: 'person',
        displayName: 'Jan Kowalski',
        personProfile: { firstName: 'Jan', lastName: 'Kowalski' },
        companyProfile: { legalName: 'Acme Sp. z o.o.' },
      },
    })
  })

  it('reduces addressSnapshot keeping address lines and dropping CRM metadata', () => {
    const reduced = reduceAddressSnapshotForLegalRetention({
      id: 'addr-1',
      name: 'Jan Kowalski',
      purpose: 'billing',
      addressLine1: 'ul. Prosta 1',
      city: 'Warsaw',
      postalCode: '00-001',
      country: 'PL',
      latitude: 52.23,
      longitude: 21.01,
      isPrimary: true,
    })

    expect(reduced).toEqual({
      name: 'Jan Kowalski',
      addressLine1: 'ul. Prosta 1',
      city: 'Warsaw',
      postalCode: '00-001',
      country: 'PL',
    })
  })

  it('reduces taxInfo keeping VAT and tax breakdown only', () => {
    expect(
      reduceTaxInfoForLegalRetention({
        vatId: 'PL1234567890',
        taxRate: 23,
        notes: 'private comment',
      }),
    ).toEqual({
      vatId: 'PL1234567890',
      taxRate: 23,
    })
  })
})

describe('createSalesPrivacyHandler', () => {
  function buildFixture() {
    const commOrder: Record<string, unknown> = {
      id: ORDER_COMM_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      orderNumber: 'ORD-001',
      customerEntityId: PERSON_ID,
      customerContactId: PROFILE_ID,
      customerSnapshot: {
        customer: {
          id: PERSON_ID,
          kind: 'person',
          displayName: 'Jan Kowalski',
          primaryEmail: 'jan@example.com',
          primaryPhone: '+48111222333',
          personProfile: { firstName: 'Jan', lastName: 'Kowalski', preferredName: 'J' },
        },
        contact: { id: PROFILE_ID, firstName: 'Jan', jobTitle: 'Buyer' },
      },
      billingAddressSnapshot: {
        id: 'crm-addr-1',
        addressLine1: 'Main 1',
        city: 'Warsaw',
        purpose: 'billing',
        latitude: 52.2,
        isPrimary: true,
      },
      shippingAddressSnapshot: {
        id: 'crm-addr-2',
        addressLine1: 'Ship 2',
        city: 'Krakow',
        longitude: 19.9,
      },
      taxInfo: { vatId: 'PL123', extra: 'drop-me' },
      comments: 'Please call before delivery',
      internalNotes: 'VIP customer',
      externalReference: 'ext-1',
      customerReference: 'PO-1',
      metadata: { ip: '1.2.3.4' },
      placedAt: new Date('2025-03-10T00:00:00.000Z'),
      createdAt: new Date('2025-03-10T00:00:00.000Z'),
      updatedAt: new Date('2025-03-10T00:00:00.000Z'),
      currencyCode: 'EUR',
      subtotalNetAmount: '100',
      subtotalGrossAmount: '123',
      taxTotalAmount: '23',
      grandTotalNetAmount: '100',
      grandTotalGrossAmount: '123',
    }

    const openOrder: Record<string, unknown> = {
      id: ORDER_OPEN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      orderNumber: 'ORD-002',
      customerEntityId: PERSON_ID,
      customerContactId: null,
      customerSnapshot: { customer: { id: PERSON_ID, displayName: 'Jan Kowalski', primaryEmail: 'jan@example.com' } },
      billingAddressSnapshot: { addressLine1: 'Main 1' },
      shippingAddressSnapshot: null,
      taxInfo: { vatId: 'PL123' },
      comments: 'Draft note',
      internalNotes: 'Draft internal',
      externalReference: 'ext-2',
      customerReference: 'PO-2',
      metadata: { foo: 'bar' },
      placedAt: new Date('2026-01-10T00:00:00.000Z'),
      createdAt: new Date('2026-01-10T00:00:00.000Z'),
      updatedAt: new Date('2026-01-10T00:00:00.000Z'),
      currencyCode: 'EUR',
      subtotalNetAmount: '50',
      subtotalGrossAmount: '50',
      taxTotalAmount: '0',
      grandTotalNetAmount: '50',
      grandTotalGrossAmount: '50',
    }

    const quote: Record<string, unknown> = {
      id: QUOTE_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteNumber: 'QUO-001',
      customerEntityId: null,
      customerContactId: PROFILE_ID,
      customerSnapshot: { customer: { id: PERSON_ID, displayName: 'Jan Kowalski' } },
      billingAddressSnapshot: { addressLine1: 'Main 1' },
      shippingAddressSnapshot: null,
      taxInfo: { vatId: 'PL123' },
      comments: 'Quote comment',
      externalReference: 'q-ext',
      customerReference: 'q-ref',
      acceptanceToken: 'secret-token',
      metadata: { source: 'web' },
      placedAt: null,
      createdAt: new Date('2026-02-01T00:00:00.000Z'),
      updatedAt: new Date('2026-02-01T00:00:00.000Z'),
      currencyCode: 'EUR',
      grandTotalNetAmount: '20',
      grandTotalGrossAmount: '20',
    }

    const invoice = {
      id: INVOICE_ID,
      order: { id: ORDER_COMM_ID },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      invoiceNumber: 'INV-001',
      currencyCode: 'EUR',
      grandTotalNetAmount: '100',
      grandTotalGrossAmount: '123',
      metadata: { issuedBy: 'jan' },
    }
    const failedPayment = {
      id: 'pay-failed',
      order: { id: ORDER_OPEN_ID },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      status: 'failed',
      paymentReference: 'ref-failed',
      amount: '50',
      currencyCode: 'EUR',
      metadata: { cardHolder: 'Jan' },
    }
    const paidPayment = {
      id: 'pay-ok',
      order: { id: ORDER_COMM_ID },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      status: 'captured',
      paymentReference: 'ref-ok',
      amount: '123',
      currencyCode: 'EUR',
      metadata: { cardHolder: 'Jan' },
    }
    const creditMemo = {
      id: 'cm-1',
      order: { id: ORDER_COMM_ID },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      creditMemoNumber: 'CM-001',
      reason: 'Customer Jane complained',
      metadata: { note: 'sensitive' },
      currencyCode: 'EUR',
      grandTotalGrossAmount: '10',
    }
    const commLine = {
      id: 'ol-1',
      order: { id: ORDER_COMM_ID },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      lineNumber: 1,
      name: 'Widget',
      description: 'Engraved for Jan',
      comment: 'Gift note',
      configuration: { engraving: 'Jan' },
      metadata: { custom: true },
      quantity: '1',
      currencyCode: 'EUR',
      totalNetAmount: '100',
      totalGrossAmount: '123',
    }
    const quoteLine = {
      id: 'ql-1',
      quote: { id: QUOTE_ID },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      lineNumber: 1,
      name: 'Service',
      description: 'Quote desc',
      comment: 'Quote line comment',
      configuration: { option: 'x' },
      metadata: { k: 'v' },
      quantity: '1',
      currencyCode: 'EUR',
      totalNetAmount: '20',
      totalGrossAmount: '20',
    }
    const commAddress = {
      id: 'addr-comm',
      order: { id: ORDER_COMM_ID },
      documentId: ORDER_COMM_ID,
      documentKind: 'order',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      addressLine1: 'Main 1',
      customerAddressId: 'crm-addr-1',
      purpose: 'billing',
      latitude: 52.2,
      longitude: 21.0,
      customValues: { gate: '1234' },
    }
    const quoteAddress = {
      id: 'addr-quote',
      quote: { id: QUOTE_ID },
      documentId: QUOTE_ID,
      documentKind: 'quote',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      addressLine1: 'Quote St 2',
    }
    const note = {
      id: 'note-1',
      order: { id: ORDER_COMM_ID },
      contextType: 'order',
      contextId: ORDER_COMM_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      body: 'Call Jan at 555',
      createdAt: new Date('2025-03-11T00:00:00.000Z'),
    }
    const shipment = {
      id: 'ship-1',
      order: { id: ORDER_COMM_ID },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      shipmentNumber: 'SHP-1',
      notesText: 'Leave with neighbor',
      metadata: { phone: '555' },
    }
    const salesReturn = {
      id: 'ret-1',
      order: { id: ORDER_COMM_ID },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      returnNumber: 'RET-1',
      reason: 'Customer moved',
      notes: 'Refund Jan',
    }

    const nativeDeletes: Array<{ entity: unknown; where: Record<string, unknown> }> = []
    const nativeUpdates: Array<{ entity: unknown; where: Record<string, unknown>; data: Record<string, unknown> }> = []
    const flush = jest.fn(async () => {})

    const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === SalesOrder) {
        if (where.id && typeof where.id === 'object' && '$in' in where.id) {
          const ids = (where.id as { $in: string[] }).$in
          return [commOrder, openOrder].filter((o) => ids.includes(o.id as string))
        }
        return [commOrder, openOrder]
      }
      if (entity === SalesQuote) return [quote]
      if (entity === SalesInvoice) return [invoice]
      if (entity === SalesPayment) return [paidPayment, failedPayment]
      if (entity === SalesCreditMemo) return [creditMemo]
      if (entity === SalesOrderLine) return [commLine]
      if (entity === SalesQuoteLine) return [quoteLine]
      if (entity === SalesDocumentAddress) return [commAddress, quoteAddress]
      if (entity === SalesNote) return [note]
      if (entity === SalesShipment) return [shipment]
      if (entity === SalesReturn) return [salesReturn]
      return []
    })

    const em: Record<string, unknown> = {
      find,
      count: jest.fn(async (entity: unknown) => {
        if (entity === SalesOrderLine) return 1
        if (entity === SalesQuoteLine) return 1
        if (entity === SalesPayment) return 2
        if (entity === SalesShipment) return 1
        if (entity === SalesReturn) return 1
        if (entity === SalesDocumentAddress) return 2
        if (entity === SalesNote) return 1
        return 0
      }),
      nativeDelete: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        nativeDeletes.push({ entity, where })
        const ids = (where.id as { $in?: string[] } | undefined)?.$in
        return ids ? ids.length : 1
      }),
      nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
        nativeUpdates.push({ entity, where, data })
        return 0
      }),
      flush,
      fork() {
        return em
      },
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
    }

    const customerPersonLookupService = {
      getProfileId: jest.fn(async () => PROFILE_ID),
    }
    const shippingCarrierService = {
      clearForOrders: jest.fn(async () => [
        { entityType: 'shipping_carriers:carrier_shipment', recordId: 'cs-1', organizationId: ORG_ID },
      ]),
    }
    const attachmentService = {
      listByRecordRefs: jest.fn(async (_scope: unknown, refs: Array<{ entityType: string; recordId: string }>) =>
        refs.map((ref) => ({
          attachmentId: `att-${ref.recordId}`,
          fileName: `${ref.recordId}.pdf`,
          fileSize: 100,
        })),
      ),
      deleteByIds: jest.fn(async () => ({ deleted: 1, skippedShared: [], failedIds: [] })),
    }
    const moduleConfigService = {
      getValue: jest.fn(async () => 1825),
    }

    return {
      em,
      commOrder,
      openOrder,
      quote,
      invoice,
      paidPayment,
      failedPayment,
      creditMemo,
      commLine,
      quoteLine,
      commAddress,
      quoteAddress,
      note,
      shipment,
      salesReturn,
      nativeDeletes,
      nativeUpdates,
      flush,
      customerPersonLookupService,
      shippingCarrierService,
      attachmentService,
      moduleConfigService,
    }
  }

  it('blocks under strict hard_delete when commercial orders exist and mutates nothing', async () => {
    const f = buildFixture()
    const handler = createSalesPrivacyHandler({
      em: f.em as never,
      customerPersonLookupService: f.customerPersonLookupService,
      shippingCarrierService: f.shippingCarrierService,
      attachmentService: f.attachmentService,
      moduleConfigService: f.moduleConfigService,
    })

    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: false },
    )

    expect(res.deleted).toBe(0)
    expect(res.anonymized).toBe(0)
    expect(res.blockers).toEqual([
      expect.objectContaining({
        table: 'sales_orders',
        count: 1,
        reason: 'legal_retention',
        retainedUntil: '2030-03-09',
        canFallbackAnonymize: true,
        requiresRootRef: { kind: 'customers:person', id: PERSON_ID },
      }),
      expect.objectContaining({
        table: 'sales_invoices',
        count: 1,
        reason: 'legal_retention',
        retainedUntil: '2030-03-09',
        canFallbackAnonymize: true,
      }),
      expect.objectContaining({
        table: 'sales_orders',
        count: 1,
        reason: 'referential_integrity',
        requiresRootRef: { kind: 'customers:person', id: PERSON_ID },
      }),
    ])
    expect(f.flush).not.toHaveBeenCalled()
    expect(f.nativeDeletes).toHaveLength(0)
    expect(f.nativeUpdates).toHaveLength(0)
    expect(f.shippingCarrierService.clearForOrders).not.toHaveBeenCalled()
  })

  it('retains commercial and linked orders and hard-deletes eligible quotes during explicit fallback', async () => {
    const f = buildFixture()
    const handler = createSalesPrivacyHandler({
      em: f.em as never,
      customerPersonLookupService: f.customerPersonLookupService,
      shippingCarrierService: f.shippingCarrierService,
      attachmentService: f.attachmentService,
      moduleConfigService: f.moduleConfigService,
    })

    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true },
    )

    expect(res.blockers).toEqual([])
    expect(res.anonymized).toBe(1)
    expect(res.deleted).toBe(4)
    expect(res.retained).toEqual([
      expect.objectContaining({
        table: 'sales_orders',
        count: 1,
        reason: 'legal_retention',
        retainedUntil: '2030-03-09',
        requiresRootRef: { kind: 'customers:person', id: PERSON_ID },
      }),
      expect.objectContaining({
        table: 'sales_invoices',
        count: 1,
        reason: 'legal_retention',
        retainedUntil: '2030-03-09',
      }),
      expect.objectContaining({
        table: 'sales_orders',
        count: 1,
        reason: 'other_party',
        requiresRootRef: { kind: 'customers:person', id: PERSON_ID },
      }),
    ])

    // Commercial order reduced to VAT allowlist
    expect(f.commOrder.customerSnapshot).toEqual({
      customer: {
        id: PERSON_ID,
        kind: 'person',
        displayName: 'Jan Kowalski',
        personProfile: { firstName: 'Jan', lastName: 'Kowalski' },
      },
    })
    expect(f.commOrder.billingAddressSnapshot).toEqual({ addressLine1: 'Main 1', city: 'Warsaw' })
    expect(f.commOrder.shippingAddressSnapshot).toEqual({ addressLine1: 'Ship 2', city: 'Krakow' })
    expect(f.commOrder.taxInfo).toEqual({ vatId: 'PL123' })
    expect(f.commOrder.comments).toBeNull()
    expect(f.commOrder.internalNotes).toBeNull()
    expect(f.commOrder.metadata).toBeNull()
    expect(f.commAddress.customerAddressId).toBeNull()
    expect(f.commAddress.purpose).toBeNull()
    expect(f.commAddress.latitude).toBeNull()
    expect(f.paidPayment.paymentReference).toBe('ref-ok')
    expect(f.paidPayment.metadata).toBeNull()
    expect(f.creditMemo.reason).toBeNull()
    expect(f.shipment.notesText).toBeNull()
    expect(f.salesReturn.reason).toBeNull()

    // Non-commercial order & quote fully anonymized
    expect(f.openOrder.customerSnapshot).toBeNull()
    expect(f.openOrder.billingAddressSnapshot).toBeNull()
    expect(f.failedPayment.paymentReference).toBeNull()
    expect(f.commLine.description).toBeNull()
    expect(res.deletedRefs).toEqual(expect.arrayContaining([
      { entityType: 'sales:sales_quote', recordId: QUOTE_ID, organizationId: ORG_ID },
      { entityType: 'sales:sales_quote_line', recordId: 'ql-1', organizationId: ORG_ID },
    ]))
    expect(f.nativeDeletes).toEqual(expect.arrayContaining([
      { entity: SalesQuote, where: { tenantId: TENANT_ID, organizationId: ORG_ID, id: { $in: [QUOTE_ID] } } },
    ]))
    expect(f.nativeUpdates).toEqual([
      {
        entity: SalesDocumentCreationKey,
        where: { tenantId: TENANT_ID, organizationId: ORG_ID, documentKind: 'quote', documentId: { $in: [QUOTE_ID] }, state: 'created' },
        data: { state: 'removed', updatedAt: expect.any(Date) },
      },
    ])

    // Carrier clearing only for non-commercial orders; commercial order files excluded from filesToDelete
    expect(f.shippingCarrierService.clearForOrders).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [ORDER_OPEN_ID],
      expect.objectContaining({ dryRun: false }),
    )
    expect(res.filesToDelete).toEqual([`att-${ORDER_OPEN_ID}`, `att-${QUOTE_ID}`])
    expect(res.filesToDelete).not.toContain(`att-${ORDER_COMM_ID}`)
    expect(res.filesToDelete).not.toContain(`att-${INVOICE_ID}`)
  })

  it('exports documents and attachments for a person', async () => {
    const f = buildFixture()
    const handler = createSalesPrivacyHandler({
      em: f.em as never,
      customerPersonLookupService: f.customerPersonLookupService,
      attachmentService: f.attachmentService,
    })

    const exported = await handler.exportSubject({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: {},
    })

    expect(exported.sections.map((s) => s.key)).toEqual(
      expect.arrayContaining(['orders', 'quotes', 'order_lines', 'quote_lines', 'invoices', 'notes', 'payments']),
    )
    expect(exported.files?.length).toBeGreaterThan(0)
  })

  it('prunes expired commercial orders and deletes their attachments', async () => {
    const f = buildFixture()
    const handler = createSalesPrivacyHandler({
      em: f.em as never,
      shippingCarrierService: f.shippingCarrierService,
      attachmentService: f.attachmentService,
    })

    const result = await handler.pruneExpired!(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      new Date('2026-01-01T00:00:00.000Z'),
      { dryRun: false, limit: 10 },
    )

    expect(result).toEqual({ deleted: 2, anonymized: 2, done: true })
    expect(f.commOrder.customerEntityId).toBeNull()
    expect(f.commOrder.customerSnapshot).toBeNull()
    expect(f.commOrder.billingAddressSnapshot).toBeNull()
    expect(f.paidPayment.paymentReference).toBeNull()
    expect(f.shippingCarrierService.clearForOrders).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [ORDER_COMM_ID, ORDER_OPEN_ID],
      expect.objectContaining({ dryRun: false }),
    )
    expect(f.attachmentService.deleteByIds).toHaveBeenCalled()
  })
})

describe('sales subject discovery', () => {
  it('resolves multiple contact profiles with one scoped customer query', async () => {
    const secondPersonId = '77555555-5555-4555-8555-555555555555'
    const secondProfileId = '88555555-5555-4555-8555-555555555555'
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const find = jest.fn(async (entity: unknown) => {
      if (entity === CustomerPersonProfile) {
        return [
          { id: PROFILE_ID, entity: { id: PERSON_ID } },
          { id: secondProfileId, entity: { id: secondPersonId } },
        ]
      }
      if (entity === SalesOrder) return [{ customerContactId: PROFILE_ID }]
      if (entity === SalesQuote) return [{ customerContactId: secondProfileId }]
      return []
    })
    const em = { find }
    const container = createContainer().register({ em: asValue(em) })
    registerCustomers(container)
    const handler = createSalesPrivacyHandler({
      em: em as never,
      customerPersonLookupService: container.resolve<CustomerPersonLookupServiceLike>('customerPersonLookupService'),
    })

    await expect(handler.findSubjects(scope, {
      identifiers: [
        { kind: 'person_id', value: PERSON_ID },
        { kind: 'person_id', value: secondPersonId },
      ],
    })).resolves.toEqual([
      { kind: 'customers:person', id: PERSON_ID },
      { kind: 'customers:person', id: secondPersonId },
    ])
    const profileQueries = find.mock.calls.filter(([entity]) => entity === CustomerPersonProfile)
    expect(profileQueries).toEqual([
      [CustomerPersonProfile, { ...scope, entity: { $in: [PERSON_ID, secondPersonId] } }, { fields: ['id', 'entity'] }],
    ])
  })
})
