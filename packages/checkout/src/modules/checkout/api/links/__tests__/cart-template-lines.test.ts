/** @jest-environment node */

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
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
    if (commandId === 'checkout.link.create') return { result: { id: LINK_ID, slug: 'cart-link' }, logEntry: { id: 'parent-log', undoToken: 'parent-token', commandId } }
    if (commandId === 'checkout.link.update') {
      const link = mockStore.links.find((row) => row.id === options.input.id)
      if (link && typeof options.input.checkoutType === 'string') link.checkoutType = options.input.checkoutType
      if (link && Object.prototype.hasOwnProperty.call(options.input, 'flatRateShipping')) link.flatRateShipping = options.input.flatRateShipping
      return { result: { ok: true, slug: 'cart-link' }, logEntry: { id: 'parent-log', undoToken: 'parent-token', commandId } }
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

  it('passes a full ordered list to one parent update operation and returns its undo header', async () => {
    seedLink()
    const lineA = seedLine(LINE_A)
    const cartTemplateLines = [wireLine(lineA), { productId: PRODUCT_ID, name: 'New', quantity: 2, currencyCode: 'USD' }]
    const response = await put({ title: 'Coffee box', cartTemplateLines })
    expect(response.status).toBe(200)
    expect(executed).toEqual([{ commandId: 'checkout.link.update', input: { title: 'Coffee box', id: LINK_ID, cartTemplateLines } }])
    expect(cartCommands()).toEqual([])
    expect(liveLines().map((row) => row.id)).toEqual([LINE_A])
    expect(deserializeOperationMetadata(response.headers.get('x-om-operation'))).toMatchObject({
      id: 'parent-log', undoToken: 'parent-token', commandId: 'checkout.link.update', resourceKind: 'checkout.link', resourceId: LINK_ID,
    })
  })

  it('preserves the distinction between an absent list and an explicitly empty list', async () => {
    expect((await put({ title: 'Renamed' })).status).toBe(200)
    expect(executed[0].input).toEqual({ title: 'Renamed', id: LINK_ID })
    expect((await put({ checkoutType: 'pay_link', cartTemplateLines: [] })).status).toBe(200)
    expect(executed[1].input).toEqual({ checkoutType: 'pay_link', cartTemplateLines: [], id: LINK_ID })
    expect(cartCommands()).toEqual([])
  })

  it('delegates link creation and template selection with the complete lines to one parent command', async () => {
    const cartTemplateLines = [{ productId: PRODUCT_ID, name: 'Coffee', quantity: 2, currencyCode: 'USD' }]
    const response = await POST(request('POST', { name: 'Cart link', templateId: TEMPLATE_ID, cartTemplateLines }))
    expect(response.status).toBe(201)
    expect(executed).toEqual([{ commandId: 'checkout.link.create', input: { name: 'Cart link', templateId: TEMPLATE_ID, cartTemplateLines } }])
    expect(deserializeOperationMetadata(response.headers.get('x-om-operation'))).toMatchObject({
      id: 'parent-log', undoToken: 'parent-token', commandId: 'checkout.link.create', resourceId: LINK_ID,
    })
    expect(cartCommands()).toEqual([])
  })

  it('forwards a parent validation rejection without attempting child writes', async () => {
    commandBus.execute.mockRejectedValueOnce(new CrudHttpError(422, {
      error: 'Validation failed', fieldErrors: { 'cartTemplateLines.0.id': 'checkout.validation.cartTemplateLines.unknownId' },
    }))
    const response = await put({ cartTemplateLines: [{ id: LINE_A }] })
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ fieldErrors: { 'cartTemplateLines.0.id': 'checkout.validation.cartTemplateLines.unknownId' } })
    expect(cartCommands()).toEqual([])
    expect(response.headers.has('x-om-operation')).toBe(false)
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
