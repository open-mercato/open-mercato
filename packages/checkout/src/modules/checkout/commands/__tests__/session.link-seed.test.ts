/** @jest-environment node */
const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

const mockGetCustomerAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

type Row = Record<string, any>

let links: Row[]
let templateLines: Row[]
let sessions: Row[]
let events: Row[]

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true
    if (key === '$or') return (value as Row[]).some((branch) => matches(row, branch))
    if (key === 'deletedAt' && value === null) return row.deletedAt == null
    if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && '$in' in value) {
      return (value.$in as unknown[]).includes(row[key])
    }
    return row[key] === value
  })
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => {
  const { CheckoutLink, CheckoutLinkCartTemplate } = jest.requireActual('../../data/entities')
  const backing = (entity: unknown) => (entity === CheckoutLink ? links : entity === CheckoutLinkCartTemplate ? templateLines : sessions)
  return {
    findOneWithDecryption: async (_em: unknown, entity: unknown, where: Row) => backing(entity).find((row) => matches(row, where)) ?? null,
    findWithDecryption: async (_em: unknown, entity: unknown, where: Row) => {
      const rows = backing(entity).filter((row) => matches(row, where))
      return entity === CheckoutLinkCartTemplate ? [...rows].sort((left, right) => left.sortOrder - right.sortOrder) : rows
    },
  }
})

import { randomUUID } from 'node:crypto'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CheckoutSessionEvent } from '../../data/entities'
import type { CartCheckoutView } from '../../lib/cartCheckoutView'
import { hashCheckoutSessionToken } from '../../lib/sessionToken'
import { createSessionCommand } from '../session'

const TENANT_ID = 'tenant-link-1'
const ORG_ID = 'org-link-1'
const LINK_ID = 'link-1'
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

let carts: Map<string, CartCheckoutView>
let commandCalls: Array<{ id: string; input: Row }>
let rejectLines: boolean

function makeEm() {
  const entities = new WeakMap<Row, unknown>()
  let pending: Row[] = []
  const backing = (entity: unknown) => (entity === CheckoutSessionEvent ? events : sessions)
  const em: Row = {
    fork: () => em,
    transactional: async (callback: (tx: unknown) => Promise<unknown>) => callback(em),
    create: (entity: unknown, data: Row) => {
      const row = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data }
      entities.set(row, entity)
      return row
    },
    persist: (row: Row) => {
      pending.push(row)
    },
    flush: async () => {
      for (const row of pending) backing(entities.get(row)).push(row)
      pending = []
    },
    nativeUpdate: async (entity: unknown, where: Row, set: Row) => {
      const matched = backing(entity).filter((row) => matches(row, where))
      for (const row of matched) Object.assign(row, set)
      return matched.length
    },
  }
  return em
}

function cartView(overrides: Partial<CartCheckoutView> = {}): CartCheckoutView {
  return {
    status: 'active',
    checkoutSessionId: null,
    checkoutAttempt: null,
    lockExpiresAt: null,
    channel: 'pay_link',
    storeId: null,
    salesChannelId: 'sales-channel-1',
    currencyCode: 'EUR',
    locale: 'en',
    customerId: null,
    customerUserId: null,
    companyId: null,
    approvalId: null,
    updatedAt: '2026-12-23T10:00:00.000Z',
    totals: {},
    ...overrides,
  }
}

function makeCtx(): CommandRuntimeContext {
  const registry: Record<string, unknown> = {
    em: makeEm(),
    salesDocumentLookupService: { findDocumentByCreationKey: jest.fn(async () => null) },
    cartService: { getCheckoutView: async ({ cartId }: { cartId: string }) => carts.get(cartId) ?? null },
    commandBus: {
      execute: async (id: string, options: { input: Row }) => {
        commandCalls.push({ id, input: options.input })
        if (id === 'cart.create') {
          const cartId = randomUUID()
          carts.set(cartId, cartView({
            salesChannelId: options.input.salesChannelId,
            currencyCode: options.input.currencyCode,
            locale: options.input.locale,
            customerUserId: options.input.customerUserId,
            customerId: options.input.customerUserId ? 'customer-1' : null,
          }))
          return { result: { cartId, token: 'cart-token-plaintext' } }
        }
        if (id === 'cart.lines.add') return { result: rejectLines ? { status: 'rejected', reason: 'product_unavailable' } : { status: 'added' } }
        throw new Error(`[internal] unexpected command ${id}`)
      },
    },
  }
  return {
    container: { resolve: (name: string) => registry[name] } as never,
    auth: null,
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  }
}

