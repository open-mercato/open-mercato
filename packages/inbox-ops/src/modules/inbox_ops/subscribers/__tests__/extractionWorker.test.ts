/** @jest-environment node */

import handle from '../extractionWorker'
import { InboxEmail, InboxEmailAttachment, InboxProposal, InboxProposalAction, InboxDiscrepancy, InboxSettings } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const mockLogger = jest.requireMock('@open-mercato/shared/lib/logger').createLogger('test') as {
  debug: jest.Mock
  info: jest.Mock
  warn: jest.Mock
  error: jest.Mock
}


const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

const mockRunExtraction = jest.fn()
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/llmProvider', () => ({
  runExtractionWithConfiguredProvider: (...args: unknown[]) => mockRunExtraction(...args),
}))

const mockMatchContacts = jest.fn()
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/contactMatcher', () => ({
  matchContacts: (...args: unknown[]) => mockMatchContacts(...args),
}))

const mockFetchCatalog = jest.fn()
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/catalogLookup', () => ({
  fetchCatalogProductsForExtraction: (...args: unknown[]) => mockFetchCatalog(...args),
}))

const mockValidatePrices = jest.fn()
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/priceValidator', () => ({
  validatePrices: (...args: unknown[]) => mockValidatePrices(...args),
}))

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/extractionPrompt', () => ({
  buildExtractionSystemPrompt: jest.fn(() => Promise.resolve('mock system prompt')),
  // The real builder, spied: the worker decides on its `attachmentTextEmitted` report.
  composeExtractionUserPrompt: jest.fn(
    jest.requireActual('@open-mercato/inbox-ops/modules/inbox_ops/lib/extractionPrompt').composeExtractionUserPrompt,
  ),
  hasVisiblePromptText: jest.requireActual('@open-mercato/inbox-ops/modules/inbox_ops/lib/extractionPrompt').hasVisiblePromptText,
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/constants', () => ({
  REQUIRED_FEATURES_MAP: {
    create_order: 'sales.orders.manage',
    create_quote: 'sales.quotes.manage',
    update_order: 'sales.orders.manage',
    update_shipment: 'sales.shipments.manage',
    create_contact: 'customers.people.manage',
    create_product: 'catalog.products.manage',
    link_contact: 'customers.people.manage',
    log_activity: 'customers.activities.manage',
    draft_reply: 'inbox_ops.replies.send',
  },
}))

const mockEmitInboxOpsEvent = jest.fn()
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/events', () => ({
  emitInboxOpsEvent: (...args: unknown[]) => mockEmitInboxOpsEvent(...args),
}))

const mockCreateMessageRecordForEmail = jest.fn()
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/messagesIntegration', () => ({
  createMessageRecordForEmail: (...args: unknown[]) => mockCreateMessageRecordForEmail(...args),
}))

const mockNativeUpdate = jest.fn()
const mockFindOne = jest.fn()
const mockFlush = jest.fn()
const mockCreate = jest.fn()
const mockPersist = jest.fn()

const mockEm = {
  fork: jest.fn(),
  nativeUpdate: mockNativeUpdate,
  begin: jest.fn(),
  rollback: jest.fn(),
  commit: jest.fn(),
  findOne: mockFindOne,
  find: jest.fn(),
  create: mockCreate,
  persist: mockPersist,
  flush: mockFlush,
}

const MockSalesOrder = class {} as any
const MockSalesChannel = class {} as any
const MockCatalogProduct = class {} as any
const MockCatalogProductPrice = class {} as any
const MockCustomerEntity = class {} as any
const MockCustomerAddress = class {}

const mockCtx = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'SalesOrder') return MockSalesOrder
    if (token === 'SalesChannel') return MockSalesChannel
    if (token === 'CatalogProduct') return MockCatalogProduct
    if (token === 'CatalogProductVariant') return undefined
    if (token === 'CatalogProductPrice') return MockCatalogProductPrice
    if (token === 'CustomerEntity') return MockCustomerEntity
    if (token === 'CustomerAddress') return MockCustomerAddress
    throw new Error(`Unknown DI token: ${token}`)
  }),
}

const VALID_ORDER_PAYLOAD = JSON.stringify({
  customerName: 'John Doe',
  channelId: '123e4567-e89b-4d56-a456-426614174000',
  currencyCode: 'EUR',
  lineItems: [{ productName: 'Widget', quantity: '10' }],
})

function makeExtractionResult(overrides?: Record<string, unknown>) {
  return {
    summary: 'Customer wants to order 10 widgets',
    participants: [
      { name: 'John Doe', email: 'john@example.com', role: 'buyer' },
    ],
    proposedActions: [
      {
        actionType: 'create_order',
        description: 'Create order for 10 widgets',
        confidence: 0.9,
        payloadJson: VALID_ORDER_PAYLOAD,
      },
    ],
    discrepancies: [],
    draftReplies: [],
    confidence: 0.9,
    detectedLanguage: 'en',
    possiblyIncomplete: false,
    ...overrides,
  }
}

function makeEmail(overrides?: Record<string, unknown>) {
  return {
    id: 'email-1',
    status: 'processing',
    rawText: 'Hello, I would like to order 10 widgets. Best regards, John',
    rawHtml: null,
    cleanedText: 'Hello, I would like to order 10 widgets.',
    subject: 'Order request',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    detectedLanguage: null,
    forwardedByAddress: 'john@example.com',
    forwardedByName: 'John Doe',
    replyTo: null,
    messageId: '<msg-001@example.com>',
    emailReferences: null,
    threadMessages: [
      {
        from: { name: 'John Doe', email: 'john@example.com' },
        to: [{ name: 'Ops', email: 'ops@example.com' }],
        date: new Date().toISOString(),
        body: 'Hello, I would like to order 10 widgets.',
        contentType: 'text',
        isForwarded: false,
      },
    ],
    ...overrides,
  }
}

const basePayload = {
  emailId: 'email-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  forwardedByAddress: 'john@example.com',
  subject: 'Order request',
}

