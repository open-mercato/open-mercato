/** @jest-environment node */

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { CheckoutLink, CheckoutLinkCartTemplate, CheckoutLinkTemplate } from '../../../data/entities'
import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi/generator'
import type { Module } from '@open-mercato/shared/modules/registry'
import { DELETE, GET as getLink, PUT, openApi as linkOpenApi } from '../[id]/route'
import { GET as listLinks, POST, openApi as linksOpenApi } from '../route'

type StoredRow = Record<string, unknown>

const mockStore: { links: StoredRow[]; templates: StoredRow[]; lines: StoredRow[] } = { links: [], templates: [], lines: [] }

function mockMatches(row: StoredRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => (value === null ? row[key] == null : row[key] === value))
}

function mockRowsFor(entity: unknown): StoredRow[] {
  if (entity === CheckoutLink) return mockStore.links
  if (entity === CheckoutLinkTemplate) return mockStore.templates
  return mockStore.lines
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({ loadCustomFieldValues: jest.fn(async () => ({})) }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => '22222222-2222-4222-8222-222222222222'),
}))
jest.mock('../../../events', () => ({ emitCheckoutEvent: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: jest.fn(async () => [[], 0]),
  findOneWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) =>
    mockRowsFor(entity).find((row) => mockMatches(row, where)) ?? null),
  findWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) =>
    mockRowsFor(entity)
      .filter((row) => mockMatches(row, where))
      .sort((left, right) => Number(left.sortOrder) - Number(right.sortOrder) || String(left.id).localeCompare(String(right.id)))),
}))

import '../../../commands/cartTemplates'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const LINK_ID = '44444444-4444-4444-8444-444444444444'
const TEMPLATE_ID = '55555555-5555-4555-8555-555555555555'
const PRODUCT_ID = '66666666-6666-4666-8666-666666666666'
const LINE_A = '77777777-7777-4777-8777-7777777777a1'
const LINE_B = '77777777-7777-4777-8777-7777777777a2'
const LINE_C = '77777777-7777-4777-8777-7777777777a3'

const ACTIVE_CURRENCIES: Record<string, number> = { USD: 2, EUR: 2 }
const executed: Array<{ commandId: string; input: Record<string, unknown> }> = []
let generatedId = 0

const em = {
  create: jest.fn((entity: new () => object, data: StoredRow) =>
    Object.assign(new entity(), { id: data.id ?? `88888888-8888-4888-8888-${String(++generatedId).padStart(12, '0')}`, ...data })),
  persist: jest.fn((row: StoredRow) => {
    if (!mockStore.lines.includes(row)) mockStore.lines.push(row)
  }),
  flush: jest.fn(async () => undefined),
  fork: jest.fn(() => em),
}

const commandBus = {
  execute: jest.fn(async (commandId: string, options: { input: Record<string, unknown>; ctx: CommandRuntimeContext }) => {
    executed.push({ commandId, input: options.input })
    if (commandId === 'checkout.link.create') return { result: { id: LINK_ID, slug: 'cart-link' }, logEntry: null }
    if (commandId === 'checkout.link.update') {
      const link = mockStore.links.find((row) => row.id === options.input.id)
      if (link && typeof options.input.checkoutType === 'string') link.checkoutType = options.input.checkoutType
      if (link && Object.prototype.hasOwnProperty.call(options.input, 'flatRateShipping')) link.flatRateShipping = options.input.flatRateShipping
      return { result: { ok: true, slug: 'cart-link' }, logEntry: null }
    }
    const handler = commandRegistry.get(commandId)
    if (!handler) throw new Error(`[internal] command ${commandId} not registered`)
    return { result: await handler.execute(options.input, options.ctx), logEntry: null }
  }),
}

const services: Record<string, unknown> = {
  em,
  commandBus,
  currencyPrecisionService: {
    getCurrency: async ({ code }: { code: string }) =>
      code in ACTIVE_CURRENCIES ? { code, decimalPlaces: ACTIVE_CURRENCIES[code], symbol: null } : null,
    getDecimalPlaces: async ({ code }: { code: string }) => ACTIVE_CURRENCIES[code] ?? null,
  },
}