function seedLink(overrides: Row = {}): Row {
  const link = {
    id: LINK_ID,
    ...scope,
    slug: 'spring-bundle',
    status: 'active',
    checkoutType: 'simple_checkout',
    salesChannelId: 'sales-channel-1',
    passwordHash: null,
    maxCompletions: null,
    completionCount: 0,
    activeReservationCount: 0,
    deletedAt: null,
    ...overrides,
  }
  links.push(link)
  return link
}

function seedTemplateLine(overrides: Row = {}): Row {
  const line = {
    id: `line-${templateLines.length + 1}`,
    ...scope,
    linkId: LINK_ID,
    productId: 'product-1',
    variantId: null,
    name: 'Widget',
    quantity: 1,
    unitPriceOverride: null,
    currencyCode: 'EUR',
    sortOrder: templateLines.length,
    deletedAt: null,
    ...overrides,
  }
  templateLines.push(line)
  return line
}

function request(headers: Record<string, string> = {}): Request {
  return new Request('https://pay.example.com/api/checkout/sessions', { method: 'POST', headers })
}

function create(ctx: CommandRuntimeContext, req: Request = request(), linkId = LINK_ID) {
  return createSessionCommand.execute({ source: 'link', linkId, ...scope, request: req }, ctx)
}

function commandIds(): string[] {
  return commandCalls.map((call) => call.id)
}

function seedLiveLinkSession(token: string, overrides: Row = {}): Row {
  const cartId = randomUUID()
  carts.set(cartId, cartView())
  const row = {
    id: randomUUID(),
    ...scope,
    cartId,
    linkId: LINK_ID,
    tokenHash: hashCheckoutSessionToken(token),
    channel: 'pay_link',
    status: 'open',
    step: 'contact',
    currencyCode: 'EUR',
    locale: 'en',
    submitProgress: null,
    expiresAt: new Date(Date.now() + 60_000),
    deletedAt: null,
    ...overrides,
  }
  sessions.push(row)
  return row
}

beforeEach(() => {
  links = []
  templateLines = []
  sessions = []
  events = []
  carts = new Map()
  commandCalls = []
  rejectLines = false
  mockEmitCheckoutEvent.mockClear()
  mockGetCustomerAuthFromRequest.mockReset()
  mockGetCustomerAuthFromRequest.mockResolvedValue(null)
})

