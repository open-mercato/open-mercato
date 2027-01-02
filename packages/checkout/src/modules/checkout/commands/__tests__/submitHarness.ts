import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import type { SalesAdjustmentDraft, SalesLineSnapshot } from '@open-mercato/core/modules/sales/lib/types'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CheckoutLink, CheckoutSession } from '../../data/entities'
import { priceDelivery, toPricedOption } from '../../lib/deliveryPricing'
import { readStoredShippingMethod } from '../../lib/sessionView'

export const TENANT_ID = '11111111-1111-4111-8111-111111111111'
export const ORG_ID = '22222222-2222-4222-8222-222222222222'
export const SESSION_ID = '33333333-3333-4333-8333-333333333333'
export const CART_ID = '44444444-4444-4444-8444-444444444444'
export const LINK_ID = '55555555-5555-4555-8555-555555555555'
export const ORDER_ID = '66666666-6666-4666-8666-666666666666'
export const CHANNEL_ID = '77777777-7777-4777-8777-777777777777'
export const PRODUCT_ID = '88888888-8888-4888-8888-888888888888'
export const DRAFT_ENTRY = '99999999-9999-4999-8999-999999999991'
export const CANCELED_ENTRY = '99999999-9999-4999-8999-999999999992'
export const CONFIRMED_ENTRY = '99999999-9999-4999-8999-999999999993'
export const IDEMPOTENCY_KEY = 'submit-key-0000000001'
export const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
export const UPDATED_AT = new Date('2026-12-31T10:00:00.000Z')
export const CART_UPDATED_AT = '2026-12-31T09:59:00.000Z'

export type Row = Record<string, unknown>

export type SessionState = {
  id: string
  tenantId: string
  organizationId: string
  cartId: string
  linkId: string | null
  status: string
  channel: string
  currencyCode: string
  email: string | null
  phone: string | null
  shippingAddress: Row | null
  billingAddress: Row | null
  billingSameAsShipping: boolean
  shippingMethod: Row | null
  paymentMethodCode: string | null
  quotedTotals: Row | null
  expiresAt: Date
  updatedAt: Date
  submitAttempt: number
  submitProgress: string | null
  salesOrderId: string | null
  failureCode: string | null
  failureDetail: string | null
  linkSlotAttempt: number | null
  pendingEvents: Row[] | null
  completedAt: Date | null
  deletedAt: null
}

export type DbState = {
  session: SessionState
  link: { id: string; activeReservationCount: number; completionCount: number; isLocked: boolean; maxCompletions: number | null; salesChannelId: string | null; gatewayProviderKey: string | null } | null
  attempts: Array<{ attempt: number; idempotencyKey: string; outcome: string; terminalResult: unknown; salesOrderId: string | null }>
  events: Row[]
  executed: string[]
  cartSessions: Row[]
}

export function line(overrides: Partial<SalesLineSnapshot> = {}): SalesLineSnapshot {
  return {
    kind: 'product',
    productId: PRODUCT_ID,
    productVariantId: null,
    name: 'Taxed product',
    quantity: 2,
    currencyCode: 'EUR',
    unitPriceNet: 10,
    unitPriceGross: 12.3,
    unitPriceNetExact: '10.00',
    unitPriceGrossExact: '12.30',
    taxRate: 23,
    ...overrides,
  } as SalesLineSnapshot
}

/** A CA3-shaped 10% order discount: both amounts, and `metadata.taxRate` for the split. */
export function discountDraft(overrides: Partial<SalesAdjustmentDraft> = {}): SalesAdjustmentDraft {
  return {
    scope: 'order',
    kind: 'discount',
    promotionId: 'promo-cart-10',
    amountNet: 2,
    amountGross: 2.46,
    amountNetExact: '2.00',
    amountGrossExact: '2.46',
    currencyCode: 'EUR',
    metadata: { taxRate: '23' },
    ...overrides,
  } as SalesAdjustmentDraft
}

export async function cartTotals(lines: SalesLineSnapshot[], adjustments: SalesAdjustmentDraft[]): Promise<Record<string, unknown>> {
  const sales = new DefaultSalesCalculationService()
  const result = await sales.calculateDocumentTotals({
    documentKind: 'quote',
    lines,
    adjustments,
    context: { ...scope, currencyCode: 'EUR', amountDecimalPlaces: 2 },
  })
  return { ...(result.totals as Record<string, unknown>) }
}

