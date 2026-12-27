/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { beginTransactionLifetime, completeTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import {
  clearPaymentGatewayDescriptors,
  registerPaymentGatewayDescriptor,
} from '@open-mercato/shared/modules/payment_gateways/types'
import { CheckoutLink, CheckoutLinkCartTemplate } from '../../data/entities'
import { emitCheckoutEvent } from '../../events'

const ORG_ID = '123e4567-e89b-12d3-a456-426614174000'
const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const OTHER_ORG_ID = '123e4567-e89b-12d3-a456-426614174002'
const LINK_ID = '123e4567-e89b-12d3-a456-426614174010'
const PRODUCT_ID = '123e4567-e89b-12d3-a456-426614174040'
const LINE_A = '123e4567-e89b-12d3-a456-4266141740a1'
const LINE_B = '123e4567-e89b-12d3-a456-4266141740a2'
const LINE_C = '123e4567-e89b-12d3-a456-4266141740a3'

type StoredRow = Record<string, unknown>

const mockStore: { links: StoredRow[]; lines: StoredRow[] } = { links: [], lines: [] }
const mockCalls: string[] = []

function mockMatches(row: StoredRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => (value === null ? row[key] == null : row[key] === value))
}

function mockRowsFor(entity: unknown): StoredRow[] {
  return entity === CheckoutLink ? mockStore.links : mockStore.lines
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) =>
    mockRowsFor(entity).find((row) => mockMatches(row, where)) ?? null),
  findWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) =>
    mockRowsFor(entity)
      .filter((row) => mockMatches(row, where))
      .sort((left, right) => Number(left.sortOrder) - Number(right.sortOrder) || String(left.id).localeCompare(String(right.id)))),
}))

jest.mock('../../events', () => ({
  emitCheckoutEvent: jest.fn(async (eventId: string) => {
    mockCalls.push(`emit:${eventId}`)
  }),
}))

import '../cartTemplates'

const ACTIVE_CURRENCIES: Record<string, number> = { USD: 2, EUR: 2, JPY: 0 }

let generatedId = 0