describe('checkout.session.create from a simple checkout link', () => {
  it('seeds a pay_link cart from the template and opens a session with linkId and the live cart fields', async () => {
    seedLink()
    seedTemplateLine()
    seedTemplateLine({ productId: 'product-2' })
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: 'buyer-1', tenantId: TENANT_ID, orgId: ORG_ID })

    const result = await create(makeCtx())

    expect(commandIds()).toEqual(['cart.create', 'cart.lines.add', 'cart.lines.add'])
    expect(commandCalls[0].input).toEqual(expect.objectContaining({ channel: 'pay_link', salesChannelId: 'sales-channel-1', customerUserId: 'buyer-1' }))
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toEqual(expect.objectContaining({
      ...scope,
      linkId: LINK_ID,
      cartId: commandCalls[1].input.cartId,
      channel: 'pay_link',
      storeId: null,
      status: 'open',
      currencyCode: 'EUR',
      customerId: 'customer-1',
      customerUserId: 'buyer-1',
      tokenHash: hashCheckoutSessionToken(result.token),
    }))
    expect(JSON.stringify(sessions[0])).not.toContain('cart-token-plaintext')
    expect(JSON.stringify(result)).not.toContain('cart-token-plaintext')
    expect(mockEmitCheckoutEvent).toHaveBeenCalledWith('checkout.session.created', expect.objectContaining({
      sessionId: result.session.id,
      linkId: LINK_ID,
      channel: 'pay_link',
    }))
  })

  it('resumes the live session named by the request token and seeds nothing, even after the link was deactivated', async () => {
    seedLink({ status: 'inactive' })
    seedTemplateLine()
    const live = seedLiveLinkSession('resume-token')

    const result = await create(makeCtx(), request({ 'X-Checkout-Session-Token': 'resume-token' }))

    expect(result).toEqual({ token: 'resume-token', session: live })
    expect(commandCalls).toEqual([])
    expect(sessions).toHaveLength(1)
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('does not resume an identified cart without its customer session and seeds a new cart instead', async () => {
    seedLink()
    seedTemplateLine()
    const live = seedLiveLinkSession('resume-token')
    carts.set(live.cartId, cartView({ customerUserId: 'buyer-1' }))

    const result = await create(makeCtx(), request({ 'X-Checkout-Session-Token': 'resume-token' }))

    expect(result.session.id).not.toBe(live.id)
    expect(commandIds()[0]).toBe('cart.create')
  })

  it.each([
    ['an expired session', { expiresAt: new Date(Date.now() - 1_000) }],
    ['a canceled session', { status: 'canceled' }],
    ['a session of another link', { linkId: 'link-2' }],
  ])('does not resume %s', async (_label, overrides) => {
    seedLink()
    seedTemplateLine()
    const stale = seedLiveLinkSession('resume-token', overrides)

    const result = await create(makeCtx(), request({ 'X-Checkout-Session-Token': 'resume-token' }))

    expect(result.session.id).not.toBe(stale.id)
    expect(commandIds()[0]).toBe('cart.create')
  })

  it('answers 403 link_password_required for a password link without the access cookie', async () => {
    seedLink({ passwordHash: 'hash-1' })
    seedTemplateLine()
    await expect(create(makeCtx())).rejects.toMatchObject({ status: 403, body: expect.objectContaining({ code: 'link_password_required' }) })
    expect(commandCalls).toEqual([])
  })

  it.each([
    ['a pay_link-type link', { checkoutType: 'pay_link' }],
    ['an inactive link', { status: 'inactive' }],
    ['a deleted link', { deletedAt: new Date() }],
  ])('answers 404 for %s', async (_label, overrides) => {
    seedLink(overrides)
    seedTemplateLine()
    await expect(create(makeCtx())).rejects.toMatchObject({ status: 404 })
    expect(commandCalls).toEqual([])
  })

  it('answers 404 for a link of another organization', async () => {
    seedLink({ organizationId: 'org-2' })
    seedTemplateLine()
    await expect(create(makeCtx())).rejects.toMatchObject({ status: 404 })
  })

  it('answers 422 sales_channel_unresolved for a link without a sales channel before any cart.create', async () => {
    seedLink({ salesChannelId: null })
    seedTemplateLine()
    await expect(create(makeCtx())).rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'sales_channel_unresolved' }) })
    expect(commandCalls).toEqual([])
  })

  it('answers 422 link_unavailable for an empty template and for a line the cart rejects', async () => {
    seedLink()
    await expect(create(makeCtx())).rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'link_unavailable' }) })
    expect(commandCalls).toEqual([])

    seedTemplateLine()
    rejectLines = true
    await expect(create(makeCtx())).rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'link_unavailable' }) })
    expect(sessions).toEqual([])
  })

  it('answers 409 link_usage_limit_reached at capacity and holds no slot when it opens a session', async () => {
    const full = seedLink({ maxCompletions: 2, completionCount: 1, activeReservationCount: 1 })
    seedTemplateLine()
    await expect(create(makeCtx())).rejects.toMatchObject({ status: 409, body: expect.objectContaining({ code: 'link_usage_limit_reached' }) })
    expect(commandCalls).toEqual([])

    full.activeReservationCount = 0
    await create(makeCtx())
    await create(makeCtx())
    expect(full).toEqual(expect.objectContaining({ completionCount: 1, activeReservationCount: 0 }))
    expect(sessions.every((row) => row.linkSlotAttempt == null)).toBe(true)
  })
})