export function eur(amount: string) {
  return { amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 }
}

export function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: SESSION_ID,
    ...scope,
    cartId: CART_ID,
    linkId: null,
    status: 'open',
    channel: 'api',
    currencyCode: 'EUR',
    email: 'buyer@example.com',
    phone: '+48 600 100 200',
    shippingAddress: { name: 'Ada Buyer', addressLine1: 'Main 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' },
    billingAddress: null,
    billingSameAsShipping: true,
    shippingMethod: {
      deliveryMethodCode: 'courier',
      providerKey: null,
      serviceCode: null,
      label: 'Courier',
      cost: eur('10.00'),
      estimatedDays: 2,
      quotedAt: '2026-12-31T09:59:30.000Z',
      source: 'flat_rate',
      taxRate: '23',
    },
    paymentMethodCode: 'stripe',
    quotedTotals: null,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    updatedAt: UPDATED_AT,
    submitAttempt: 0,
    submitProgress: null,
    salesOrderId: null,
    failureCode: null,
    failureDetail: null,
    linkSlotAttempt: null,
    pendingEvents: null,
    completedAt: null,
    deletedAt: null,
    ...overrides,
  }
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

const COLUMN_TO_FIELD: Record<string, keyof SessionState> = {
  status: 'status',
  submit_progress: 'submitProgress',
  failure_code: 'failureCode',
  failure_detail: 'failureDetail',
  sales_order_id: 'salesOrderId',
}

function countPlaceholders(text: string): number {
  return (text.match(/\?/g) ?? []).length
}

function applyCheckpoint(state: DbState, sql: string, params: unknown[]): unknown[] {
  const [, setPart, wherePart] = /SET (.*) WHERE (.*) RETURNING id/.exec(sql) ?? []
  if (!setPart || !wherePart) throw new Error(`unparsed checkpoint ${sql}`)
  const assignments = setPart.split(/, (?=[a-z_]+ = )/)
  let index = 0
  const pending: Array<() => void> = []
  for (const assignment of assignments) {
    const [column] = assignment.split(' = ')
    const placeholders = countPlaceholders(assignment)
    const value = params[index]
    index += placeholders
    if (column === 'updated_at') continue
    if (column === 'completed_at') { pending.push(() => { state.session.completedAt ??= new Date() }); continue }
    const field = COLUMN_TO_FIELD[column]
    if (!field) throw new Error(`unknown checkpoint column ${column}`)
    if (assignment.includes('coalesce(sales_order_id')) {
      pending.push(() => { state.session.salesOrderId ??= value as string })
    } else {
      pending.push(() => { (state.session as Record<string, unknown>)[field] = value })
    }
  }
  const [id, tenantId, organizationId, attempt] = params.slice(index, index + 4)
  index += 4
  const statusCount = countPlaceholders(/status IN \(([^)]*)\)/.exec(wherePart)?.[1] ?? '')
  const statuses = params.slice(index, index + statusCount) as string[]
  index += statusCount
  const priorCount = countPlaceholders(/submit_progress IN \(([^)]*)\)/.exec(wherePart)?.[1] ?? '')
  const priors = params.slice(index, index + priorCount) as string[]
  const allowsNull = wherePart.includes('submit_progress IS NULL')
  const session = state.session
  const matches = session.id === id
    && session.tenantId === tenantId
    && session.organizationId === organizationId
    && session.submitAttempt === attempt
    && statuses.includes(session.status)
    && (session.submitProgress === null ? allowsNull : priors.includes(session.submitProgress))
  if (!matches) return []
  for (const apply of pending) apply()
  session.updatedAt = new Date()
  return [{ id: session.id }]
}