function makeContext(orgId = ORG_ID) {
  const em = {
    create: jest.fn((entity: new () => object, data: StoredRow) =>
      Object.assign(new entity(), { id: data.id ?? `00000000-0000-4000-8000-00000000000${++generatedId}`, ...data })),
    persist: jest.fn((row: StoredRow) => {
      if (!mockStore.lines.includes(row)) mockStore.lines.push(row)
    }),
    flush: jest.fn(async () => {
      mockCalls.push('flush')
    }),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  const services: Record<string, unknown> = {
    em,
    currencyPrecisionService: {
      getCurrency: async ({ code }: { code: string }) =>
        code in ACTIVE_CURRENCIES ? { code, decimalPlaces: ACTIVE_CURRENCIES[code], symbol: null } : null,
      getDecimalPlaces: async ({ code }: { code: string }) => ACTIVE_CURRENCIES[code] ?? null,
    },
  }
  const ctx = {
    container: {
      resolve: (name: string) => {
        if (!(name in services)) throw new Error(`[internal] missing ${name}`)
        return services[name]
      },
    },
    auth: { sub: 'user-1', orgId, tenantId: TENANT_ID },
    organizationScope: null,
    selectedOrganizationId: orgId,
    organizationIds: [orgId],
  } as unknown as CommandRuntimeContext
  return { ctx, em }
}

function seedLink(overrides: StoredRow = {}): StoredRow {
  const link = Object.assign(new CheckoutLink(), {
    id: LINK_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    name: 'Cart link',
    slug: 'cart-link',
    checkoutType: 'simple_checkout',
    gatewayProviderKey: 'mock',
    isLocked: false,
    updatedAt: new Date('2026-06-01T10:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  }) as unknown as StoredRow
  mockStore.links.push(link)
  return link
}

function seedLine(id: string, overrides: StoredRow = {}): StoredRow {
  const line = Object.assign(new CheckoutLinkCartTemplate(), {
    id,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    linkId: LINK_ID,
    productId: PRODUCT_ID,
    variantId: null,
    name: `Line ${id.slice(-2)}`,
    description: null,
    sku: null,
    quantity: 1,
    unitPriceOverride: null,
    currencyCode: 'USD',
    imageUrl: null,
    isQuantityEditable: false,
    sortOrder: 0,
    deletedAt: null,
    ...overrides,
  }) as unknown as StoredRow
  mockStore.lines.push(line)
  return line
}

function handler(commandId: string) {
  const registered = commandRegistry.get(commandId)
  if (!registered) throw new Error(`[internal] command ${commandId} not registered`)
  return registered
}

async function run(commandId: string, input: Record<string, unknown>, ctx: CommandRuntimeContext) {
  const command = handler(commandId)
  const prepared = command.prepare ? await command.prepare(input, ctx) : {}
  const result = await command.execute(input, ctx)
  const after = command.captureAfter ? await command.captureAfter(input, result, ctx) : undefined
  const snapshots = { before: (prepared as { before?: unknown }).before, after }
  const log = command.buildLog ? await command.buildLog({ input, result, snapshots, ctx }) : null
  return { result: result as Record<string, unknown>, log: log as Record<string, unknown> | null }
}

async function undo(commandId: string, log: Record<string, unknown> | null, ctx: CommandRuntimeContext) {
  const command = handler(commandId)
  if (!command.undo) throw new Error(`[internal] ${commandId} has no undo`)
  await command.undo({ input: {}, ctx, logEntry: { commandPayload: log?.payload } as never })
}

function liveLines() {
  return mockStore.lines
    .filter((line) => line.deletedAt == null)
    .sort((left, right) => Number(left.sortOrder) - Number(right.sortOrder))
}

const lineInput = {
  productId: PRODUCT_ID,
  name: 'Coffee',
  quantity: 2,
  currencyCode: 'USD',
}

describe('checkout.cartTemplate.* commands', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockStore.links.length = 0
    mockStore.lines.length = 0
    mockCalls.length = 0
    clearPaymentGatewayDescriptors()
  })

  afterEach(() => clearPaymentGatewayDescriptors())

  it('creates a line with a gross override, touches the link and emits after the flush; undo and redo remove and restore it', async () => {
    const link = seedLink()
    seedLine(LINE_A, { sortOrder: 0, productId: '123e4567-e89b-12d3-a456-426614174041' })
    const { ctx } = makeContext()

    const { result, log } = await run('checkout.cartTemplate.create', {
      ...lineInput,
      linkId: LINK_ID,
      unitPriceOverride: { amount: '12.50', currencyCode: 'USD' },
      isQuantityEditable: true,
    }, ctx)

    const created = mockStore.lines.find((line) => line.id === result.id)
    expect(created).toMatchObject({ linkId: LINK_ID, name: 'Coffee', quantity: 2, sortOrder: 1, isQuantityEditable: true })
    expect(created?.unitPriceOverride).toBeInstanceOf(MoneyColumns)
    expect(created?.unitPriceOverride).toMatchObject({ amount: '12.5', currencyCode: 'USD', currencyDecimalPlaces: 2 })
    expect((link.updatedAt as Date).getTime()).toBeGreaterThan(new Date('2026-06-01T10:00:00.000Z').getTime())
    expect(mockCalls).toEqual(['flush', 'emit:checkout.cartTemplate.created'])
    expect(emitCheckoutEvent).toHaveBeenCalledWith(
      'checkout.cartTemplate.created',
      expect.objectContaining({ linkId: LINK_ID, templateLineId: result.id }),
      expect.anything(),
    )
    expect(log).toMatchObject({ resourceKind: 'checkout.cartTemplate', resourceId: result.id, parentResourceId: LINK_ID })

    await undo('checkout.cartTemplate.create', log, ctx)
    expect(created?.deletedAt).toBeInstanceOf(Date)

    const redo = handler('checkout.cartTemplate.create').redo
    if (!redo) throw new Error('[internal] create has no redo')
    await redo({ input: {}, ctx, logEntry: { commandPayload: log?.payload } as never })
    expect(created?.deletedAt).toBeNull()
  })

  it('updates a line in full and undo restores the before-snapshot', async () => {
    const link = seedLink()
    const row = seedLine(LINE_A, {
      sku: 'SKU-1',
      unitPriceOverride: Object.assign(new MoneyColumns(), { amount: '5', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
    })
    const { ctx } = makeContext()

    const { log } = await run('checkout.cartTemplate.update', { ...lineInput, id: LINE_A, name: 'Tea', quantity: 3 }, ctx)
    expect(row).toMatchObject({ name: 'Tea', quantity: 3, sku: null, unitPriceOverride: null })
    expect((link.updatedAt as Date).getTime()).toBeGreaterThan(new Date('2026-06-01T10:00:00.000Z').getTime())
    expect(mockCalls).toEqual(['flush', 'emit:checkout.cartTemplate.updated'])

    await undo('checkout.cartTemplate.update', log, ctx)
    expect(row).toMatchObject({ name: 'Line a1', quantity: 1, sku: 'SKU-1' })
    expect(row.unitPriceOverride).toMatchObject({ amount: '5', currencyCode: 'USD', currencyDecimalPlaces: 2 })
  })

  it('deletes a line and undo restores it', async () => {
    seedLink()
    const row = seedLine(LINE_A)
    const { ctx } = makeContext()

    const { log } = await run('checkout.cartTemplate.delete', { id: LINE_A }, ctx)
    expect(row.deletedAt).toBeInstanceOf(Date)
    expect(mockCalls).toEqual(['flush', 'emit:checkout.cartTemplate.deleted'])

    await undo('checkout.cartTemplate.delete', log, ctx)
    expect(row.deletedAt).toBeNull()
    expect(liveLines().map((line) => line.id)).toEqual([LINE_A])
  })

  it('reorders every live line and undo restores the previous order', async () => {
    seedLink()
    seedLine(LINE_A, { sortOrder: 0 })
    seedLine(LINE_B, { sortOrder: 1 })
    seedLine(LINE_C, { sortOrder: 2 })
    const { ctx } = makeContext()

    const { log } = await run('checkout.cartTemplate.reorder', { linkId: LINK_ID, orderedIds: [LINE_C, LINE_A, LINE_B] }, ctx)
    expect(liveLines().map((line) => line.id)).toEqual([LINE_C, LINE_A, LINE_B])
    expect(mockCalls).toEqual(['flush', 'emit:checkout.cartTemplate.reordered'])
    expect(emitCheckoutEvent).toHaveBeenCalledWith(
      'checkout.cartTemplate.reordered',
      expect.objectContaining({ linkId: LINK_ID }),
      expect.anything(),
    )

    await undo('checkout.cartTemplate.reorder', log, ctx)
    expect(liveLines().map((line) => line.id)).toEqual([LINE_A, LINE_B, LINE_C])
  })

  it('refuses a reorder that does not name every live line once', async () => {
    seedLink()
    seedLine(LINE_A, { sortOrder: 0 })
    seedLine(LINE_B, { sortOrder: 1 })
    const { ctx } = makeContext()
    await expect(run('checkout.cartTemplate.reorder', { linkId: LINK_ID, orderedIds: [LINE_A, LINE_A] }, ctx))
      .rejects.toMatchObject({ status: 422 })
  })

  it('refuses a line in another currency than the other live lines with a 422 field error', async () => {
    seedLink()
    seedLine(LINE_A, { currencyCode: 'USD' })
    seedLine(LINE_B, { currencyCode: 'USD', sortOrder: 1 })
    const { ctx, em } = makeContext()
    await expect(run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID, currencyCode: 'EUR' }, ctx))
      .rejects.toMatchObject({ status: 422, body: { fieldErrors: { currencyCode: 'checkout.validation.cartTemplateLines.singleCurrency' } } })
    await expect(run('checkout.cartTemplate.update', { ...lineInput, id: LINE_A, currencyCode: 'EUR' }, ctx))
      .rejects.toMatchObject({ status: 422 })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('lets the only line change its currency', async () => {
    seedLink()
    const row = seedLine(LINE_A, { currencyCode: 'USD' })
    const { ctx } = makeContext()
    await run('checkout.cartTemplate.update', { ...lineInput, id: LINE_A, currencyCode: 'EUR' }, ctx)
    expect(row.currencyCode).toBe('EUR')
  })

  it('refuses an override in another currency than the line with a 422 field error', async () => {
    seedLink()
    const { ctx, em } = makeContext()
    await expect(run('checkout.cartTemplate.create', {
      ...lineInput,
      linkId: LINK_ID,
      unitPriceOverride: { amount: '3', currencyCode: 'EUR' },
    }, ctx)).rejects.toMatchObject({
      status: 422,
      body: { fieldErrors: { unitPriceOverride: 'checkout.validation.cartTemplateLines.overrideCurrency' } },
    })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it.each([
    ['an unknown currency', { amount: '3', currencyCode: 'GBP' }, 'GBP'],
    ['too many decimals', { amount: '3.555', currencyCode: 'USD' }, 'USD'],
  ])('answers 400 for an override in %s', async (_label, unitPriceOverride, currencyCode) => {
    seedLink()
    const { ctx, em } = makeContext()
    await expect(run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID, currencyCode, unitPriceOverride }, ctx))
      .rejects.toMatchObject({
        status: 400,
        body: { fieldErrors: { unitPriceOverride: 'checkout.validation.cartTemplateLines.unitPriceOverrideInvalid' } },
      })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('answers 400 for a line without a product', async () => {
    seedLink()
    const { ctx } = makeContext()
    const { productId: _productId, ...withoutProduct } = lineInput
    await expect(run('checkout.cartTemplate.create', { ...withoutProduct, linkId: LINK_ID }, ctx))
      .rejects.toMatchObject({ status: 400, body: { fieldErrors: { productId: expect.any(String) } } })
  })

  it('refuses a currency the link gateway does not support', async () => {
    registerPaymentGatewayDescriptor({ providerKey: 'mock', label: 'Mock', sessionConfig: { supportedCurrencies: ['EUR'] } })
    seedLink()
    const { ctx, em } = makeContext()
    await expect(run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID }, ctx)).rejects.toMatchObject({ status: 422 })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('refuses a line in another currency than the link flat rate with a 422 flat rate field error', async () => {
    seedLink({ flatRateShipping: Object.assign(new MoneyColumns(), { amount: '5', currencyCode: 'EUR', currencyDecimalPlaces: 2 }) })
    const { ctx, em } = makeContext()
    await expect(run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID }, ctx)).rejects.toMatchObject({
      status: 422,
      body: { fieldErrors: { flatRateShipping: 'checkout.validation.flatRateShipping.lineCurrencyMismatch' } },
    })
    expect(em.persist).not.toHaveBeenCalled()
    await run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID, currencyCode: 'EUR' }, ctx)
    expect(liveLines()).toHaveLength(1)
  })

  it('refuses every write on a locked link with the link edit message', async () => {
    seedLink({ isLocked: true })
    seedLine(LINE_A)
    const { ctx, em } = makeContext()
    const locked = { status: 422, body: { error: 'This link has active transactions and cannot be edited' } }
    await expect(run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID }, ctx)).rejects.toMatchObject(locked)
    await expect(run('checkout.cartTemplate.update', { ...lineInput, id: LINE_A }, ctx)).rejects.toMatchObject(locked)
    await expect(run('checkout.cartTemplate.delete', { id: LINE_A }, ctx)).rejects.toMatchObject(locked)
    await expect(run('checkout.cartTemplate.reorder', { linkId: LINK_ID, orderedIds: [LINE_A] }, ctx)).rejects.toMatchObject(locked)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses to add, update or reorder lines on a pay_link link but lets a stale line be deleted', async () => {
    seedLink({ checkoutType: 'pay_link' })
    const row = seedLine(LINE_A)
    const { ctx } = makeContext()
    await expect(run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID }, ctx)).rejects.toMatchObject({ status: 422 })
    await expect(run('checkout.cartTemplate.update', { ...lineInput, id: LINE_A }, ctx)).rejects.toMatchObject({ status: 422 })
    await expect(run('checkout.cartTemplate.reorder', { linkId: LINK_ID, orderedIds: [LINE_A] }, ctx)).rejects.toMatchObject({ status: 422 })
    await run('checkout.cartTemplate.delete', { id: LINE_A }, ctx)
    expect(row.deletedAt).toBeInstanceOf(Date)
  })

  it('answers 404 for a link or line in another organization', async () => {
    seedLink()
    seedLine(LINE_A)
    const { ctx, em } = makeContext(OTHER_ORG_ID)
    await expect(run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID }, ctx)).rejects.toMatchObject({ status: 404 })
    await expect(run('checkout.cartTemplate.update', { ...lineInput, id: LINE_A }, ctx)).rejects.toMatchObject({ status: 404 })
    await expect(run('checkout.cartTemplate.delete', { id: LINE_A }, ctx)).rejects.toMatchObject({ status: 404 })
    await expect(run('checkout.cartTemplate.reorder', { linkId: LINK_ID, orderedIds: [] }, ctx)).rejects.toMatchObject({ status: 404 })
    expect(em.flush).not.toHaveBeenCalled()
  })
  it('advances the parent version on every child write even when the clock is behind its previous version', async () => {
    const previous = Date.now() + 60_000
    const link = seedLink({ updatedAt: new Date(previous) })
    const { ctx } = makeContext()
    const { result } = await run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID }, ctx)
    expect((link.updatedAt as Date).getTime()).toBe(previous + 1)
    await run('checkout.cartTemplate.delete', { id: result.id }, ctx)
    expect((link.updatedAt as Date).getTime()).toBe(previous + 2)
  })

  it.each(['committed', 'rolled_back'] as const)('publishes child events only after a committed transaction, outcome %s', async (outcome) => {
    seedLink()
    const { ctx, em } = makeContext()
    const transactionalEm = em as unknown as NonNullable<CommandRuntimeContext['transactionalEm']>
    const transactionLifetime = beginTransactionLifetime(transactionalEm)
    await run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID }, { ...ctx, transactionalEm, transactionLifetime })
    expect(emitCheckoutEvent).not.toHaveBeenCalled()
    await completeTransactionLifetime(transactionalEm, transactionLifetime, outcome)
    expect(emitCheckoutEvent).toHaveBeenCalledTimes(outcome === 'committed' ? 1 : 0)
  })

  it('does not persist or emit when the enclosing transactional write guard refuses the child input', async () => {
    seedLink()
    const { ctx, em } = makeContext()
    const refusal = new Error('[internal] enclosing write refused')
    ctx.beforeTransactionalWrite = async () => { throw refusal }
    await expect(run('checkout.cartTemplate.create', { ...lineInput, linkId: LINK_ID }, ctx)).rejects.toBe(refusal)
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(emitCheckoutEvent).not.toHaveBeenCalled()
  })

})