describe('extractionWorker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockNativeUpdate.mockReset()
    mockEm.fork.mockReturnValue(mockEm)
    mockFlush.mockResolvedValue(undefined)
    mockEmitInboxOpsEvent.mockResolvedValue(undefined)
    mockCreateMessageRecordForEmail.mockResolvedValue(null)
    mockCreate.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({ ...data }))
    mockMatchContacts.mockResolvedValue([])
    mockFetchCatalog.mockResolvedValue([])
    mockValidatePrices.mockResolvedValue([])
    mockFindOneWithDecryption.mockResolvedValue(null)
    mockFindWithDecryption.mockResolvedValue([])
  })

  describe('race condition handling', () => {
    it('exits silently when another worker already claimed the email (nativeUpdate returns 0)', async () => {
      mockNativeUpdate.mockResolvedValue(0)

      await handle(basePayload, mockCtx as any)

      expect(mockNativeUpdate).toHaveBeenCalledWith(
        InboxEmail,
        { id: 'email-1', tenantId: 'tenant-1', organizationId: 'org-1', status: 'received', deletedAt: null, isActive: true },
        expect.objectContaining({ status: 'processing', updatedAt: expect.any(Date), metadata: expect.anything() }),
      )
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockFlush).not.toHaveBeenCalled()
    })

    it('releases the claim for redelivery when the first read fails', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockRejectedValueOnce(new Error('interrupted read'))
      await expect(handle(basePayload, mockCtx)).rejects.toThrow('interrupted read')
      expect(mockNativeUpdate).toHaveBeenLastCalledWith(InboxEmail,
        expect.objectContaining({ status: 'processing', deletedAt: null }),
        expect.objectContaining({ status: 'received' }))
      mockFindOneWithDecryption.mockResolvedValueOnce(makeEmail({ rawText: '' }))
      await handle(basePayload, mockCtx)
      expect(mockFindOneWithDecryption.mock.calls.filter(([, entity]) => entity === InboxEmail)).toHaveLength(2)
    })

    it('rolls back publication if deleted or reclaimed during extraction', async () => {
      mockNativeUpdate.mockResolvedValueOnce(1).mockResolvedValueOnce(0)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeEmail())
      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult({ proposedActions: [], participants: [] }), totalTokens: 10, modelWithProvider: 'test',
      })
      await handle(basePayload, mockCtx)
      expect(mockNativeUpdate.mock.calls[1][1]).toMatchObject({ status: 'processing', deletedAt: null })
      expect(mockEm.rollback).toHaveBeenCalled()
      expect(mockFlush).not.toHaveBeenCalled()
      expect(mockEmitInboxOpsEvent).not.toHaveBeenCalled()
    })

    it('proceeds when nativeUpdate claims the email (returns 1)', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce({
        id: 'email-1',
        status: 'processing',
        rawText: '',
        rawHtml: null,
        cleanedText: '',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      await handle(basePayload, mockCtx as any)

      expect(mockNativeUpdate).toHaveBeenCalledWith(
        InboxEmail,
        { id: 'email-1', tenantId: 'tenant-1', organizationId: 'org-1', status: 'received', deletedAt: null, isActive: true },
        expect.objectContaining({ status: 'processing', updatedAt: expect.any(Date), metadata: expect.anything() }),
      )
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        mockEm,
        InboxEmail,
        expect.objectContaining({ id: 'email-1', deletedAt: null, tenantId: 'tenant-1', organizationId: 'org-1' }),
        undefined,
        expect.objectContaining({ tenantId: 'tenant-1' }),
      )
    })

    it('exits when email not found after claiming', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(null)

      mockLogger.error.mockClear()
      const consoleSpy = mockLogger.error

      await handle(
        { ...basePayload, emailId: 'email-missing' },
        mockCtx as any,
      )

      expect(consoleSpy).toHaveBeenCalledWith(
        'Email not found',
        { emailId: 'email-missing' },
      )
      consoleSpy.mockRestore()
    })
  })

  describe('full pipeline — happy path', () => {
    it('creates proposal with actions and updates email status to processed', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      mockMatchContacts.mockResolvedValueOnce([
        {
          participant: { name: 'John Doe', email: 'john@example.com', role: 'buyer' },
          match: { contactId: 'contact-1', contactType: 'person', confidence: 0.95 },
        },
      ])

      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult(),
        totalTokens: 150,
        modelWithProvider: 'anthropic:test-model',
      })

      await handle(basePayload, mockCtx as any)

      expect(mockCreate).toHaveBeenCalledWith(
        InboxProposal,
        expect.objectContaining({
          summary: 'Customer wants to order 10 widgets',
          confidence: '0.90',
          status: 'pending',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      )

      expect(mockCreate).toHaveBeenCalledWith(
        InboxProposalAction,
        expect.objectContaining({
          actionType: 'create_order',
          description: 'Create order for 10 widgets',
          status: 'pending',
        }),
      )

      expect(email.status).toBe('processed')

      expect(mockEmitInboxOpsEvent).toHaveBeenCalledWith(
        'inbox_ops.email.processed',
        expect.objectContaining({ emailId: 'email-1' }),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
      expect(mockEmitInboxOpsEvent).toHaveBeenCalledWith(
        'inbox_ops.proposal.created',
        expect.objectContaining({
          emailId: 'email-1',
          actionCount: 3,
        }),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
    })
  })

  describe('LLM failure', () => {
    it('sets email status to failed and emits email.failed event', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      mockRunExtraction.mockRejectedValueOnce(new Error('API rate limit exceeded'))

      await handle(basePayload, mockCtx as any)

      expect(email.status).toBe('failed')
      expect(email.processingError).toBe('LLM extraction failed')
      expect(email.processingError).not.toContain('API rate limit exceeded')
      expect(mockFlush).toHaveBeenCalled()
      expect(mockEmitInboxOpsEvent).toHaveBeenCalledWith(
        'inbox_ops.email.failed',
        expect.objectContaining({
          emailId: 'email-1',
          error: 'LLM extraction failed',
        }),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
    })
  })

  describe('low confidence', () => {
    it('sets email status to needs_review when confidence is below threshold', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult({ confidence: 0.3 }),
        totalTokens: 100,
        modelWithProvider: 'anthropic:test-model',
      })

      await handle(basePayload, mockCtx as any)

      expect(email.status).toBe('needs_review')
    })
  })

  describe('empty text', () => {
    it('sets email status to failed when email has no text content', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail({ rawText: '', rawHtml: null, cleanedText: '' })
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      await handle(basePayload, mockCtx as any)

      expect(email.status).toBe('failed')
      expect(email.processingError).toContain('No text content')
      expect(mockRunExtraction).not.toHaveBeenCalled()
    })
  })

  describe('order matching and review checks', () => {
    const basic = {
      customerName: 'Buyer', customerEmail: 'buyer@example.com', currencyCode: 'USD',
      lineItems: [{ productName: 'Widget', quantity: 2, unitPrice: 1 }],
    }
    const extracted = (actionType: string, payload: Record<string, unknown>) => ({
      actionType, description: actionType, confidence: 0.9, payloadJson: JSON.stringify(payload),
    })
    const rows = (entity: unknown) => mockCreate.mock.calls.filter(([cls]) => cls === entity).map(([, row]) => row)

    async function run(proposedActions: ReturnType<typeof extracted>[], other = {}, headers = {}) {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail({ forwardedByAddress: 'staff@example.com', ...headers })
      mockFindOneWithDecryption.mockResolvedValueOnce(email).mockResolvedValueOnce(null)
        .mockImplementation(async (_manager, entity) => ({ id: entity === MockCustomerAddress ? 'address' : 'channel' }))
      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult({ participants: [], proposedActions, ...other }), totalTokens: 50, modelWithProvider: 'test',
      })
      await handle(basePayload, mockCtx)
      expect(email.status).toBe('processed')
      return rows(InboxProposalAction)
    }

    it.each([
      ['action count', Array(21).fill(extracted('create_order', basic))],
      ['line count', [extracted('create_order', { ...basic, lineItems: Array(101).fill(basic.lineItems[0]) })]],
      ['payload encoding', [{ ...extracted('create_order', basic), payloadJson: 'opaque' }]],
    ] as const)('rejects invalid provider %s before starting enrichment', async (_label, proposedActions) => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)
      mockRunExtraction.mockResolvedValueOnce({ object: makeExtractionResult({ proposedActions }) })
      await handle(basePayload, mockCtx)
      expect(email.status).toBe('failed')
      expect(rows(InboxProposalAction)).toEqual([])
      expect(mockValidatePrices).not.toHaveBeenCalled()
    })

    it.each([1, 20])('uses one channel, address and order-reference query for %i orders', async (size) => {
      mockMatchContacts.mockResolvedValueOnce([{
        participant: { name: basic.customerName, email: basic.customerEmail },
        match: { contactId: 'buyer', contactType: 'person', confidence: 1, contactName: basic.customerName },
      }])
      mockFindWithDecryption.mockImplementation(async (_manager, entity) => entity === MockSalesOrder
        ? [{ id: 'existing', orderNumber: 'SO-1', customerReference: 'PO-1' }] : [])
      const actions = await run(Array.from({ length: size }, (_, i) =>
        extracted('create_order', { ...basic, customerReference: i % 2 ? 'PO-2' : ' PO-1 ' }),
      ))
      const orders = actions.filter((a) => a.actionType === 'create_order')
      expect(orders).toHaveLength(size)
      expect(orders.every((a) => a.payload.billingAddressId === 'address' && a.payload.channelId === 'channel')).toBe(true)
      for (const entity of [MockSalesChannel, MockCustomerAddress]) {
        expect(mockFindOneWithDecryption.mock.calls.filter(([, cls]) => cls === entity)).toHaveLength(1)
      }
      const lookups = mockFindWithDecryption.mock.calls.filter(([, cls]) => cls === MockSalesOrder)
      expect(lookups).toHaveLength(1)
      expect(lookups[0][2]).toEqual({
        tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null,
        customerReference: { $in: size === 1 ? ['PO-1'] : ['PO-1', 'PO-2'] },
      })
      const duplicates = rows(InboxDiscrepancy).filter((issue) => issue.type === 'duplicate_order')
      expect(duplicates.map((d) => d.actionId)).toEqual(orders.filter((_, i) => i % 2 === 0).map((a) => a.id))
    })

    it.each([false, true])('puts a detailed company before its people, person first in model=%s', async (personFirst) => {
      const company = extracted('create_contact', { type: 'company', name: 'Acme', email: 'sales@acme.com', phone: '12345' })
      const person = extracted('create_contact', { type: 'person', name: 'Ann Lee', companyName: 'ACME' })
      const actions = await run(personFirst ? [person, company] : [company, person])
      expect(actions.map(({ payload }) => payload)).toEqual([JSON.parse(company.payloadJson), JSON.parse(person.payloadJson)])
    })

    it('validates the final forwarded order with its actual buyer, product and channel', async () => {
      mockMatchContacts.mockResolvedValueOnce(['staff', 'buyer'].map((name) => ({
        participant: { name, email: name + '@example.com' },
        match: { contactId: name, contactType: 'person', confidence: 1, contactName: name },
      })))
      mockFetchCatalog.mockResolvedValueOnce([
        { id: 'plus', name: 'Widget Plus', sku: 'P' }, { id: 'exact', name: 'Widget', sku: 'W' },
      ])
      const order = { ...basic, lineItems: [{ ...basic.lineItems[0], sku: 'W' }] }
      const actions = await run([extracted('create_order', order)], {}, { subject: 'Fwd: PO' })
      const saved = actions.find((a) => a.actionType === 'create_order').payload
      expect(saved).toMatchObject({
        customerEntityId: 'buyer', resolvedCustomerName: 'buyer', channelId: 'channel',
        lineItems: [{ productId: 'exact', sku: 'W', unitPrice: '1', quantity: '2' }],
      })
      expect(mockValidatePrices.mock.calls.at(-1)[1][0].payload).toEqual(saved)
    })

    it('checks a pasted buyer missing from participants without inheriting the employee identity', async () => {
      mockMatchContacts.mockResolvedValueOnce([{
        participant: { name: 'Employee', email: 'staff@example.com' }, match: { contactId: 'staff' },
      }])
      const actions = await run([extracted('create_order', basic)], {}, { toAddress: 'text-extract' })
      expect(mockMatchContacts.mock.calls.at(-1)[1]).toEqual([
        { name: 'Buyer', email: 'buyer@example.com', role: 'buyer' },
      ])
      expect(actions.find((a) => a.actionType === 'create_order').payload.customerEntityId).toBeUndefined()
    })

    it.each([false, true])('keeps checks on their source orders after company removal, draft=%s', async (draft) => {
      const actions = await run([
        extracted('create_contact', { type: 'company', name: 'Acme' }),
        extracted('create_contact', { type: 'person', name: 'Ann Lee', companyName: 'Acme' }),
        extracted('create_order', basic),
        extracted('create_quote', { ...basic, lineItems: [{ productName: 'Second', quantity: '1' }] }),
      ], {
        draftReplies: draft ? [{ to: basic.customerEmail, subject: 'Reply', body: 'Text' }] : [],
        discrepancies: [{ actionIndex: 3, description: 'Check date', type: 'date_conflict', severity: 'error' }],
      })
      const issues = rows(InboxDiscrepancy)
      const order = actions.find((a) => a.actionType === 'create_order')
      const quote = actions.find((a) => a.actionType === 'create_quote')
      expect(issues.find((d) => d.foundValue === 'Widget').actionId).toBe(order.id)
      expect(issues.find((d) => d.foundValue === 'Second').actionId).toBe(quote.id)
      expect(issues.find((d) => d.type === 'date_conflict').actionId).toBe(quote.id)
    })

    it('merges repeated lines with a model product but keeps distinct SKUs', async () => {
      const actions = await run([
        extracted('create_order', { ...basic, lineItems: ['R', 'R', 'B'].map((sku) => ({ ...basic.lineItems[0], sku })) }),
        extracted('create_product', { title: 'Widget', sku: 'R', description: 'Red' }),
        extracted('create_product', { title: 'Widget', sku: 'R' }),
      ])
      expect(actions.slice(0, 2).map((a) => a.payload)).toMatchObject([{ sku: 'R', description: 'Red' }, { sku: 'B' }])
      expect(actions.filter((a) => a.actionType === 'create_product')).toHaveLength(2)
    })

    it('queries products outside the prompt sample before creating an item', async () => {
      mockFetchCatalog.mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => ({ id: String(i), name: 'Other ' + i })))
      mockFindWithDecryption.mockResolvedValueOnce([{ id: 'older', title: 'Widget', sku: 'W' }])
      const actions = await run([extracted('create_product', { title: 'Widget' }), extracted('create_order', basic)], {
        discrepancies: [{ actionIndex: 1, type: 'product_not_found', description: 'Missing from sample', severity: 'error' }],
      })
      expect(rows(InboxDiscrepancy).filter((d) => d.type === 'product_not_found')).toHaveLength(0)
      expect(actions.filter((a) => a.actionType === 'create_product')).toHaveLength(0)
      expect(actions.find((a) => a.actionType === 'create_order').payload.lineItems[0].productId).toBe('older')
      expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
      expect(mockFindWithDecryption.mock.calls[0][3]).toBeUndefined()
    })
  })

  describe('duplicate order detection', () => {
    it('creates duplicate_order discrepancy when customerReference matches existing order', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)
      mockFindOneWithDecryption.mockResolvedValueOnce(null) // InboxSettings

      const payloadWithRef = JSON.stringify({
        customerName: 'John Doe',
        channelId: '123e4567-e89b-4d56-a456-426614174000',
        currencyCode: 'EUR',
        customerReference: 'PO-2026-001',
        lineItems: [{ productName: 'Widget', quantity: '10' }],
      })

      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult({
          proposedActions: [
            {
              actionType: 'create_order',
              description: 'Create order for 10 widgets',
              confidence: 0.9,
              payloadJson: payloadWithRef,
            },
          ],
        }),
        totalTokens: 150,
        modelWithProvider: 'anthropic:test-model',
      })

      // Channel enrichment precedes validation of the saved order.
      mockFindOneWithDecryption.mockResolvedValueOnce(null)
      mockFindWithDecryption.mockResolvedValueOnce([]).mockResolvedValueOnce([{
        id: 'existing-order-1',
        orderNumber: 'ORD-500',
        customerReference: 'PO-2026-001',
      }])

      await handle(basePayload, mockCtx as any)

      expect(mockCreate).toHaveBeenCalledWith(
        InboxDiscrepancy,
        expect.objectContaining({
          type: 'duplicate_order',
          severity: 'error',
          description: 'inbox_ops.discrepancy.desc.duplicate_order_reference',
        }),
      )
    })
  })

  describe('unknown contact discrepancy', () => {
    it('creates unknown_contact discrepancy when no contact match found', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      mockMatchContacts.mockResolvedValueOnce([
        {
          participant: { name: 'Unknown Person', email: 'unknown@example.com', role: 'buyer' },
          match: null,
        },
      ])

      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult({
          participants: [
            { name: 'Unknown Person', email: 'unknown@example.com', role: 'buyer' },
          ],
        }),
        totalTokens: 100,
        modelWithProvider: 'anthropic:test-model',
      })

      await handle(basePayload, mockCtx as any)

      expect(mockCreate).toHaveBeenCalledWith(
        InboxDiscrepancy,
        expect.objectContaining({
          type: 'unknown_contact',
          severity: 'warning',
          description: 'inbox_ops.discrepancy.desc.no_matching_contact',
          foundValue: 'unknown@example.com',
        }),
      )
    })
  })

  describe('discrepancy action association', () => {
    it('associates product_not_found discrepancy with the order action, not auto-generated contact actions', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      // Unmatched contact → triggers auto create_contact action (prepended before order)
      mockMatchContacts.mockResolvedValueOnce([
        {
          participant: { name: 'John Doe', email: 'john@example.com', role: 'buyer' },
          match: null,
        },
      ])

      // Catalog has no products → line item won't match → product_not_found discrepancy
      mockFetchCatalog.mockResolvedValueOnce([])

      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult({
          participants: [
            { name: 'John Doe', email: 'john@example.com', role: 'buyer' },
          ],
          discrepancies: [
            {
              actionIndex: 0,
              type: 'currency_mismatch',
              severity: 'warning',
              description: 'EUR vs USD',
            },
          ],
        }),
        totalTokens: 150,
        modelWithProvider: 'anthropic:test-model',
      })

      await handle(basePayload, mockCtx as any)

      // Collect all InboxDiscrepancy create calls
      const discrepancyCalls = mockCreate.mock.calls
        .filter(([entity]: [unknown]) => entity === InboxDiscrepancy)
        .map(([, data]: [unknown, Record<string, unknown>]) => data)

      // product_not_found should point to the order action, not the create_contact
      const productDiscrepancy = discrepancyCalls.find(
        (d: Record<string, unknown>) => d.type === 'product_not_found',
      )
      expect(productDiscrepancy).toBeDefined()

      // currency_mismatch from LLM (actionIndex: 0) should also point to the order, not contact
      const currencyDiscrepancy = discrepancyCalls.find(
        (d: Record<string, unknown>) => d.type === 'currency_mismatch',
      )
      expect(currencyDiscrepancy).toBeDefined()

      // The order action creates with actionType 'create_order'
      const orderActionCall = mockCreate.mock.calls.find(
        ([entity, data]: [unknown, Record<string, unknown>]) =>
          entity === InboxProposalAction && data.actionType === 'create_order',
      )
      expect(orderActionCall).toBeDefined()
      const orderActionId = orderActionCall[1].id

      // Both discrepancies should reference the order action's ID
      if (productDiscrepancy) {
        expect(productDiscrepancy.actionId).toBe(orderActionId)
      }
      if (currencyDiscrepancy) {
        expect(currencyDiscrepancy.actionId).toBe(orderActionId)
      }
    })
  })

  describe('LLM-discovered participant create_contact', () => {
    it('generates create_contact action for unmatched participant discovered by LLM but not in email headers', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      // Header-based contact matching only finds John (the sender)
      mockMatchContacts.mockResolvedValueOnce([
        {
          participant: { name: 'John Doe', email: 'john@example.com', role: 'buyer' },
          match: { contactId: 'contact-1', contactType: 'person', confidence: 1.0 },
        },
      ])

      // LLM discovers an additional participant (Arjun) from the email body
      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult({
          participants: [
            { name: 'John Doe', email: 'john@example.com', role: 'buyer' },
            { name: 'Arjun Patel', email: 'arjun@example.com', role: 'buyer' },
          ],
          proposedActions: [
            {
              actionType: 'create_order',
              description: 'Create order',
              confidence: 0.9,
              payloadJson: VALID_ORDER_PAYLOAD,
            },
          ],
        }),
        totalTokens: 150,
        modelWithProvider: 'anthropic:test-model',
      })

      await handle(basePayload, mockCtx as any)

      // Should create a create_contact action for Arjun (LLM-discovered, not in headers)
      const createContactCalls = mockCreate.mock.calls
        .filter(([entity, data]: [unknown, Record<string, unknown>]) =>
          entity === InboxProposalAction && data.actionType === 'create_contact',
        )
        .map(([, data]: [unknown, Record<string, unknown>]) => data)

      const arjunAction = createContactCalls.find((d: Record<string, unknown>) => {
        const payload = d.payload as Record<string, unknown>
        return payload?.email === 'arjun@example.com'
      })

      expect(arjunAction).toBeDefined()
      expect((arjunAction!.payload as Record<string, unknown>).name).toBe('Arjun Patel')

      // Should also create an unknown_contact discrepancy for Arjun
      const discrepancyCalls = mockCreate.mock.calls
        .filter(([entity]: [unknown]) => entity === InboxDiscrepancy)
        .map(([, data]: [unknown, Record<string, unknown>]) => data)

      const arjunDiscrepancy = discrepancyCalls.find(
        (d: Record<string, unknown>) =>
          d.type === 'unknown_contact' && d.foundValue === 'arjun@example.com',
      )
      expect(arjunDiscrepancy).toBeDefined()
    })
  })

  describe('partial forward detection', () => {
    it('marks proposal as possiblyIncomplete for RE: subject with single thread message', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail({
        subject: 'RE: Order confirmation',
        threadMessages: [
          {
            from: { name: 'John', email: 'john@example.com' },
            to: [{ name: 'Ops', email: 'ops@example.com' }],
            date: new Date().toISOString(),
            body: 'Partial content',
            contentType: 'text',
            isForwarded: false,
          },
        ],
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult({ possiblyIncomplete: false }),
        totalTokens: 100,
        modelWithProvider: 'anthropic:test-model',
      })

      await handle(basePayload, mockCtx as any)

      expect(mockCreate).toHaveBeenCalledWith(
        InboxProposal,
        expect.objectContaining({
          possiblyIncomplete: true,
        }),
      )
    })
  })

  describe('hallucinated productId clearing', () => {
    it('generates create_product action when LLM hallucinates a productId not in catalog', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      // Contact matches: John is known
      mockMatchContacts.mockResolvedValueOnce([
        {
          participant: { name: 'John Doe', email: 'john@example.com', role: 'buyer' },
          match: { contactId: 'contact-1', contactType: 'person', confidence: 1.0 },
        },
      ])

      // Catalog has one product
      const realProductId = '11111111-1111-1111-1111-111111111111'
      mockFetchCatalog.mockResolvedValueOnce([
        { id: realProductId, name: 'Widget', sku: 'WDG-001' },
      ])

      // LLM returns an order with a hallucinated productId for "Silk Scarf"
      const hallucinatedProductId = '99999999-9999-9999-9999-999999999999'
      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult({
          proposedActions: [
            {
              actionType: 'create_order',
              description: 'Create order',
              confidence: 0.9,
              payloadJson: JSON.stringify({
                customerName: 'John Doe',
                channelId: '123e4567-e89b-4d56-a456-426614174000',
                currencyCode: 'EUR',
                lineItems: [
                  { productName: 'Widget', quantity: '5', productId: realProductId },
                  { productName: 'Silk Scarf', quantity: '2', productId: hallucinatedProductId },
                ],
              }),
            },
          ],
          discrepancies: [
            {
              actionIndex: 0,
              type: 'product_not_found',
              severity: 'error',
              description: 'Product "Silk Scarf" not found',
              foundValue: 'Silk Scarf',
            },
          ],
        }),
        totalTokens: 200,
        modelWithProvider: 'anthropic:test-model',
      })

      await handle(basePayload, mockCtx as any)

      // Should generate a create_product action for Silk Scarf
      const createProductCalls = mockCreate.mock.calls
        .filter(([entity, data]: [unknown, Record<string, unknown>]) =>
          entity === InboxProposalAction && data.actionType === 'create_product',
        )
        .map(([, data]: [unknown, Record<string, unknown>]) => data)

      expect(createProductCalls.length).toBe(1)
      const productPayload = createProductCalls[0].payload as Record<string, unknown>
      expect(productPayload.title).toBe('Silk Scarf')

      // Should have a product_not_found discrepancy from step 6c (auto-generated)
      const discrepancyCalls = mockCreate.mock.calls
        .filter(([entity]: [unknown]) => entity === InboxDiscrepancy)
        .map(([, data]: [unknown, Record<string, unknown>]) => data)

      const productNotFound = discrepancyCalls.filter(
        (d: Record<string, unknown>) => d.type === 'product_not_found',
      )
      expect(productNotFound.length).toBeGreaterThanOrEqual(1)
    })
  })

  describe('draft replies', () => {
    it('creates draft_reply actions from extraction output', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult({
          proposedActions: [],
          draftReplies: [
            {
              to: 'john@example.com',
              toName: 'John Doe',
              subject: 'Re: Order request',
              body: 'Thank you for your inquiry. We can fulfill your order.',
            },
          ],
        }),
        totalTokens: 100,
        modelWithProvider: 'anthropic:test-model',
      })

      await handle(basePayload, mockCtx as any)

      expect(mockCreate).toHaveBeenCalledWith(
        InboxProposalAction,
        expect.objectContaining({
          actionType: 'draft_reply',
          payload: expect.objectContaining({
            to: 'john@example.com',
            subject: 'Re: Order request',
          }),
          requiredFeature: 'inbox_ops.replies.send',
        }),
      )
    })
  })

  describe('working language', () => {
    it('defaults workingLanguage to "en" when no InboxSettings found', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      // First call returns email, second (InboxSettings) returns null
      mockFindOneWithDecryption.mockResolvedValueOnce(email)
      mockFindOneWithDecryption.mockResolvedValueOnce(null)

      mockMatchContacts.mockResolvedValueOnce([])
      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult(),
        totalTokens: 100,
        modelWithProvider: 'anthropic:test-model',
      })

      const { buildExtractionSystemPrompt } = require('@open-mercato/inbox-ops/modules/inbox_ops/lib/extractionPrompt')

      await handle(basePayload, mockCtx as any)

      expect(buildExtractionSystemPrompt).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        undefined,
        'en',
      )

      expect(mockCreate).toHaveBeenCalledWith(
        InboxProposal,
        expect.objectContaining({ workingLanguage: 'en' }),
      )
    })

    it('passes workingLanguage from InboxSettings to prompt and proposal', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      // First call returns email, second returns settings with German
      mockFindOneWithDecryption.mockResolvedValueOnce(email)
      mockFindOneWithDecryption.mockResolvedValueOnce({ workingLanguage: 'de' })

      mockMatchContacts.mockResolvedValueOnce([])
      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult(),
        totalTokens: 100,
        modelWithProvider: 'anthropic:test-model',
      })

      const { buildExtractionSystemPrompt } = require('@open-mercato/inbox-ops/modules/inbox_ops/lib/extractionPrompt')

      await handle(basePayload, mockCtx as any)

      expect(buildExtractionSystemPrompt).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        undefined,
        'de',
      )

      expect(mockCreate).toHaveBeenCalledWith(
        InboxProposal,
        expect.objectContaining({ workingLanguage: 'de' }),
      )
    })

    it('queries InboxSettings with correct scope filters', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)
      mockFindOneWithDecryption.mockResolvedValueOnce(null)

      mockMatchContacts.mockResolvedValueOnce([])
      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult(),
        totalTokens: 100,
        modelWithProvider: 'anthropic:test-model',
      })

      await handle(basePayload, mockCtx as any)

      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        mockEm,
        InboxSettings,
        { organizationId: 'org-1', tenantId: 'tenant-1', deletedAt: null },
        undefined,
        { organizationId: 'org-1', tenantId: 'tenant-1' },
      )
    })
  })

  describe('messages integration', () => {
    it('calls createMessageRecordForEmail with correct data after successful extraction', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      mockMatchContacts.mockResolvedValueOnce([])
      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult(),
        totalTokens: 100,
        modelWithProvider: 'anthropic:test-model',
      })

      await handle(basePayload, mockCtx as any)

      expect(mockCreateMessageRecordForEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'email-1',
          subject: 'Order request',
          cleanedText: 'Hello, I would like to order 10 widgets.',
          forwardedByAddress: 'john@example.com',
          forwardedByName: 'John Doe',
        }),
        expect.objectContaining({
          scope: expect.objectContaining({
            tenantId: 'tenant-1',
            organizationId: 'org-1',
          }),
        }),
      )
    })

    it('does not call createMessageRecordForEmail when extraction fails', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      mockRunExtraction.mockRejectedValueOnce(new Error('LLM timeout'))

      await handle(basePayload, mockCtx as any)

      expect(mockCreateMessageRecordForEmail).not.toHaveBeenCalled()
    })

    it('continues processing when messages integration fails', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail()
      mockFindOneWithDecryption.mockResolvedValueOnce(email)

      mockMatchContacts.mockResolvedValueOnce([])
      mockRunExtraction.mockResolvedValueOnce({
        object: makeExtractionResult(),
        totalTokens: 100,
        modelWithProvider: 'anthropic:test-model',
      })

      mockCreateMessageRecordForEmail.mockRejectedValueOnce(new Error('Command bus unavailable'))

      mockLogger.error.mockClear()
      const consoleSpy = mockLogger.error

      await handle(basePayload, mockCtx as any)

      expect(email.status).toBe('processed')
      expect(mockEmitInboxOpsEvent).toHaveBeenCalledWith(
        'inbox_ops.email.processed',
        expect.objectContaining({ emailId: 'email-1' }),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )

      consoleSpy.mockRestore()
    })
  })

  describe('attachments (Phase 2)', () => {
    const PDF_ID = '11111111-1111-4111-8111-111111111111'
    const IMAGE_ID = '22222222-2222-4222-8222-222222222222'
    const FOREIGN_ID = '33333333-3333-4333-8333-333333333333'
    const mockedPrompt = jest.requireMock('@open-mercato/inbox-ops/modules/inbox_ops/lib/extractionPrompt') as {
      composeExtractionUserPrompt: jest.Mock
    }

    function ledgerRow(overrides: Record<string, unknown>) {
      return {
        id: `row-${Math.random().toString(16).slice(2)}`,
        inboxEmailId: 'email-1',
        fileName: 'order.pdf',
        declaredMimeType: 'application/pdf',
        mimeType: 'application/pdf',
        disposition: 'attachment',
        status: 'stored',
        reason: null,
        attachmentId: PDF_ID,
        extractedText: '20 x Widget Alpha at 12.50 EUR',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        ...overrides,
      }
    }

    function extractionWithRefs(sourceRefs: unknown[]) {
      return makeExtractionResult({
        proposedActions: [
          {
            actionType: 'create_order',
            description: 'Create order for 20 widgets',
            confidence: 0.9,
            payloadJson: VALID_ORDER_PAYLOAD,
            sourceRefs,
          },
        ],
      })
    }

    it('does not query the ledger and passes only the body budget to the prompt for emails without attachmentsStatus', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeEmail({ attachmentsStatus: null }))
      mockRunExtraction.mockResolvedValueOnce({ object: makeExtractionResult(), totalTokens: 1, modelWithProvider: 'm' })

      await handle(basePayload, mockCtx as any)

      expect(mockFindWithDecryption).not.toHaveBeenCalledWith(expect.anything(), InboxEmailAttachment, expect.anything(), expect.anything(), expect.anything())
      expect(mockedPrompt.composeExtractionUserPrompt).toHaveBeenCalledWith(expect.any(String), { maxBodyChars: 204800 })
    })

    it.each(['abc', '0', '-5', ''])('falls back to the 204800 body budget for INBOX_OPS_MAX_TEXT_SIZE=%p', async (value) => {
      const saved = process.env.INBOX_OPS_MAX_TEXT_SIZE
      process.env.INBOX_OPS_MAX_TEXT_SIZE = value
      try {
        mockNativeUpdate.mockResolvedValue(1)
        mockFindOneWithDecryption.mockResolvedValueOnce(makeEmail({ attachmentsStatus: null }))
        mockRunExtraction.mockResolvedValueOnce({ object: makeExtractionResult(), totalTokens: 1, modelWithProvider: 'm' })

        await handle(basePayload, mockCtx as any)

        expect(mockedPrompt.composeExtractionUserPrompt).toHaveBeenCalledWith(expect.any(String), { maxBodyChars: 204800 })
      } finally {
        if (saved === undefined) delete process.env.INBOX_OPS_MAX_TEXT_SIZE
        else process.env.INBOX_OPS_MAX_TEXT_SIZE = saved
      }
    })

    it('passes a valid INBOX_OPS_MAX_TEXT_SIZE through as the body budget', async () => {
      const saved = process.env.INBOX_OPS_MAX_TEXT_SIZE
      process.env.INBOX_OPS_MAX_TEXT_SIZE = '5000'
      try {
        mockNativeUpdate.mockResolvedValue(1)
        mockFindOneWithDecryption.mockResolvedValueOnce(makeEmail({ attachmentsStatus: null }))
        mockRunExtraction.mockResolvedValueOnce({ object: makeExtractionResult(), totalTokens: 1, modelWithProvider: 'm' })

        await handle(basePayload, mockCtx as any)

        expect(mockedPrompt.composeExtractionUserPrompt).toHaveBeenCalledWith(expect.any(String), { maxBodyChars: 5000 })
      } finally {
        if (saved === undefined) delete process.env.INBOX_OPS_MAX_TEXT_SIZE
        else process.env.INBOX_OPS_MAX_TEXT_SIZE = saved
      }
    })

    it('loads the ledger scoped to tenant and organization and passes listed rows to the prompt', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeEmail({ attachmentsStatus: 'completed' }))
      mockFindWithDecryption.mockResolvedValueOnce([
        ledgerRow({}),
        ledgerRow({ fileName: 'setup.exe', mimeType: null, declaredMimeType: 'application/x-msdownload', status: 'skipped', reason: 'dangerous_executable', attachmentId: null, extractedText: null }),
      ])
      mockRunExtraction.mockResolvedValueOnce({ object: makeExtractionResult(), totalTokens: 1, modelWithProvider: 'm' })

      await handle(basePayload, mockCtx as any)

      // Released and decorative parts are filtered in SQL.
      expect(mockFindWithDecryption).toHaveBeenCalledWith(
        mockEm,
        InboxEmailAttachment,
        {
          inboxEmailId: 'email-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          deletedAt: null,
          status: { $ne: 'released' },
          $or: [{ reason: null }, { reason: { $ne: 'inline_decoration' } }],
        },
        expect.anything(),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
      const [, options] = mockedPrompt.composeExtractionUserPrompt.mock.calls[0]
      expect(options.attachments).toEqual([
        { attachmentId: PDF_ID, fileName: 'order.pdf', mimeType: 'application/pdf', status: 'stored', reason: null, extractedText: '20 x Widget Alpha at 12.50 EUR' },
        { attachmentId: null, fileName: 'setup.exe', mimeType: 'application/x-msdownload', status: 'skipped', reason: 'dangerous_executable', extractedText: null },
      ])
      expect(options.maxAttachmentTextChars).toBe(60000)
      expect(options.maxAttachmentTextCharsPerFile).toBe(20000)
    })

    it('falls back to the default text budgets when the attachment configuration is invalid', async () => {
      const saved = {
        lease: process.env.INBOX_OPS_ATTACHMENT_LEASE_MS,
        total: process.env.INBOX_OPS_MAX_ATTACHMENT_TEXT_CHARS,
      }
      // A lease below the fetch timeouts fails validation of the whole configuration.
      process.env.INBOX_OPS_ATTACHMENT_LEASE_MS = '1'
      process.env.INBOX_OPS_MAX_ATTACHMENT_TEXT_CHARS = '5'
      try {
        mockNativeUpdate.mockResolvedValue(1)
        const email = makeEmail({ attachmentsStatus: 'completed' })
        mockFindOneWithDecryption.mockResolvedValueOnce(email)
        mockFindWithDecryption.mockResolvedValueOnce([ledgerRow({})])
        mockRunExtraction.mockResolvedValueOnce({ object: makeExtractionResult(), totalTokens: 1, modelWithProvider: 'm' })

        await handle(basePayload, mockCtx as any)

        const [, options] = mockedPrompt.composeExtractionUserPrompt.mock.calls[0]
        expect(options.maxAttachmentTextChars).toBe(60000)
        expect(options.maxAttachmentTextCharsPerFile).toBe(20000)
        expect(mockRunExtraction).toHaveBeenCalledTimes(1)
        expect(email.status).toBe('processed')
      } finally {
        for (const [key, value] of [['INBOX_OPS_ATTACHMENT_LEASE_MS', saved.lease], ['INBOX_OPS_MAX_ATTACHMENT_TEXT_CHARS', saved.total]] as const) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    })

    it('runs extraction for an empty body when an attachment has text', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail({ rawText: '', rawHtml: null, cleanedText: '', attachmentsStatus: 'completed' })
      mockFindOneWithDecryption.mockResolvedValueOnce(email)
      mockFindWithDecryption.mockResolvedValueOnce([ledgerRow({})])
      mockRunExtraction.mockResolvedValueOnce({ object: makeExtractionResult(), totalTokens: 1, modelWithProvider: 'm' })

      await handle(basePayload, mockCtx as any)

      expect(mockRunExtraction).toHaveBeenCalledTimes(1)
      expect(email.status).toBe('processed')
    })

    it('skips the LLM and sets needs_review for an empty body whose stored files have no text', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail({ rawText: '', rawHtml: null, cleanedText: '', attachmentsStatus: 'completed' })
      mockFindOneWithDecryption.mockResolvedValueOnce(email)
      mockFindWithDecryption.mockResolvedValueOnce([
        ledgerRow({ fileName: 'scan.jpg', mimeType: 'image/jpeg', attachmentId: IMAGE_ID, extractedText: null }),
        ledgerRow({ fileName: 'blank.pdf', extractedText: '   ' }),
      ])

      await handle(basePayload, mockCtx as any)

      expect(mockRunExtraction).not.toHaveBeenCalled()
      expect(email.status).toBe('needs_review')
      expect(email.processingError).toContain('No text content')
      expect(mockFlush).toHaveBeenCalled()
      expect(mockCreate).not.toHaveBeenCalledWith(InboxProposal, expect.anything())
    })

    it('counts text made only of invisible characters as no text, in the body and in stored files', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const invisible = '\u200B\u2060\u00AD\u202E\u{E0041} \uFEFF'
      const email = makeEmail({ rawText: invisible, rawHtml: null, cleanedText: invisible, attachmentsStatus: 'completed' })
      mockFindOneWithDecryption.mockResolvedValueOnce(email)
      mockFindWithDecryption.mockResolvedValueOnce([ledgerRow({ fileName: 'blank.pdf', extractedText: invisible })])

      await handle(basePayload, mockCtx as any)

      expect(mockRunExtraction).not.toHaveBeenCalled()
      expect(email.status).toBe('needs_review')
      expect(email.processingError).toContain('No text content')
    })

    it('skips the LLM and sets needs_review for an empty body whose attachment text is all past the text budget', async () => {
      const saved = process.env.INBOX_OPS_MAX_ATTACHMENT_TEXT_CHARS
      // Too small for any block's tag lines, so every stored file is listed as text="omitted_budget".
      process.env.INBOX_OPS_MAX_ATTACHMENT_TEXT_CHARS = '10'
      try {
        mockNativeUpdate.mockResolvedValue(1)
        const email = makeEmail({ rawText: '', rawHtml: null, cleanedText: '', attachmentsStatus: 'completed' })
        mockFindOneWithDecryption.mockResolvedValueOnce(email)
        mockFindWithDecryption.mockResolvedValueOnce([ledgerRow({})])

        await handle(basePayload, mockCtx as any)

        const [, options] = mockedPrompt.composeExtractionUserPrompt.mock.calls[0]
        expect(options.maxAttachmentTextChars).toBe(10)
        expect(mockedPrompt.composeExtractionUserPrompt.mock.results[0].value).toMatchObject({ attachmentTextEmitted: false })
        expect(mockedPrompt.composeExtractionUserPrompt.mock.results[0].value.prompt).toContain('text="omitted_budget"')
        expect(mockRunExtraction).not.toHaveBeenCalled()
        expect(email.status).toBe('needs_review')
        expect(email.processingError).toContain('No text content')
        expect(mockCreate).not.toHaveBeenCalledWith(InboxProposal, expect.anything())
      } finally {
        if (saved === undefined) delete process.env.INBOX_OPS_MAX_ATTACHMENT_TEXT_CHARS
        else process.env.INBOX_OPS_MAX_ATTACHMENT_TEXT_CHARS = saved
      }
    })

    it('still fails an empty body when no part was stored', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      const email = makeEmail({ rawText: '', rawHtml: null, cleanedText: '', attachmentsStatus: 'completed' })
      mockFindOneWithDecryption.mockResolvedValueOnce(email)
      mockFindWithDecryption.mockResolvedValueOnce([
        ledgerRow({ status: 'skipped', reason: 'too_large', attachmentId: null, extractedText: null }),
      ])

      await handle(basePayload, mockCtx as any)

      expect(mockRunExtraction).not.toHaveBeenCalled()
      expect(email.status).toBe('failed')
    })

    it('persists sourceRefs that cite stored parts and drops refs to foreign ids', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeEmail({ attachmentsStatus: 'completed' }))
      mockFindWithDecryption.mockResolvedValueOnce([
        ledgerRow({}),
        ledgerRow({ fileName: 'failed.pdf', status: 'failed', reason: 'fetch_failed', attachmentId: FOREIGN_ID, extractedText: null }),
      ])
      mockRunExtraction.mockResolvedValueOnce({
        object: extractionWithRefs([
          { kind: 'attachment', attachmentId: PDF_ID, fileName: 'renamed-by-model.pdf', page: 1, snippet: '20 x Widget Alpha' },
          { kind: 'attachment', attachmentId: FOREIGN_ID, snippet: 'not a stored part' },
          { kind: 'attachment', attachmentId: '44444444-4444-4444-8444-444444444444', snippet: 'unknown id' },
          { kind: 'email_body', attachmentId: PDF_ID, snippet: 'please see the attached order' },
        ]),
        totalTokens: 1,
        modelWithProvider: 'm',
      })

      await handle(basePayload, mockCtx as any)

      expect(mockCreate).toHaveBeenCalledWith(
        InboxProposalAction,
        expect.objectContaining({
          actionType: 'create_order',
          sourceRefs: [
            { kind: 'attachment', attachmentId: PDF_ID, fileName: 'order.pdf', page: 1, snippet: '20 x Widget Alpha' },
            { kind: 'email_body', snippet: 'please see the attached order' },
          ],
        }),
      )
    })

    it('succeeds and drops a malformed ref the lenient model-output schema let through', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeEmail({ attachmentsStatus: 'completed' }))
      mockFindWithDecryption.mockResolvedValueOnce([ledgerRow({})])
      // generateObject validates the model output with extractionOutputSchema; replay that here.
      const { extractionOutputSchema } = jest.requireActual('@open-mercato/inbox-ops/modules/inbox_ops/data/validators') as typeof import('../../data/validators')
      const parsed = extractionOutputSchema.parse(
        extractionWithRefs([
          { kind: 'website', snippet: 'unknown kind' },
          { kind: 'attachment', attachmentId: PDF_ID },
          'not an object',
          { kind: 'attachment', attachmentId: PDF_ID, page: 'one', snippet: '20 x Widget Alpha' },
        ]),
      )
      mockRunExtraction.mockResolvedValueOnce({ object: parsed, totalTokens: 1, modelWithProvider: 'm' })

      await handle(basePayload, mockCtx as any)

      expect(mockCreate).toHaveBeenCalledWith(
        InboxProposalAction,
        expect.objectContaining({
          actionType: 'create_order',
          sourceRefs: [{ kind: 'attachment', attachmentId: PDF_ID, fileName: 'order.pdf', snippet: '20 x Widget Alpha' }],
        }),
      )
    })

    it('stores null sourceRefs when every ref is dropped and on auto-generated actions', async () => {
      mockNativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeEmail({ attachmentsStatus: null }))
      mockRunExtraction.mockResolvedValueOnce({
        object: extractionWithRefs([{ kind: 'attachment', attachmentId: PDF_ID, snippet: 'no ledger' }]),
        totalTokens: 1,
        modelWithProvider: 'm',
      })

      await handle(basePayload, mockCtx as any)

      const actionCalls = mockCreate.mock.calls.filter(([entity]) => entity === InboxProposalAction)
      expect(actionCalls.length).toBeGreaterThan(0)
      for (const [, data] of actionCalls) {
        if ((data as { actionType: string }).actionType === 'draft_reply') continue
        expect((data as { sourceRefs: unknown }).sourceRefs).toBeNull()
      }
    })

    it('falls back to default attachment prompt budgets and reports when attachment configuration is invalid', async () => {
      const saved = process.env.INBOX_OPS_ATTACHMENT_LEASE_MS
      process.env.INBOX_OPS_ATTACHMENT_LEASE_MS = 'not-a-duration'
      mockReportError.mockReset()
      try {
        mockNativeUpdate.mockResolvedValue(1)
        mockFindOneWithDecryption.mockResolvedValueOnce(makeEmail({ attachmentsStatus: 'completed' }))
        mockFindWithDecryption.mockResolvedValueOnce([ledgerRow({})])
        mockRunExtraction.mockResolvedValueOnce({
          object: extractionWithRefs([]),
          totalTokens: 1,
          modelWithProvider: 'm',
        })

        await handle(basePayload, mockCtx as any)

        const { INBOUND_ATTACHMENTS_CONFIG_DEFAULTS } = jest.requireActual(
          '@open-mercato/inbox-ops/modules/inbox_ops/lib/inboundAttachmentsConfig',
        ) as typeof import('../../lib/inboundAttachmentsConfig')
        const [, options] = mockedPrompt.composeExtractionUserPrompt.mock.calls[0]
        expect(options.maxAttachmentTextChars).toBe(INBOUND_ATTACHMENTS_CONFIG_DEFAULTS.maxTextChars)
        expect(options.maxAttachmentTextCharsPerFile).toBe(INBOUND_ATTACHMENTS_CONFIG_DEFAULTS.maxTextCharsPerFile)
        expect(mockReportError).toHaveBeenCalledWith(
          expect.any(Error),
          expect.objectContaining({
            module: 'inbox_ops',
            code: 'inbox_ops.attachment_config_invalid',
            attributes: { step: 'extraction_budget' },
          }),
        )
      } finally {
        if (saved === undefined) delete process.env.INBOX_OPS_ATTACHMENT_LEASE_MS
        else process.env.INBOX_OPS_ATTACHMENT_LEASE_MS = saved
      }
    })
  })
})