function seedLink(overrides: StoredRow = {}) {
  mockStore.links.push(Object.assign(new CheckoutLink(), {
    id: LINK_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    name: 'Cart link',
    slug: 'cart-link',
    checkoutType: 'simple_checkout',
    gatewayProviderKey: null,
    isLocked: false,
    deletedAt: null,
    ...overrides,
  }) as unknown as StoredRow)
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

function wireLine(row: StoredRow): Record<string, unknown> {
  return {
    id: row.id,
    productId: row.productId,
    name: row.name,
    quantity: row.quantity,
    currencyCode: row.currencyCode,
  }
}

function request(method: 'GET' | 'POST' | 'PUT', body?: unknown) {
  return new Request(`https://merchant.example/api/checkout/links${method === 'POST' ? '' : `/${LINK_ID}`}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function put(body: unknown) {
  return PUT(request('PUT', body), { params: { id: LINK_ID } })
}

function liveLines() {
  return mockStore.lines
    .filter((line) => line.deletedAt == null)
    .sort((left, right) => Number(left.sortOrder) - Number(right.sortOrder))
}

function cartCommands() {
  return executed.filter((entry) => entry.commandId.startsWith('checkout.cartTemplate.'))
}

describe('link API cartTemplateLines', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockStore.links.length = 0
    mockStore.templates.length = 0
    mockStore.lines.length = 0
    executed.length = 0
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'staff', tenantId: TENANT_ID, orgId: ORG_ID } as never)
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: (name: string) => services[name],
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  })

  it('syncs the full list in one PUT: deletes the unnamed line, updates the changed one, creates the new one and reorders', async () => {
    seedLink()
    const lineA = seedLine(LINE_A, { sortOrder: 0 })
    seedLine(LINE_B, { sortOrder: 1 })
    const lineC = seedLine(LINE_C, { sortOrder: 2 })

    const response = await put({
      title: 'Coffee box',
      cartTemplateLines: [
        { ...wireLine(lineC), name: 'Espresso', quantity: 4 },
        { productId: PRODUCT_ID, name: 'Mug', quantity: 1, currencyCode: 'USD', unitPriceOverride: { amount: '9.90', currencyCode: 'USD' } },
        wireLine(lineA),
      ],
    })

    expect(response.status).toBe(200)
    expect(executed.map((entry) => entry.commandId)).toEqual([
      'checkout.link.update',
      'checkout.cartTemplate.delete',
      'checkout.cartTemplate.update',
      'checkout.cartTemplate.create',
      'checkout.cartTemplate.reorder',
    ])
    expect(executed[0]?.input).toEqual({ title: 'Coffee box', id: LINK_ID })
    expect(executed[1]?.input).toEqual({ id: LINE_B })
    expect(executed[2]?.input).toMatchObject({ id: LINE_C, name: 'Espresso', quantity: 4 })
    const ordered = liveLines()
    expect(ordered.map((line) => line.name)).toEqual(['Espresso', 'Mug', 'Line a1'])
    expect(ordered[1]?.unitPriceOverride).toMatchObject({ amount: '9.9', currencyCode: 'USD', currencyDecimalPlaces: 2 })
    expect(executed[4]?.input).toEqual({ linkId: LINK_ID, orderedIds: ordered.map((line) => line.id) })
  })

  it('issues no command for unchanged lines in their current order', async () => {
    seedLink()
    const lineA = seedLine(LINE_A, { sortOrder: 0 })
    const lineB = seedLine(LINE_B, { sortOrder: 1 })
    expect((await put({ cartTemplateLines: [wireLine(lineA), wireLine(lineB)] })).status).toBe(200)
    expect(cartCommands()).toEqual([])
  })

  it('leaves the lines untouched when the key is absent', async () => {
    seedLink()
    seedLine(LINE_A)
    expect((await put({ title: 'Renamed' })).status).toBe(200)
    expect(executed.map((entry) => entry.commandId)).toEqual(['checkout.link.update'])
    expect(liveLines().map((line) => line.id)).toEqual([LINE_A])
  })

  it('deletes every line for an empty list, also on a link switched to pay_link', async () => {
    seedLink()
    seedLine(LINE_A, { sortOrder: 0 })
    seedLine(LINE_B, { sortOrder: 1 })
    const response = await put({ checkoutType: 'pay_link', cartTemplateLines: [] })
    expect(response.status).toBe(200)
    expect(mockStore.links[0]?.checkoutType).toBe('pay_link')
    expect(cartCommands().map((entry) => entry.commandId)).toEqual(['checkout.cartTemplate.delete', 'checkout.cartTemplate.delete'])
    expect(liveLines()).toEqual([])
  })

  it('recreates the lines when the list moves to another currency', async () => {
    seedLink()
    const lineA = seedLine(LINE_A, { sortOrder: 0 })
    const lineB = seedLine(LINE_B, { sortOrder: 1 })
    const response = await put({
      cartTemplateLines: [{ ...wireLine(lineA), currencyCode: 'EUR' }, { ...wireLine(lineB), currencyCode: 'EUR' }],
    })
    expect(response.status).toBe(200)
    expect(cartCommands().map((entry) => entry.commandId)).toEqual([
      'checkout.cartTemplate.delete',
      'checkout.cartTemplate.delete',
      'checkout.cartTemplate.create',
      'checkout.cartTemplate.create',
    ])
    expect(liveLines().map((line) => [line.name, line.currencyCode])).toEqual([['Line a1', 'EUR'], ['Line a2', 'EUR']])
  })

  it.each([
    ['two currencies', 422, 'cartTemplateLines.1.currencyCode', [
      { productId: PRODUCT_ID, name: 'Coffee', quantity: 1, currencyCode: 'USD' },
      { productId: PRODUCT_ID, name: 'Tea', quantity: 1, currencyCode: 'EUR' },
    ]],
    ['an override in another currency', 422, 'cartTemplateLines.0.unitPriceOverride', [
      { productId: PRODUCT_ID, name: 'Coffee', quantity: 1, currencyCode: 'USD', unitPriceOverride: { amount: '1', currencyCode: 'EUR' } },
    ]],
    ['an override with too many decimals', 400, 'cartTemplateLines.0.unitPriceOverride', [
      { productId: PRODUCT_ID, name: 'Coffee', quantity: 1, currencyCode: 'USD', unitPriceOverride: { amount: '1.234', currencyCode: 'USD' } },
    ]],
    ['a line without a product', 400, 'cartTemplateLines.0.productId', [
      { name: 'Coffee', quantity: 1, currencyCode: 'USD' },
    ]],
    ['an id of no line of this link', 422, 'cartTemplateLines.0.id', [
      { id: '99999999-9999-4999-8999-999999999999', productId: PRODUCT_ID, name: 'Coffee', quantity: 1, currencyCode: 'USD' },
    ]],
  ])('changes nothing for a list with %s', async (_label, status, field, cartTemplateLines) => {
    seedLink()
    seedLine(LINE_A)
    const response = await put({ title: 'Renamed', cartTemplateLines })
    expect(response.status).toBe(status)
    const body = await response.json()
    expect(Object.keys(body.fieldErrors)).toContain(field)
    expect(executed).toEqual([])
    expect(liveLines().map((line) => line.name)).toEqual(['Line a1'])
  })

  it('refuses lines for a link that stays or becomes pay_link before anything changes', async () => {
    seedLink({ checkoutType: 'pay_link' })
    const line = { productId: PRODUCT_ID, name: 'Coffee', quantity: 1, currencyCode: 'USD' }
    const response = await put({ cartTemplateLines: [line] })
    expect(response.status).toBe(422)
    expect((await response.json()).fieldErrors).toEqual({ cartTemplateLines: 'checkout.validation.cartTemplateLines.simpleCheckoutOnly' })
    expect((await POST(request('POST', { name: 'Plain link', cartTemplateLines: [line] }))).status).toBe(422)
    expect(executed).toEqual([])
  })

  it('refuses lines in another currency than the link flat rate before anything changes', async () => {
    seedLink({ flatRateShipping: { amount: '5', currencyCode: 'EUR', currencyDecimalPlaces: 2 } })
    const line = { productId: PRODUCT_ID, name: 'Coffee', quantity: 1, currencyCode: 'USD' }
    const response = await put({ cartTemplateLines: [line] })
    expect(response.status).toBe(422)
    expect((await response.json()).fieldErrors).toEqual({ flatRateShipping: 'checkout.validation.flatRateShipping.lineCurrencyMismatch' })
    const sameRequest = await put({ flatRateShipping: { amount: '5', currencyCode: 'USD' }, cartTemplateLines: [line] })
    expect(sameRequest.status).toBe(200)
    expect(executed[0]?.commandId).toBe('checkout.link.update')
  })

  it('refuses a flat rate change to another currency than the saved lines', async () => {
    seedLink()
    seedLine(LINE_A, { currencyCode: 'USD' })
    const response = await put({ flatRateShipping: { amount: '5', currencyCode: 'EUR' } })
    expect(response.status).toBe(422)
    expect((await response.json()).fieldErrors).toEqual({ flatRateShipping: 'checkout.validation.flatRateShipping.lineCurrencyMismatch' })
    expect(executed).toEqual([])
    expect((await put({ flatRateShipping: { amount: '5', currencyCode: 'USD' } })).status).toBe(200)
    expect((await put({ flatRateShipping: null })).status).toBe(200)
  })

  it('creates the link first and then its lines in list order', async () => {
    seedLink()
    const response = await POST(request('POST', {
      name: 'Cart link',
      checkoutType: 'simple_checkout',
      cartTemplateLines: [
        { productId: PRODUCT_ID, name: 'Coffee', quantity: 2, currencyCode: 'USD' },
        { productId: PRODUCT_ID, name: 'Mug', quantity: 1, currencyCode: 'USD' },
      ],
    }))
    expect(response.status).toBe(201)
    expect(executed.map((entry) => entry.commandId)).toEqual([
      'checkout.link.create',
      'checkout.cartTemplate.create',
      'checkout.cartTemplate.create',
    ])
    expect(executed[0]?.input).toEqual({ name: 'Cart link', checkoutType: 'simple_checkout' })
    expect(liveLines().map((line) => [line.name, line.sortOrder])).toEqual([['Coffee', 0], ['Mug', 1]])
  })

  it('takes the checkout type of the template a new link is created from', async () => {
    seedLink()
    mockStore.templates.push({ id: TEMPLATE_ID, organizationId: ORG_ID, tenantId: TENANT_ID, checkoutType: 'simple_checkout', gatewayProviderKey: null, deletedAt: null })
    const response = await POST(request('POST', {
      templateId: TEMPLATE_ID,
      cartTemplateLines: [{ productId: PRODUCT_ID, name: 'Coffee', quantity: 1, currencyCode: 'USD' }],
    }))
    expect(response.status).toBe(201)
    expect(liveLines().map((line) => line.name)).toEqual(['Coffee'])
  })

  it('returns the live lines ordered by sort order with the override as { amount, currencyCode }', async () => {
    seedLink()
    seedLine(LINE_B, {
      sortOrder: 0,
      unitPriceOverride: Object.assign(new MoneyColumns(), { amount: '12.5000', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
    })
    seedLine(LINE_A, { sortOrder: 1 })
    seedLine(LINE_C, { sortOrder: 2, deletedAt: new Date() })
    const response = await getLink(request('GET'), { params: { id: LINK_ID } })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.cartTemplateLines.map((line: { id: string }) => line.id)).toEqual([LINE_B, LINE_A])
    expect(body.cartTemplateLines[0]).toMatchObject({ unitPriceOverride: { amount: '12.5', currencyCode: 'USD' }, productId: PRODUCT_ID })
    expect(body.cartTemplateLines[1].unitPriceOverride).toBeNull()
  })

  it('documents cartTemplateLines on the link create and update bodies and the link detail response', () => {
    const modules: Module[] = [{
      id: 'checkout',
      apis: [
        { path: '/checkout/links', handlers: { GET: listLinks, POST }, docs: linksOpenApi },
        { path: '/checkout/links/[id]', handlers: { GET: getLink, PUT, DELETE }, docs: linkOpenApi },
      ],
    }]
    const document = JSON.parse(JSON.stringify(buildOpenApiDocument(modules)))
    const detailPath = Object.keys(document.paths).find((path) => path.startsWith('/checkout/links/'))
    if (!detailPath) throw new Error('[internal] link detail path missing')
    const detail = document.paths[detailPath]
    expect(detail.get.responses['200'].content['application/json'].schema.properties.cartTemplateLines).toBeDefined()
    expect(detail.put.requestBody.content['application/json'].schema.properties.cartTemplateLines).toBeDefined()
    expect(document.paths['/checkout/links'].post.requestBody.content['application/json'].schema.properties.cartTemplateLines).toBeDefined()
    expect(JSON.stringify(document)).not.toContain('Schema not declared')
  })
})
