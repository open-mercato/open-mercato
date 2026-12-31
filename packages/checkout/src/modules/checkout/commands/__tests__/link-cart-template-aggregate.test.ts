/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { CheckoutLink, CheckoutLinkCartTemplate } from '../../data/entities'
import { emitCheckoutEvent } from '../../events'

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({ ...jest.requireActual('@open-mercato/shared/lib/crud/cache'), invalidateCrudCache: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }) }))
jest.mock('../../lib/gatewayProviderAvailability', () => ({ ensureGatewayProviderConfigured: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  loadCustomFieldSnapshot: jest.fn(async () => ({})), buildCustomFieldResetMap: jest.fn(() => ({})),
}))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({ loadCustomFieldValues: jest.fn(async () => ({})) }))
jest.mock('../../events', () => ({ emitCheckoutEvent: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (em: MockEm, entity: unknown, where: Row, options?: Row) => {
    if (entity === CheckoutLink && options?.lockMode) em.trace.push(`lock:${String(where.id)}`)
    return mockRows(em, entity).find((row) => mockMatches(row, where)) ?? null
  },
  findWithDecryption: async (em: MockEm, entity: unknown, where: Row) => mockRows(em, entity)
    .filter((row) => mockMatches(row, where)).sort((left, right) => Number(left.sortOrder ?? 0) - Number(right.sortOrder ?? 0) || String(left.id).localeCompare(String(right.id))),
}))

import '../links'
import '../cartTemplates'

type Row = Record<string, unknown>
type StoredLog = CommandUndoLogEntry & { id: string; commandId: string; executionState: string }
type State = { links: Row[]; lines: Row[]; logs: StoredLog[] }
type MockEm = { state: State; trace: string[] }
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_PRODUCT_ID = '44444444-4444-4444-8444-444444444444'

function mockRows(em: MockEm, entity: unknown): Row[] {
  return entity === CheckoutLink ? em.state.links : entity === CheckoutLinkCartTemplate ? em.state.lines : []
}
function mockMatches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && '$in' in value) return (value.$in as unknown[]).includes(row[key])
    return value === null ? row[key] == null : row[key] === value
  })
}