function route(state: DbState, rawSql: string, params: unknown[]): unknown[] {
  const sql = rawSql.replace(/\s+/g, ' ').trim()
  state.executed.push(sql)
  const session = state.session
  if (sql.startsWith('SELECT status, expires_at, updated_at, link_id FROM checkout_sessions')) {
    return [{ status: session.status, expires_at: session.expiresAt, updated_at: session.updatedAt, link_id: session.linkId }]
  }
  if (sql.startsWith("UPDATE checkout_sessions SET status = 'submitting'")) {
    if (session.status !== 'open') return []
    session.status = 'submitting'
    session.submitAttempt += 1
    session.submitProgress = null
    session.failureCode = null
    session.updatedAt = new Date()
    return [{ submit_attempt: session.submitAttempt }]
  }
  if (sql.startsWith('INSERT INTO checkout_session_attempts')) {
    const [, , , attempt, idempotencyKey] = params as [string, string, string, number, string]
    if (state.attempts.some((row) => row.idempotencyKey === idempotencyKey || row.attempt === attempt)) {
      throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })
    }
    state.attempts.push({ attempt, idempotencyKey, outcome: 'in_flight', terminalResult: null, salesOrderId: null })
    return []
  }
  if (sql.startsWith('UPDATE checkout_session_attempts')) {
    const [outcome, terminalResult, salesOrderId, , , , attempt] = params as [string, string | null, string | null, string, string, string, number]
    const row = state.attempts.find((entry) => entry.attempt === attempt)
    if (row) {
      row.outcome = outcome
      row.terminalResult = terminalResult === null ? null : JSON.parse(terminalResult)
      row.salesOrderId = salesOrderId ?? row.salesOrderId
    }
    return []
  }
  if (sql.includes('active_reservation_count + 1')) {
    const link = state.link
    if (!link || (link.maxCompletions !== null && link.completionCount + link.activeReservationCount >= link.maxCompletions)) return []
    link.activeReservationCount += 1
    link.isLocked = true
    return [{ active_reservation_count: link.activeReservationCount }]
  }
  if (sql.startsWith('UPDATE checkout_sessions SET link_slot_attempt = ? ')) {
    if (session.linkSlotAttempt != null) return []
    session.linkSlotAttempt = params[0] as number
    return [{ id: session.id }]
  }
  if (sql.startsWith('UPDATE checkout_sessions SET link_slot_attempt = NULL')) {
    if (session.linkSlotAttempt !== params[3]) return []
    session.linkSlotAttempt = null
    return [{ id: session.id }]
  }
  if (sql.includes('GREATEST(active_reservation_count - 1, 0)')) {
    const link = state.link
    if (link) {
      link.activeReservationCount = Math.max(link.activeReservationCount - 1, 0)
      link.completionCount += params[0] as number
      link.isLocked = link.activeReservationCount > 0
    }
    return []
  }
  if (sql.includes("SET pending_events = coalesce(pending_events, '[]'::jsonb) || ?::jsonb")) {
    session.pendingEvents = [...(session.pendingEvents ?? []), ...JSON.parse(params[0] as string)]
    return []
  }
  if (sql.startsWith('SELECT pending_events->0 AS head')) {
    return session.pendingEvents && session.pendingEvents.length > 0 ? [{ head: session.pendingEvents[0] }] : []
  }
  if (sql.startsWith('UPDATE checkout_sessions SET pending_events = CASE')) {
    session.pendingEvents = session.pendingEvents && session.pendingEvents.length > 1 ? session.pendingEvents.slice(1) : null
    return []
  }
  if (sql.startsWith('SELECT status, submit_attempt, submit_progress')) {
    return [{
      status: session.status,
      submit_attempt: session.submitAttempt,
      submit_progress: session.submitProgress,
      sales_order_id: session.salesOrderId,
      failure_code: session.failureCode,
      link_id: session.linkId,
      cart_id: session.cartId,
      link_slot_attempt: session.linkSlotAttempt,
    }]
  }
  if (sql.startsWith('UPDATE checkout_sessions SET') && sql.includes('RETURNING id')) return applyCheckpoint(state, sql, params)
  throw new Error(`unexpected sql: ${sql}`)
}

