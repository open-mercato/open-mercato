/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
import {
  findDocumentCreationKey,
  recordDocumentCreationKey,
} from '../../lib/documentCreationKeys'
import { orderCreateSchema, quoteCreateSchema, orderUpdateSchema, quoteUpdateSchema } from '../../data/validators'

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_order: 'sales.sales_order',
      sales_order_line: 'sales.sales_order_line',
      sales_order_adjustment: 'sales.sales_order_adjustment',
      sales_quote: 'sales.sales_quote',
      sales_quote_line: 'sales.sales_quote_line',
      sales_quote_adjustment: 'sales.sales_quote_adjustment',
    },
  },
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn(), child: jest.fn() }
  logger.child.mockReturnValue(logger)
  return { createLogger: () => logger }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(async () => null),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

const mockCreateForFeature = jest.fn(async () => undefined)
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: mockCreateForFeature }),
}))

jest.mock('../../lib/documentCreationKeys', () => {
  const actual = jest.requireActual('../../lib/documentCreationKeys')
  return {
    ...actual,
    findDocumentCreationKey: jest.fn(async () => null),
    recordDocumentCreationKey: jest.fn(async () => undefined),
    restoreDocumentCreationKey: jest.fn(async () => undefined),
    markDocumentCreationKeysRemoved: jest.fn(async () => undefined),
  }
})

const TEST_TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const TEST_ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const RECORDED_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const mockedFind = findDocumentCreationKey as jest.MockedFunction<typeof findDocumentCreationKey>
const mockedRecord = recordDocumentCreationKey as jest.MockedFunction<typeof recordDocumentCreationKey>
const mockedSideEffects = emitCrudSideEffects as jest.MockedFunction<typeof emitCrudSideEffects>
const mockedReport = reportTelemetryError as jest.MockedFunction<typeof reportTelemetryError>

type LedgerRow = Awaited<ReturnType<typeof findDocumentCreationKey>>