function fixture() {
  const state: State = { links: [], lines: [], logs: [] }
  let saved: State | null = null
  let failure: 'child-log' | 'parent-log' | null = null
  const em = {
    state,
    trace: [] as string[],
    fork: () => em,
    isInTransaction: () => saved !== null,
    begin: async () => { saved = structuredClone(state) },
    commit: async () => { saved = null },
    rollback: async () => { if (saved) Object.assign(state, saved); saved = null },
    create: (entity: new () => object, values: Row) => Object.assign(new entity(), { id: randomUUID(), ...values }),
    persist: (row: Row) => {
      const rows = row instanceof CheckoutLink ? state.links : state.lines
      if (!rows.includes(row)) rows.push(row)
      return em
    },
    findOne: async (entity: unknown, where: Row) => mockRows(em, entity).find((row) => mockMatches(row, where)) ?? null,
    flush: async () => undefined,
    lock: async () => undefined,
    refresh: async (row: Row) => row,
    getUnitOfWork: () => ({ computeChangeSets: () => undefined, getChangeSets: () => [] }),
  }
  jest.mocked(emitCheckoutEvent).mockImplementation(async () => { expect(em.isInTransaction()).toBe(false) })
  const findLog = (id: string) => state.logs.find((log) => log.id === id)
  const service = {
    async log(input: Row, operationEm?: EntityManager) {
      expect(operationEm).toBe(em)
      expect(em.isInTransaction()).toBe(true)
      if (failure === 'child-log' && input.commandId === 'checkout.cartTemplate.create'
        || failure === 'parent-log' && input.commandId === 'checkout.link.update') throw new Error('injected history failure')
      const log = { ...input, id: randomUUID(), contextJson: input.context, executionState: 'done' } as StoredLog
      state.logs.push(log)
      return log
    },
    findById: async (id: string) => structuredClone(findLog(id) ?? null),
    async findForRecovery(id: string, scope: { tenantId: string; organizationId: string }, operationEm: EntityManager) {
      expect(operationEm).toBe(em)
      expect(em.isInTransaction()).toBe(true)
      const log = findLog(id)
      return log?.tenantId === scope.tenantId && log.organizationId === scope.organizationId ? structuredClone(log) : null
    },
    findByUndoToken: async (token: string) => structuredClone(state.logs.find((log) => log.undoToken === token) ?? null),
    async claimForUndo(id: string) {
      const log = findLog(id)
      em.trace.push(`claim-undo:${log?.commandId}`)
      if (!log || log.executionState !== 'done') return false
      log.executionState = 'undoing'
      return true
    },
    async markUndone(id: string) {
      const log = findLog(id)!
      log.executionState = 'undone'
      log.undoToken = null
    },
    async releaseUndoClaim(id: string) { findLog(id)!.executionState = 'done'; return true },
    async claimForRedo(id: string) {
      const log = findLog(id)
      em.trace.push(`claim-redo:${log?.commandId}`)
      if (!log || log.executionState !== 'undone') return false
      log.executionState = 'redoing'
      return true
    },
    async releaseRedoClaim(id: string) { findLog(id)!.executionState = 'undone'; return true },
    async completeRedoReplay(id: string) { findLog(id)!.executionState = 'redone'; return true },
    async updateTransactionalContext(input: { id: string; tenantId: string; organizationId: string; context: Row }, operationEm: EntityManager) {
      expect(operationEm).toBe(em)
      expect(em.isInTransaction()).toBe(true)
      const log = findLog(input.id)
      if (!log || log.tenantId !== input.tenantId || log.organizationId !== input.organizationId) return false
      log.contextJson = input.context
      return true
    },
  }
  const grantedFeatures = new Set(['checkout.view', 'checkout.create', 'checkout.edit', 'checkout.delete'])
  const rbacService = {
    userHasAllFeatures: async (_userId: string, required: string[]) => required.every((feature) => grantedFeatures.has(feature)),
  }
  const container = createContainer()
  const bus = new CommandBus()
  const engine = new DefaultDataEngine(em as unknown as EntityManager, container)
  container.register({ em: asValue(em), dataEngine: asValue(engine), commandBus: asValue(bus), actionLogService: asValue(service), rbacService: asValue(rbacService),
    paymentGatewayDescriptorService: asValue({}),
    currencyPrecisionService: asValue({ getCurrency: async ({ code }: { code: string }) => ({ code, decimalPlaces: 2, symbol: null }), getDecimalPlaces: async () => 2 }),
  })
  const ctx: CommandRuntimeContext = { container, auth: { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID, organizationIds: [ORG_ID], organizationScope: null }
  const liveLines = () => state.lines.filter((row) => !row.deletedAt).sort((left, right) => Number(left.sortOrder) - Number(right.sortOrder))
  const create = async () => bus.execute<Record<string, unknown>, { id: string }>('checkout.link.create', {
    input: { name: 'Bundle', checkoutType: 'simple_checkout', gatewayProviderKey: 'mock', cartTemplateLines: [line('First'), line('Second', OTHER_PRODUCT_ID)] }, ctx,
  })
  const update = async (id: string, input: Row, expected?: string) => bus.execute('checkout.link.update', {
    input: { id, ...input }, ctx: expected ? { ...ctx, request: new Request('http://localhost/api/checkout/links', {
      headers: { 'x-om-ext-optimistic-lock-expected-updated-at': expected },
    }) } : ctx,
  })
  const redo = async (logId: string) => {
    const source = await service.findById(logId)
    if (!source) throw new Error('missing source')
    const input = (source.commandPayload as { __redoInput: Row }).__redoInput
    return bus.execute(source.commandId, { input, ctx, redoLogEntry: source })
  }
  return { state, em, ctx, bus, create, update, redo, liveLines, service, grantedFeatures, fail: (stage: typeof failure) => { failure = stage } }
}

function line(name: string, productId = PRODUCT_ID): Row {
  return { productId, name, quantity: 1, currencyCode: 'EUR' }
}
function fields(row: Row): Row {
  return { id: row.id, productId: row.productId, name: row.name, quantity: row.quantity, currencyCode: row.currencyCode }
}
function lineState(setup: ReturnType<typeof fixture>) {
  return setup.liveLines().map((row) => ({ id: row.id, name: row.name, quantity: row.quantity, sortOrder: row.sortOrder }))
}

beforeEach(() => { jest.clearAllMocks(); registerCommandInterceptors([]) })
afterEach(() => registerCommandInterceptors([]))

test('the parent operation restores mixed line create/update/delete/reorder on undo, redo and another undo', async () => {
  const setup = fixture()
  const created = await setup.create()
  const before = lineState(setup)
  const [first, second] = setup.liveLines()
  const childHistoryBefore = setup.state.logs.filter((log) => log.commandId.startsWith('checkout.cartTemplate.')).length
  const result = await setup.update(created.result.id, { title: 'Edited', cartTemplateLines: [
    { ...fields(second), quantity: 4 }, line('Third', '55555555-5555-4555-8555-555555555555'),
  ] })
  const after = lineState(setup)
  expect(after.map((row) => row.name)).toEqual(['Second', 'Third'])
  expect(setup.state.logs.filter((log) => log.commandId.startsWith('checkout.cartTemplate.')).length - childHistoryBefore).toBe(4)
  await setup.bus.undo(result.logEntry.undoToken, setup.ctx)
  expect(lineState(setup)).toEqual(before)
  expect(setup.state.links[0].title).not.toBe('Edited')
  const replay = await setup.redo(result.logEntry.id)
  expect(lineState(setup)).toEqual(after)
  expect(setup.state.links[0].title).toBe('Edited')
  await setup.bus.undo(replay.logEntry.undoToken, setup.ctx)
  expect(lineState(setup)).toEqual(before)
  expect(first.id).toBe(before[0].id)
})

test('undo and redo of the returned create operation keep stable parent and line identities', async () => {
  const setup = fixture()
  const created = await setup.create()
  const before = lineState(setup)
  jest.mocked(emitCheckoutEvent).mockClear()
  await setup.bus.undo(created.logEntry.undoToken, setup.ctx)
  expect(emitCheckoutEvent).toHaveBeenCalledWith('checkout.link.deleted', expect.objectContaining({ id: created.result.id }), expect.anything())
  expect(setup.liveLines()).toEqual([])
  expect(setup.state.links[0].deletedAt).toBeInstanceOf(Date)
  const replay = await setup.redo(created.logEntry.id)
  expect((replay.result as { id: string }).id).toBe(created.result.id)
  expect(lineState(setup)).toEqual(before)
  await setup.bus.undo(replay.logEntry.undoToken, setup.ctx)
  expect(setup.liveLines()).toEqual([])
})

test('aggregate replay fails closed and changes nothing when the actor lacks checkout.edit for the line children', async () => {
  const setup = fixture()
  const created = await setup.create()
  const before = structuredClone(setup.state)
  setup.grantedFeatures.delete('checkout.edit')
  await expect(setup.bus.undo(created.logEntry.undoToken, setup.ctx)).rejects.toMatchObject({ status: 403 })
  expect(setup.state).toEqual(before)
  setup.grantedFeatures.add('checkout.edit')
  await setup.bus.undo(created.logEntry.undoToken, setup.ctx)
  expect(setup.liveLines()).toEqual([])
})

test.each(['child-log', 'parent-log'] as const)('rolls back parent, lines, history and queued events on a %s failure', async (stage) => {
  const setup = fixture()
  const created = await setup.create()
  const before = structuredClone(setup.state)
  jest.mocked(emitCheckoutEvent).mockClear()
  setup.fail(stage)
  await expect(setup.update(created.result.id, { title: 'Must roll back', cartTemplateLines: [line('Replacement')] }))
    .rejects.toThrow('injected history failure')
  expect(setup.state).toEqual(before)
  expect(emitCheckoutEvent).not.toHaveBeenCalled()
})

test('rejects stale aggregate writes and stale undo after an independently edited child', async () => {
  const setup = fixture()
  const created = await setup.create()
  const previous = (setup.state.links[0].updatedAt as Date).toISOString()
  const child = setup.liveLines()[0]
  await setup.bus.execute('checkout.cartTemplate.update', { input: { ...fields(child), quantity: 3 }, ctx: setup.ctx })
  const state = structuredClone(setup.state)
  await expect(setup.update(created.result.id, { cartTemplateLines: [] }, previous)).rejects.toMatchObject({ status: 409 })
  await expect(setup.bus.undo(created.logEntry.undoToken, setup.ctx)).rejects.toMatchObject({ status: 409 })
  expect(setup.state).toEqual(state)
})

test('a child edit and reversal after aggregate undo invalidate redo even when line fields return to their old values', async () => {
  const setup = fixture()
  const created = await setup.create()
  const result = await setup.update(created.result.id, { cartTemplateLines: [
    { ...fields(setup.liveLines()[0]), quantity: 4 }, fields(setup.liveLines()[1]),
  ] })
  await setup.bus.undo(result.logEntry.undoToken, setup.ctx)
  const child = setup.liveLines()[0]
  const independent = await setup.bus.execute('checkout.cartTemplate.update', { input: { ...fields(child), quantity: 7 }, ctx: setup.ctx })
  await setup.bus.undo(independent.logEntry.undoToken, setup.ctx)
  expect(setup.liveLines()[0].quantity).toBe(1)
  await expect(setup.redo(result.logEntry.id)).rejects.toMatchObject({ status: 409 })
})

test.each([
  ['two currencies', 422, 'cartTemplateLines.1.currencyCode', [line('First'), { ...line('Second'), currencyCode: 'USD' }]],
  ['an override in another currency', 422, 'cartTemplateLines.0.unitPriceOverride', [
    { ...line('First'), unitPriceOverride: { amount: '1', currencyCode: 'USD' } },
  ]],
  ['an override with too many decimals', 400, 'cartTemplateLines.0.unitPriceOverride', [
    { ...line('First'), unitPriceOverride: { amount: '1.234', currencyCode: 'EUR' } },
  ]],
  ['a missing product', 400, 'cartTemplateLines.0.productId', [{ name: 'Missing product', quantity: 1, currencyCode: 'EUR' }]],
  ['an unknown line id', 422, 'cartTemplateLines.0.id', [{ ...line('Foreign'), id: '99999999-9999-4999-8999-999999999999' }]],
])('preserves parent, lines and history when the list has %s', async (_label, status, field, cartTemplateLines) => {
  const setup = fixture()
  const created = await setup.create()
  const before = structuredClone(setup.state)
  await expect(setup.update(created.result.id, { title: 'Must not persist', cartTemplateLines }))
    .rejects.toMatchObject({ status, body: { fieldErrors: expect.objectContaining({ [String(field)]: expect.any(String) }) } })
  expect(setup.state).toEqual(before)
})

test('an unchanged list creates no child history and an absent list leaves line state untouched', async () => {
  const setup = fixture()
  const created = await setup.create()
  const before = lineState(setup)
  const childHistoryBefore = setup.state.logs.filter((log) => log.commandId.startsWith('checkout.cartTemplate.')).length
  await setup.update(created.result.id, { cartTemplateLines: setup.liveLines().map(fields) })
  expect(setup.state.logs.filter((log) => log.commandId.startsWith('checkout.cartTemplate.'))).toHaveLength(childHistoryBefore)
  expect(lineState(setup)).toEqual(before)
  await setup.update(created.result.id, { title: 'Parent only' })
  expect(lineState(setup)).toEqual(before)
})

test('an empty desired list can switch back to pay_link and undo restores its lines and checkout type', async () => {
  const setup = fixture()
  const created = await setup.create()
  const before = lineState(setup)
  const result = await setup.update(created.result.id, { checkoutType: 'pay_link', cartTemplateLines: [] })
  expect(setup.liveLines()).toEqual([])
  expect(setup.state.links[0].checkoutType).toBe('pay_link')
  await setup.bus.undo(result.logEntry.undoToken, setup.ctx)
  expect(lineState(setup)).toEqual(before)
  expect(setup.state.links[0].checkoutType).toBe('simple_checkout')
})

test('changing list currency recreates lines inside the aggregate and undo revives the original ids', async () => {
  const setup = fixture()
  const created = await setup.create()
  const before = lineState(setup)
  const originalIds = before.map((row) => row.id)
  const result = await setup.update(created.result.id, { cartTemplateLines: setup.liveLines().map((row) => ({ ...fields(row), currencyCode: 'USD' })) })
  expect(setup.liveLines().every((row) => row.currencyCode === 'USD' && !originalIds.includes(row.id))).toBe(true)
  await setup.bus.undo(result.logEntry.undoToken, setup.ctx)
  expect(lineState(setup)).toEqual(before)
  expect(setup.liveLines().every((row) => row.currencyCode === 'EUR')).toBe(true)
})

test('pay_link targets refuse nonempty cart lines without persisting parent changes', async () => {
  const setup = fixture()
  const created = await setup.create()
  await setup.update(created.result.id, { checkoutType: 'pay_link' })
  const before = structuredClone(setup.state)
  await expect(setup.update(created.result.id, { title: 'Must not persist', cartTemplateLines: [line('Refused')] }))
    .rejects.toMatchObject({ status: 422, body: { fieldErrors: { cartTemplateLines: 'checkout.validation.cartTemplateLines.simpleCheckoutOnly' } } })
  expect(setup.state).toEqual(before)
})

test('flat-rate-only mismatch is rejected but a flat rate and the complete list can change currency together', async () => {
  const setup = fixture()
  const created = await setup.create()
  const before = structuredClone(setup.state)
  await expect(setup.update(created.result.id, { flatRateShipping: { amount: '5', currencyCode: 'USD' } }))
    .rejects.toMatchObject({ status: 422, body: { fieldErrors: { flatRateShipping: 'checkout.validation.flatRateShipping.lineCurrencyMismatch' } } })
  expect(setup.state).toEqual(before)
  await setup.update(created.result.id, { flatRateShipping: { amount: '5', currencyCode: 'USD' },
    cartTemplateLines: setup.liveLines().map((row) => ({ ...fields(row), currencyCode: 'USD' })),
  })
  expect(setup.state.links[0].flatRateShipping).toMatchObject({ currencyCode: 'USD' })
  expect(setup.liveLines().every((row) => row.currencyCode === 'USD')).toBe(true)
  await setup.update(created.result.id, { flatRateShipping: null })
  expect(setup.state.links[0].flatRateShipping).toBeNull()
})


test('parent and standalone child replay both lock the parent before claiming source history', async () => {
  const setup = fixture()
  const created = await setup.create()
  setup.em.trace.length = 0
  await setup.bus.undo(created.logEntry.undoToken, setup.ctx)
  expect(setup.em.trace[0]).toBe(`lock:${created.result.id}`)
  expect(setup.em.trace.indexOf('claim-undo:checkout.link.create')).toBeGreaterThan(0)
  setup.em.trace.length = 0
  await setup.redo(created.logEntry.id)
  expect(setup.em.trace[0]).toBe(`lock:${created.result.id}`)
  expect(setup.em.trace.indexOf('claim-redo:checkout.link.create')).toBeGreaterThan(0)
  const standalone = await setup.bus.execute('checkout.cartTemplate.update', {
    input: { ...fields(setup.liveLines()[0]), quantity: 3 }, ctx: setup.ctx,
  })
  setup.em.trace.length = 0
  await setup.bus.undo(standalone.logEntry.undoToken, setup.ctx)
  expect(setup.em.trace[0]).toBe(`lock:${created.result.id}`)
  expect(setup.em.trace.indexOf('claim-undo:checkout.cartTemplate.update')).toBeGreaterThan(0)
})


test('rolls back both aggregates when an interceptor rewrites a child to another link', async () => {
  const setup = fixture()
  const first = await setup.create()
  const second = await setup.create()
  const before = structuredClone(setup.state)
  jest.mocked(emitCheckoutEvent).mockClear()
  registerCommandInterceptors([{ moduleId: 'checkout', interceptors: [{
    id: 'checkout.test.wrong-parent', targetCommand: 'checkout.cartTemplate.create',
    beforeExecute: async () => ({ ok: true, modifiedInput: { linkId: second.result.id } }),
  }] }])
  await expect(setup.update(first.result.id, { cartTemplateLines: [line('Replacement', '55555555-5555-4555-8555-555555555555')] }))
    .rejects.toThrow('Cart template aggregate requires durable undoable child history')
  expect(setup.state).toEqual(before)
  expect(emitCheckoutEvent).not.toHaveBeenCalled()
})

test.each(['absent', 'findForRecovery', 'updateTransactionalContext'] as const)('refuses aggregate creation before any mutation when history capability is %s', async (missing) => {
  const setup = fixture()
  setup.ctx.container.register('actionLogService', asValue(missing === 'absent' ? undefined : { ...setup.service, [missing]: undefined }))
  await expect(setup.create()).rejects.toMatchObject({ status: 503, body: { code: 'checkout_link_history_unavailable' } })
  expect(setup.state).toEqual({ links: [], lines: [], logs: [] })
  expect(emitCheckoutEvent).not.toHaveBeenCalled()
})

test('requires complete history before clearing existing children, while header-only writes remain available', async () => {
  const setup = fixture()
  const created = await setup.create()
  setup.ctx.container.register('actionLogService', asValue({ ...setup.service, updateTransactionalContext: undefined }))
  await setup.update(created.result.id, { title: 'Header stays available' })
  const before = structuredClone(setup.state)
  jest.mocked(emitCheckoutEvent).mockClear()
  await expect(setup.update(created.result.id, { title: 'Must not persist', cartTemplateLines: [] }))
    .rejects.toMatchObject({ status: 503 })
  expect(setup.state).toEqual(before)
  expect(emitCheckoutEvent).not.toHaveBeenCalled()
})

test('an empty list without children keeps ordinary parent undo and redo when aggregate history is unavailable', async () => {
  const setup = fixture()
  setup.ctx.container.register('actionLogService', asValue({ ...setup.service, findForRecovery: undefined, updateTransactionalContext: undefined }))
  const created = await setup.bus.execute<Record<string, unknown>, { id: string }>('checkout.link.create', {
    input: { name: 'Empty link', checkoutType: 'simple_checkout', gatewayProviderKey: 'mock', cartTemplateLines: [] }, ctx: setup.ctx,
  })
  expect(setup.liveLines()).toEqual([])
  const updated = await setup.update(created.result.id, { title: 'Empty parent update', cartTemplateLines: [] })
  await setup.bus.undo(updated.logEntry.undoToken, setup.ctx)
  await setup.bus.execute('checkout.cartTemplate.create', {
    input: { ...line('Later independent child'), linkId: created.result.id }, ctx: setup.ctx,
  })
  const independentLines = lineState(setup)
  await setup.redo(updated.logEntry.id)
  expect(setup.state.links[0].title).toBe('Empty parent update')
  expect(lineState(setup)).toEqual(independentLines)
  expect(setup.liveLines()).toHaveLength(1)
})

test.each(['undo', 'redo'] as const)('refuses aggregate %s before mutations when history loses a required capability', async (operation) => {
  const setup = fixture()
  const created = await setup.create()
  const updated = await setup.update(created.result.id, {
    cartTemplateLines: setup.liveLines().map((row, index) => ({ ...fields(row), quantity: index + 3 })),
  })
  if (operation === 'redo') await setup.bus.undo(updated.logEntry.undoToken, setup.ctx)
  setup.ctx.container.register('actionLogService', asValue({ ...setup.service, updateTransactionalContext: undefined }))
  const before = structuredClone(setup.state)
  jest.mocked(emitCheckoutEvent).mockClear()
  await expect(operation === 'undo' ? setup.bus.undo(updated.logEntry.undoToken, setup.ctx) : setup.redo(updated.logEntry.id))
    .rejects.toMatchObject({ status: 503, body: { code: 'checkout_link_history_unavailable' } })
  expect(setup.state).toEqual(before)
  expect(emitCheckoutEvent).not.toHaveBeenCalled()
})
