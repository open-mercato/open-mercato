/** @jest-environment node */

import { randomUUID } from 'crypto'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands/types'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { restoreMoney } from '@open-mercato/shared/lib/money'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
import { findDocumentCreationKey } from '../../lib/paymentOperationKeys'
import { createSalesDocumentLockKyselyFixture } from './salesDocumentLockFixture'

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
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({ loadCustomFieldValues: async () => ({}) }))
jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({ setRecordCustomFields: jest.fn() }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(),
  emitCrudUndoSideEffects: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: jest.fn() }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: TestEm, entity: unknown, where: Row) => em.find(entity, where),
  findOneWithDecryption: (em: TestEm, entity: unknown, where: Row) => em.findOne(entity, where),
}))
jest.mock('../../lib/paymentOperationKeys', () => ({
  ...jest.requireActual('../../lib/paymentOperationKeys'),
  findDocumentCreationKey: jest.fn(async () => null),
  recordDocumentCreationKey: jest.fn(async () => undefined),
  restoreDocumentCreationKey: jest.fn(async () => undefined),
  markDocumentCreationKeysRemoved: jest.fn(async () => undefined),
}))

type Row = Record<string, unknown>
type TestEm = {
  rows: Map<string, Row[]>
  fork(): TestEm
  create(entity: unknown, data: Row): Row
  persist(row: Row): void
  find(entity: unknown, where?: Row): Promise<Row[]>
  findOne(entity: unknown, where: Row): Promise<Row | null>
  nativeUpdate(entity: unknown, where: Row, data: Row): Promise<number>
  nativeDelete(entity: unknown, where: Row): Promise<void>
  remove(row: Row): void
  getReference(entity: unknown, id: string): { id: string }
  getUnitOfWork(): { unsetIdentity(entity: unknown): void }
  getKysely(): ReturnType<typeof createSalesDocumentLockKyselyFixture>
  count(): Promise<number>
  clear(): void
  flush(): Promise<void>
  isInTransaction(): boolean
  begin(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  transactional<T>(work: (tx: TestEm) => Promise<T>): Promise<T>
}
type StoredLog = CommandUndoLogEntry & { id: string; commandId: string; undoToken: string }

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const APPROVAL_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const CART_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const COMPANY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const BUYER_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

function entityName(entity: unknown): string {
  return (entity as { name: string }).name
}

function makeEm(): TestEm {
  const rows = new Map<string, Row[]>()
  let inTransaction = false
  const matches = (row: Row, where: Row): boolean => Object.entries(where).every(([key, value]) => {
    if (key === '$or' && Array.isArray(value)) return value.some((clause: Row) => matches(row, clause))
    const current = row[key]
    if (value && typeof value === 'object' && '$in' in value) return true
    if (value && typeof value === 'object' && 'id' in value) return current === value || (current as Row | null)?.id === value.id
    return (current && typeof current === 'object' && 'id' in current ? current.id : current) === value
  })
  const em: TestEm = {
    rows,
    fork: () => em,
    create: (entity, data) => ({ deletedAt: null, createdAt: new Date(), updatedAt: new Date(), ...data, id: data.id ?? randomUUID(), __entity: entityName(entity) }),
    persist: (row) => {
      const name = String(row.__entity)
      const stored = rows.get(name) ?? []
      if (!stored.includes(row)) stored.push(row)
      rows.set(name, stored)
    },
    find: async (entity, where = {}) => (rows.get(entityName(entity)) ?? []).filter((row) => matches(row, where)),
    findOne: async (entity, where) => (rows.get(entityName(entity)) ?? []).find((row) => matches(row, where)) ?? null,
    nativeUpdate: async (entity, where, data) => {
      const matched = (rows.get(entityName(entity)) ?? []).filter((row) => matches(row, where))
      for (const row of matched) Object.assign(row, data)
      return matched.length
    },
    nativeDelete: async (entity, where) => { rows.set(entityName(entity), (rows.get(entityName(entity)) ?? []).filter((row) => !matches(row, where))) },
    remove: (row) => { rows.set(String(row.__entity), (rows.get(String(row.__entity)) ?? []).filter((entry) => entry !== row)) },
    getReference: (_entity, id) => ({ id }),
    getUnitOfWork: () => ({ unsetIdentity: () => undefined }),
    getKysely: () => createSalesDocumentLockKyselyFixture(String((rows.get('SalesQuote') ?? [])[0]?.id ?? '')),
    count: async () => 0,
    clear: () => undefined,
    flush: async () => undefined,
    isInTransaction: () => inTransaction,
    begin: async () => { inTransaction = true },
    commit: async () => { inTransaction = false },
    rollback: async () => { inTransaction = false },
    transactional: async (work) => {
      await em.begin()
      try {
        const result = await work(em)
        await em.commit()
        return result
      } catch (error) {
        await em.rollback()
        throw error
      }
    },
  }
  return em
}

function harness() {
  const em = makeEm()
  const logs: StoredLog[] = []
  const actionLogService = {
    log: jest.fn(async (input: StoredLog) => {
      const stored = JSON.parse(JSON.stringify({ ...input, id: randomUUID() })) as StoredLog
      logs.push(stored)
      return stored
    }),
    findByUndoToken: async (token: string) => logs.find((entry) => entry.undoToken === token),
    claimForUndo: jest.fn(async () => true),
    releaseUndoClaim: jest.fn(async () => true),
    markUndone: jest.fn(async () => undefined),
    claimForRedo: jest.fn(async () => true),
    releaseRedoClaim: jest.fn(async () => true),
  }
  const getApproval = jest.fn(async () => ({
    id: APPROVAL_ID,
    status: 'approved',
    customerId: COMPANY_ID,
    subjectType: 'cart',
    subjectId: CART_ID,
    amountGross: restoreMoney({ amount: '100', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
  }))
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue(em),
    actionLogService: asValue(actionLogService),
    dataEngine: asValue({}),
    eventBus: asValue({ emitEvent: jest.fn() }),
    salesCalculationService: asValue(new DefaultSalesCalculationService(null)),
    salesDocumentNumberGenerator: asValue({ generate: async () => ({ number: 'DOC-1' }) }),
    currencyPrecisionService: asValue({ getDecimalPlaces: async () => 2 }),
    customerPurchaseApprovalService: asValue({ getApproval }),
    rbacService: asValue({ userHasAllFeaturesWithEntityManager: jest.fn(async () => true) }),
  })
  const base = { container, organizationScope: null, selectedOrganizationId: organizationId, organizationIds: [organizationId] }
  const trusted: CommandRuntimeContext = { ...base, auth: null, systemActor: true }
  const staff: CommandRuntimeContext = {
    ...base,
    auth: { sub: 'user-1', tenantId, orgId: organizationId, roles: ['admin'], isSuperAdmin: true } as CommandRuntimeContext['auth'],
  }
  return { em, logs, getApproval, trusted, staff, bus: new CommandBus() }
}

const claim = { required: true, approvalId: APPROVAL_ID }

function quoteInput(extra: Record<string, unknown> = {}) {
  return {
    tenantId,
    organizationId,
    currencyCode: 'EUR',
    customerEntityId: BUYER_ID,
    lines: [{ name: 'Item', quantity: 1, currencyCode: 'EUR', unitPriceNet: 100, unitPriceGross: 100 }],
    adjustments: [{ scope: 'order', kind: 'shipping', label: 'Delivery', amountNet: 5, amountGross: 5, currencyCode: 'EUR' }],
    metadata: { sourceModule: 'checkout' },
    approvalClaim: claim,
    ...extra,
  }
}

function quoteRow(em: TestEm): Row {
  const quotes = em.rows.get('SalesQuote') ?? []
  expect(quotes).toHaveLength(1)
  return quotes[0]
}

const expectedRequirement = {
  required: true,
  approvalId: APPROVAL_ID,
  approvalSubjectType: 'cart',
  approvalSubjectId: CART_ID,
  approvalCustomerId: COMPANY_ID,
  buyerCustomerEntityId: BUYER_ID,
  quotedShippingGross: { amount: '5', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
}

describe('sales.quotes.create — protected approval requirement', () => {
  beforeAll(async () => { await import('../documents') })
  beforeEach(() => {
    jest.clearAllMocks()
    registerCommandInterceptors([])
  })

  it('records the requirement, provenance and quoted delivery charge for a trusted system caller', async () => {
    const { bus, trusted, em, getApproval } = harness()
    await bus.execute('sales.quotes.create', { input: quoteInput(), ctx: trusted })
    const row = quoteRow(em)
    expect(row.approvalRequirement).toMatchObject(expectedRequirement)
    expect(row.metadata).toEqual({ sourceModule: 'checkout' })
    expect(getApproval).toHaveBeenCalledWith({ scope: { tenantId, organizationId }, approvalId: APPROVAL_ID })
  })

  it('records no delivery charge for a quote without shipping', async () => {
    const { bus, trusted, em } = harness()
    await bus.execute('sales.quotes.create', { input: quoteInput({ adjustments: [] }), ctx: trusted })
    expect(quoteRow(em).approvalRequirement).toMatchObject({ ...expectedRequirement, quotedShippingGross: null })
  })

  it('never records a requirement from a staff caller\'s approvalClaim', async () => {
    const { bus, staff, em, getApproval } = harness()
    await bus.execute('sales.quotes.create', { input: quoteInput(), ctx: staff })
    const row = quoteRow(em)
    expect(row.approvalRequirement).toBeNull()
    expect(row.metadata).toEqual({ sourceModule: 'checkout' })
    expect(getApproval).not.toHaveBeenCalled()
  })

  it('stores metadata.pendingApproval as ordinary metadata and binds nothing from it', async () => {
    const legacyKey = { pendingApproval: { required: true, approvalId: APPROVAL_ID }, note: 'caller data' }
    for (const ctxName of ['staff', 'trusted'] as const) {
      const run = harness()
      await run.bus.execute('sales.quotes.create', {
        input: quoteInput({ metadata: legacyKey, approvalClaim: undefined }),
        ctx: run[ctxName],
      })
      const row = quoteRow(run.em)
      expect(row.metadata).toEqual(legacyKey)
      expect(row.approvalRequirement).toBeNull()
      expect(run.getApproval).not.toHaveBeenCalled()
    }
  })

  it('rejects a trusted caller\'s malformed approvalClaim and writes no quote', async () => {
    const { bus, trusted, em } = harness()
    await expect(
      bus.execute('sales.quotes.create', { input: quoteInput({ approvalClaim: { required: true, approvalId: 'not-a-uuid' } }), ctx: trusted }),
    ).rejects.toThrow()
    expect(em.rows.get('SalesQuote') ?? []).toHaveLength(0)
  })

  it('ignores an approvalRequirement field on the create input', async () => {
    const forged = { ...expectedRequirement, recordedAt: '2026-12-18T00:00:00.000Z' }
    const staffRun = harness()
    await staffRun.bus.execute('sales.quotes.create', { input: quoteInput({ approvalRequirement: forged }), ctx: staffRun.staff })
    expect(quoteRow(staffRun.em).approvalRequirement).toBeNull()
    const trustedRun = harness()
    await trustedRun.bus.execute('sales.quotes.create', { input: quoteInput({ approvalRequirement: forged, approvalClaim: undefined }), ctx: trustedRun.trusted })
    expect(quoteRow(trustedRun.em).approvalRequirement).toBeNull()
  })

  it('answers a keyed duplicate without reading an approval', async () => {
    const { bus, trusted, em, getApproval } = harness()
    const recordedId = randomUUID()
    ;(findDocumentCreationKey as jest.Mock).mockResolvedValueOnce({
      id: randomUUID(), tenantId, organizationId, creationKey: 'checkout:attempt-1',
      documentKind: 'quote', documentId: recordedId, state: 'created', createdAt: new Date(), updatedAt: new Date(),
    })
    const result = await bus.execute('sales.quotes.create', { input: quoteInput({ creationKey: 'checkout:attempt-1' }), ctx: trusted })
    expect(result.result).toEqual({ quoteId: recordedId, duplicate: true })
    expect(getApproval).not.toHaveBeenCalled()
    expect(em.rows.get('SalesQuote') ?? []).toHaveLength(0)
  })

  it('keeps the recorded requirement on redo by a staff user, without re-reading the approval', async () => {
    const { bus, trusted, staff, em, logs, getApproval } = harness()
    await bus.execute('sales.quotes.create', { input: quoteInput(), ctx: trusted })
    const recorded = quoteRow(em).approvalRequirement
    await bus.undo(logs[0].undoToken, staff)
    expect(em.rows.get('SalesQuote') ?? []).toHaveLength(0)
    getApproval.mockClear()
    await bus.execute('sales.quotes.create', { input: quoteInput(), ctx: staff, redoLogEntry: logs[0] })
    expect(quoteRow(em).approvalRequirement).toEqual(recorded)
    expect(quoteRow(em).metadata).toEqual({ sourceModule: 'checkout' })
    expect(getApproval).not.toHaveBeenCalled()
  })

  it('restores the requirement when a quote delete is undone', async () => {
    const { bus, trusted, staff, em, logs } = harness()
    await bus.execute('sales.quotes.create', { input: quoteInput(), ctx: trusted })
    const quote = quoteRow(em)
    const recorded = quote.approvalRequirement
    await bus.execute('sales.quotes.delete', { input: { body: { id: quote.id } }, ctx: staff })
    expect(em.rows.get('SalesQuote') ?? []).toHaveLength(0)
    const deleteLog = logs.find((entry) => entry.commandId === 'sales.quotes.delete')
    expect(deleteLog).toBeDefined()
    await bus.undo(deleteLog!.undoToken, staff)
    expect(quoteRow(em).approvalRequirement).toEqual(recorded)
  })

  it('restores the requirement when a quote conversion is undone', async () => {
    const { bus, trusted, staff, em, logs } = harness()
    await bus.execute('sales.quotes.create', { input: quoteInput(), ctx: trusted })
    const quote = quoteRow(em)
    const recorded = quote.approvalRequirement
    await bus.execute('sales.quotes.convert_to_order', { input: { quoteId: quote.id }, ctx: staff })
    expect(em.rows.get('SalesQuote') ?? []).toHaveLength(0)
    const convertLog = logs.find((entry) => entry.commandId === 'sales.quotes.convert_to_order')
    expect(convertLog).toBeDefined()
    await bus.undo(convertLog!.undoToken, staff)
    expect(quoteRow(em).approvalRequirement).toEqual(recorded)
  })

  it('leaves a pre-upgrade quote with metadata.pendingApproval ungated and its metadata intact through an update', async () => {
    const { bus, staff, em } = harness()
    await bus.execute('sales.quotes.create', { input: quoteInput({ metadata: { note: 'legacy' }, approvalClaim: undefined }), ctx: staff })
    const quote = quoteRow(em)
    quote.metadata = { note: 'legacy', pendingApproval: { required: true, approvalId: APPROVAL_ID } }
    await bus.execute('sales.quotes.update', { input: { id: quote.id, comments: 'edited' }, ctx: staff })
    expect(quote.metadata).toEqual({ note: 'legacy', pendingApproval: { required: true, approvalId: APPROVAL_ID } })
    expect(quote.approvalRequirement).toBeNull()
    const edited = { note: 'edited', pendingApproval: { required: true, approvalId: APPROVAL_ID } }
    await bus.execute('sales.quotes.update', { input: { id: quote.id, metadata: edited }, ctx: staff })
    expect(quote.metadata).toEqual(edited)
    expect(quote.approvalRequirement).toBeNull()
  })

  it('round-trips metadata.pendingApproval on update and never touches the requirement', async () => {
    const { bus, trusted, em } = harness()
    await bus.execute('sales.quotes.create', { input: quoteInput(), ctx: trusted })
    const quote = quoteRow(em)
    const recorded = quote.approvalRequirement
    const metadata = { note: 'x', pendingApproval: { required: false, approvalId: null } }
    await bus.execute('sales.quotes.update', {
      input: { id: quote.id, metadata, approvalRequirement: null, approvalClaim: { required: false, approvalId: null } },
      ctx: trusted,
    })
    expect(quote.metadata).toEqual(metadata)
    expect(quote.approvalRequirement).toEqual(recorded)
  })
})