function ledgerRow(overrides: Partial<NonNullable<LedgerRow>> = {}): LedgerRow {
  return {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    tenantId: TEST_TENANT_ID,
    organizationId: TEST_ORG_ID,
    creationKey: 'checkout:attempt-1',
    documentKind: 'order',
    documentId: RECORDED_ID,
    state: 'created',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as LedgerRow
}

function buildHarness() {
  let inTransaction = false
  const em: Record<string, unknown> = {}
  Object.assign(em, {
    fork: () => em,
    create: (_entity: unknown, data: Record<string, unknown>) => ({ ...data }),
    persist: () => undefined,
    find: async () => [],
    findOne: async () => null,
    nativeDelete: async () => 0,
    remove: jest.fn(),
    flush: async () => undefined,
    isInTransaction: () => inTransaction,
    begin: async () => { inTransaction = true },
    commit: async () => { inTransaction = false },
    rollback: async () => { inTransaction = false },
    getReference: (_entity: unknown, id: unknown) => ({ id }),
  })
  const numberGenerator = { generate: jest.fn(async () => ({ number: 'DOC-1' })) }
  const emitEvent = jest.fn(async () => undefined)
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  container.register({
    em: asValue(em),
    dataEngine: asValue({}),
    eventBus: asValue({ emit: async () => undefined, emitEvent }),
    salesCalculationService: asValue(new DefaultSalesCalculationService(null)),
    salesDocumentNumberGenerator: asValue(numberGenerator),
  })
  const ctx: CommandRuntimeContext = {
    container,
    auth: null,
    organizationScope: null,
    selectedOrganizationId: TEST_ORG_ID,
    organizationIds: [TEST_ORG_ID],
  }
  return { ctx, numberGenerator, emitEvent }
}

const line = {
  name: 'Item',
  currencyCode: 'USD',
  quantity: 1,
  unitPriceNet: 100,
  unitPriceGross: 100,
  taxRate: 0,
  discountAmount: 0,
  discountPercent: 0,
}

function buildInput(extra: Record<string, unknown> = {}) {
  return {
    organizationId: TEST_ORG_ID,
    tenantId: TEST_TENANT_ID,
    currencyCode: 'USD',
    lines: [line],
    ...extra,
  }
}

type CreateResult = { orderId?: string; quoteId?: string; duplicate?: true }

function getHandler(id: string) {
  const handler = commandRegistry.get<unknown, CreateResult>(id) as CommandHandler<unknown, CreateResult> | undefined
  expect(handler).toBeTruthy()
  return handler!
}

function uniqueViolation(constraint: string) {
  return Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505', constraint })
}

describe('sales document creation key', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documents')
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockedFind.mockResolvedValue(null)
  })

  it('leaves an unkeyed order create unchanged and never touches the ledger', async () => {
    const { ctx } = buildHarness()
    const result = await getHandler('sales.orders.create').execute(buildInput() as never, ctx)
    expect(result.orderId).toBeTruthy()
    expect(result.duplicate).toBeUndefined()
    expect(mockedFind).not.toHaveBeenCalled()
    expect(mockedRecord).not.toHaveBeenCalled()
    expect(mockCreateForFeature).toHaveBeenCalledTimes(1)
  })

  it('treats creationKey null as no key', async () => {
    const { ctx } = buildHarness()
    await getHandler('sales.orders.create').execute(buildInput({ creationKey: null }) as never, ctx)
    await getHandler('sales.quotes.create').execute(buildInput({ creationKey: null }) as never, ctx)
    expect(mockedFind).not.toHaveBeenCalled()
    expect(mockedRecord).not.toHaveBeenCalled()
  })

  it('records one created row for a keyed order, inside the document transaction and before the totals event', async () => {
    const { ctx, emitEvent } = buildHarness()
    const order: string[] = []
    mockedRecord.mockImplementationOnce(async () => { order.push('ledger') })
    emitEvent.mockImplementation(async (eventId: string) => { order.push(eventId) })
    const result = await getHandler('sales.orders.create').execute(
      buildInput({ creationKey: '  checkout:attempt-1  ' }) as never,
      ctx,
    )
    expect(mockedFind).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID, creationKey: 'checkout:attempt-1' },
      { disableIdentityMap: true },
    )
    expect(mockedRecord).toHaveBeenCalledTimes(1)
    expect(mockedRecord).toHaveBeenCalledWith(expect.anything(), {
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
      creationKey: 'checkout:attempt-1',
      documentKind: 'order',
      documentId: result.orderId,
    })
    expect(order[0]).toBe('ledger')
    expect(result.duplicate).toBeUndefined()
  })

  it('records the quote kind for a keyed quote', async () => {
    const { ctx } = buildHarness()
    const result = await getHandler('sales.quotes.create').execute(buildInput({ creationKey: 'quote-key' }) as never, ctx)
    expect(mockedRecord).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      creationKey: 'quote-key',
      documentKind: 'quote',
      documentId: result.quoteId,
    }))
  })

  it('answers a replay with the recorded id and writes, notifies and logs nothing', async () => {
    const { ctx, numberGenerator, emitEvent } = buildHarness()
    mockedFind.mockResolvedValueOnce(ledgerRow())
    const handler = getHandler('sales.orders.create')
    const input = buildInput({ creationKey: 'checkout:attempt-1' })
    const result = await handler.execute(input as never, ctx)
    expect(result).toEqual({ orderId: RECORDED_ID, duplicate: true })
    expect(numberGenerator.generate).not.toHaveBeenCalled()
    expect(mockedRecord).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
    expect(mockedSideEffects).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
    await expect(handler.captureAfter?.(input as never, result, ctx)).resolves.toBeNull()
    await expect(handler.buildLog?.({ input: input as never, result, ctx, snapshots: {} })).resolves.toEqual({ skipLog: true })
  })

  it('answers a quote replay the same way', async () => {
    const { ctx } = buildHarness()
    mockedFind.mockResolvedValueOnce(ledgerRow({ documentKind: 'quote' }))
    const handler = getHandler('sales.quotes.create')
    const input = buildInput({ creationKey: 'checkout:attempt-1' })
    const result = await handler.execute(input as never, ctx)
    expect(result).toEqual({ quoteId: RECORDED_ID, duplicate: true })
    expect(mockCreateForFeature).not.toHaveBeenCalled()
    await expect(handler.buildLog?.({ input: input as never, result, ctx, snapshots: {} })).resolves.toEqual({ skipLog: true })
  })

  it.each(['removed', 'retired'] as const)('refuses a %s key with 409 document_creation_key_retired', async (state) => {
    const { ctx } = buildHarness()
    mockedFind.mockResolvedValueOnce(ledgerRow({ state, documentId: state === 'retired' ? null : RECORDED_ID }))
    await expect(
      getHandler('sales.orders.create').execute(buildInput({ creationKey: 'checkout:attempt-1' }) as never, ctx),
    ).rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_retired' } })
    expect(mockedRecord).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  })

  it('refuses a key of the other kind with 409 document_creation_key_conflict and reports it without the key', async () => {
    const { ctx } = buildHarness()
    mockedFind.mockResolvedValueOnce(ledgerRow({ documentKind: 'quote' }))
    await expect(
      getHandler('sales.orders.create').execute(buildInput({ creationKey: 'checkout:attempt-1' }) as never, ctx),
    ).rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_conflict' } })
    expect(mockedReport).toHaveBeenCalledTimes(1)
    const [, report] = mockedReport.mock.calls[0]
    expect(report).toMatchObject({
      module: 'sales',
      code: 'sales.document_creation_key_conflict',
      attributes: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
    })
    expect(JSON.stringify(report)).not.toContain('checkout:attempt-1')
  })

  it('answers a lost ledger insert from a fresh ledger read, with no notification', async () => {
    const { ctx } = buildHarness()
    mockedFind.mockResolvedValueOnce(null).mockResolvedValueOnce(ledgerRow())
    mockedRecord.mockRejectedValueOnce(uniqueViolation('sales_document_creation_keys_scope_key_unique'))
    const result = await getHandler('sales.orders.create').execute(
      buildInput({ creationKey: 'checkout:attempt-1' }) as never,
      ctx,
    )
    expect(result).toEqual({ orderId: RECORDED_ID, duplicate: true })
    expect(mockedFind).toHaveBeenCalledTimes(2)
    expect(mockCreateForFeature).not.toHaveBeenCalled()
    expect(mockedSideEffects).not.toHaveBeenCalled()
  })

  it('rethrows a unique violation when the ledger holds no row afterwards', async () => {
    const { ctx } = buildHarness()
    const violation = uniqueViolation('sales_document_creation_keys_scope_key_unique')
    mockedRecord.mockRejectedValueOnce(violation)
    await expect(
      getHandler('sales.quotes.create').execute(buildInput({ creationKey: 'checkout:attempt-1' }) as never, ctx),
    ).rejects.toBe(violation)
  })

  it('rethrows an unrelated unique violation of a keyed create unchanged', async () => {
    const { ctx } = buildHarness()
    const violation = uniqueViolation('sales_orders_number_unique')
    mockedRecord.mockRejectedValueOnce(violation)
    await expect(
      getHandler('sales.orders.create').execute(buildInput({ creationKey: 'checkout:attempt-1' }) as never, ctx),
    ).rejects.toBe(violation)
    expect(mockedFind).toHaveBeenCalledTimes(1)
  })

  describe.each([
    ['order', orderCreateSchema],
    ['quote', quoteCreateSchema],
  ] as const)('%s creation-key validation', (_kind, schema) => {
    it('trims an optional key and preserves null or omitted legacy input', () => {
      expect(schema.parse(buildInput({ creationKey: '  opaque-key  ' })).creationKey).toBe('opaque-key')
      expect(schema.parse(buildInput({ creationKey: null })).creationKey).toBeNull()
      expect(schema.parse(buildInput()).creationKey).toBeUndefined()
    })

    it.each(['', '   ', 'k'.repeat(192)])('rejects invalid key %p', (creationKey) => {
      expect(schema.safeParse(buildInput({ creationKey })).success).toBe(false)
    })
  })

  it('never accepts the key on document updates', async () => {
    const { documentUpdateSchema } = await import('../documents')
    const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    expect(orderUpdateSchema.parse({ id, creationKey: 'k' })).not.toHaveProperty('creationKey')
    expect(quoteUpdateSchema.parse({ id, creationKey: 'k' })).not.toHaveProperty('creationKey')
    const parsed = documentUpdateSchema.safeParse({ id, organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID, comment: 'x', creationKey: 'k' })
    if (parsed.success) expect(parsed.data).not.toHaveProperty('creationKey')
  })
})