export function makeEm(state: DbState) {
  const make = (): Row => {
    const em: Row = {}
    em.fork = () => make()
    em.findOne = jest.fn(async (entity: unknown) => {
      if (entity === CheckoutSession) return state.session ? { ...state.session } : null
      if (entity === CheckoutLink) return state.link ? { ...state.link } : null
      return null
    })
    em.find = jest.fn(async (entity: unknown) => (entity === CheckoutSession ? state.cartSessions : []))
    em.execute = jest.fn(async (sql: string, params: unknown[] = []) => route(state, sql, params))
    em.create = jest.fn((_entity: unknown, data: Row) => ({ ...data }))
    em.persist = jest.fn((entity: Row) => { state.events.push(entity) })
    em.flush = jest.fn(async () => undefined)
    em.resetTransactionContext = jest.fn()
    em.transactional = jest.fn(async (operation: (trx: unknown) => Promise<unknown>) => {
      const before = clone({ session: state.session, link: state.link, attempts: state.attempts, events: state.events })
      try {
        return await operation(make())
      } catch (error) {
        state.session = before.session
        state.link = before.link
        state.attempts = before.attempts
        state.events = before.events
        throw error
      }
    })
    return em
  }
  return make()
}

export function makeState(session: SessionState, link: DbState['link'] = null): DbState {
  return { session, link, attempts: [], events: [], executed: [], cartSessions: [] }
}

export type CommandCall = { id: string; input: Row; ctx: CommandRuntimeContext }

export type Peers = {
  cartService?: Row
  salesDocumentLookupService?: Row
  promotionsService?: Row | null
  policyResolutionService?: Row | null
  commandHandlers?: Record<string, (input: Row, ctx: CommandRuntimeContext) => unknown>
  extra?: Record<string, unknown>
}

export function makeContainer(state: DbState, peers: Peers = {}) {
  const container = createContainer()
  const calls: CommandCall[] = []
  const handlers = peers.commandHandlers ?? {}
  const commandBus = {
    execute: jest.fn(async (id: string, options: { input: Row; ctx: CommandRuntimeContext }) => {
      calls.push({ id, input: options.input, ctx: options.ctx })
      const handler = handlers[id]
      if (!handler) throw new Error(`no stub for ${id}`)
      return { result: await handler(options.input, options.ctx) }
    }),
  }
  container.register({
    em: asValue(makeEm(state)),
    commandBus: asValue(commandBus),
    salesCalculationService: asValue(new DefaultSalesCalculationService()),
    salesDocumentLookupService: asValue(peers.salesDocumentLookupService ?? {
      resolveOrderStatusEntryId: jest.fn(async ({ value }: { value: string }) => ({ draft: DRAFT_ENTRY, canceled: CANCELED_ENTRY, confirmed: CONFIRMED_ENTRY })[value] ?? null),
      findDocumentByCreationKey: jest.fn(async () => null),
    }),
    paymentGatewayDescriptorService: asValue({
      listResolved: jest.fn(async () => [{ providerKey: 'stripe', label: 'Stripe', isConfigured: true, sessionConfig: { supportedCurrencies: '*' } }]),
    }),
    ...(peers.cartService ? { cartService: asValue(peers.cartService) } : {}),
    ...(peers.promotionsService ? { promotionsService: asValue(peers.promotionsService) } : {}),
    ...(peers.policyResolutionService ? { policyResolutionService: asValue(peers.policyResolutionService) } : {}),
  })
  for (const [name, value] of Object.entries(peers.extra ?? {})) container.register(name, asValue(value))
  return { container: container as AwilixContainer, calls, commandBus }
}

export function makeCtx(container: AwilixContainer): CommandRuntimeContext {
  return {
    container,
    auth: null,
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as CommandRuntimeContext
}

export function cartView(overrides: Row = {}): Row {
  return {
    status: 'active',
    checkoutSessionId: null,
    checkoutAttempt: null,
    lockExpiresAt: null,
    channel: 'api',
    storeId: null,
    salesChannelId: CHANNEL_ID,
    currencyCode: 'EUR',
    locale: 'en',
    customerId: null,
    customerUserId: null,
    companyId: null,
    approvalId: null,
    updatedAt: CART_UPDATED_AT,
    totals: {},
    ...overrides,
  }
}

export function notFound(): CrudHttpError {
  return new CrudHttpError(404, { error: 'not found' })
}

export function lockResult(overrides: Row = {}): Row {
  return {
    ...scope,
    sessionId: SESSION_ID,
    attempt: 1,
    cartId: CART_ID,
    linkId: null,
    currencyCode: 'EUR',
    documentRef: `checkout:${SESSION_ID}:1`,
    stockReservationKey: `checkout:${SESSION_ID}:1:stock`,
    statusEntries: { draft: DRAFT_ENTRY, canceled: CANCELED_ENTRY },
    channelId: CHANNEL_ID,
    paymentMethod: { kind: 'gateway', providerKey: 'stripe', label: 'Stripe' },
    cart: { storeId: null, customerId: null, companyId: null },
    snapshot: { lines: [{ cartLineId: 'line-1', snapshot: line() }], adjustments: [], appliedCodes: [] },
    pricing: {
      shippingAdjustment: { scope: 'order', kind: 'shipping', code: 'courier', amountNetExact: '10', currencyCode: 'EUR', metadata: { taxRate: '23' }, position: 0 },
      deliveryDiscountAdjustment: null,
      documentTotals: {},
      payableGross: eur('36.90'),
    },
    appliedPromotions: [],
    codeTypes: {},
    ...overrides,
  }
}

export function submittingSession(progress: string | null, overrides: Partial<SessionState> = {}): SessionState {
  return makeSession({ status: 'submitting', submitAttempt: 1, submitProgress: progress, ...overrides })
}

export const EUR = { code: 'EUR', decimalPlaces: 2 } as const

export type Fixture = {
  lines: SalesLineSnapshot[]
  adjustments: SalesAdjustmentDraft[]
  snapshotAdjustments?: SalesAdjustmentDraft[]
  appliedCodes?: Array<{ codeId: string; codeString: string; promotionId: string }>
  totals?: Record<string, unknown>
}

export async function buildCart(fixture: Partial<Fixture> = {}) {
  const lines = fixture.lines ?? [line()]
  const adjustments = fixture.adjustments ?? [discountDraft()]
  const totals = fixture.totals ?? (await cartTotals(lines, adjustments))
  const snapshot = {
    lines: lines.map((snapshotLine, index) => ({ cartLineId: `line-${index + 1}`, snapshot: snapshotLine })),
    adjustments: fixture.snapshotAdjustments ?? adjustments,
    appliedCodes: fixture.appliedCodes ?? [],
    totals,
    currencyCode: 'EUR',
    updatedAt: CART_UPDATED_AT,
  }
  const pricingInput = {
    lines: snapshot.lines,
    adjustments,
    totals,
    currencyCode: 'EUR',
    updatedAt: CART_UPDATED_AT,
    promotion: { items: [], buyer: null, codes: [] },
  }
  return { snapshot, pricingInput }
}

export type CartStubOptions = {
  view?: Row
  lock?: jest.Mock
  snapshot?: Row
  pricingInput?: Row
}

export function cartStub(state: { locked: boolean }, built: Awaited<ReturnType<typeof buildCart>>, options: CartStubOptions = {}) {
  return {
    getCheckoutView: jest.fn(async () => cartView({
      ...(state.locked ? { status: 'locked', checkoutSessionId: SESSION_ID, checkoutAttempt: 1 } : {}),
      ...(options.view ?? {}),
    })),
    lock: options.lock ?? jest.fn(async () => { state.locked = true; return { cart: {}, priceChanges: [] } }),
    unlock: jest.fn(async () => { state.locked = false; return { ok: true } }),
    getSalesSnapshot: jest.fn(async () => options.snapshot ?? built.snapshot),
    getCheckoutPricingInput: jest.fn(async () => options.pricingInput ?? built.pricingInput),
  }
}

export async function quoteFor(container: Parameters<typeof priceDelivery>[0], db: DbState) {
  const stored = readStoredShippingMethod(db.session.shippingMethod)!
  const cartService = container.resolve('cartService') as { getCheckoutPricingInput: () => Promise<unknown> }
  const price = await priceDelivery(container, {
    pricingInput: (await cartService.getCheckoutPricingInput()) as never,
    option: toPricedOption(stored, EUR as never),
    currency: EUR as never,
    scope: { ...scope, sessionId: SESSION_ID },
  })
  return price.quotedTotals as unknown as Row
}

