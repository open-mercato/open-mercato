/** @jest-environment node */

/**
 * The warranty basis of a portal claim comes from the linked order line and the
 * organization's settings. Dates stated by the customer reach staff as an
 * unverified note and never decide coverage.
 */

import { asValue, createContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { POST } from '../api/portal/claims/route'
import type { ClaimCreateInput } from '../data/validators'
import { computeWarrantySnapshot } from '../lib/coverage'
import { appendUnverifiedWarrantyStatements } from '../lib/portalWarrantyBasis'
import { resolveAuthorizedLinkedCustomerAuth } from '../lib/portalAuthGuard'
import { resolveEffectiveWarrantyClaimSettings, WARRANTY_CLAIM_SETTINGS_DEFAULTS } from '../lib/settings'
import en from '../i18n/en.json'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => null),
  findWithDecryption: jest.fn(async () => []),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => {
  const { createFallbackTranslator } = jest.requireActual('@open-mercato/shared/lib/i18n/translate')
  return { resolveTranslations: async () => ({ translate: createFallbackTranslator({}) }) }
})
jest.mock('../lib/portalAuthGuard', () => ({ resolveAuthorizedLinkedCustomerAuth: jest.fn() }))
jest.mock('../lib/settings', () => ({
  ...jest.requireActual('../lib/settings'),
  resolveEffectiveWarrantyClaimSettings: jest.fn(),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const CUSTOMER_USER_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'
const CLAIM_ID = '55555555-5555-4555-8555-555555555555'
const ORDER_ID = '66666666-6666-4666-8666-666666666666'
const ORDER_LINE_ID = '77777777-7777-4777-8777-777777777777'
const ORDER_PRODUCT_ID = '88888888-8888-4888-8888-888888888888'
const OTHER_PRODUCT_ID = '99999999-9999-4999-8999-999999999999'
const NOW = new Date('2026-06-15T12:00:00.000Z')
const EXPIRED_ORDER_DATE = new Date('2020-01-10T09:30:00.000Z')
const RECENT_ORDER_DATE = new Date('2026-05-10T09:30:00.000Z')
const STATED = { purchaseDate: '2026-06-01', warrantyMonths: 600 }

const execute = jest.fn()

function kyselyWith(rowsByTable: Record<string, unknown[]>) {
  return {
    selectFrom: (table: string) => {
      const query = { select: () => query, where: () => query, execute: async () => rowsByTable[table] ?? [] }
      return query
    },
  }
}

async function submitPortalClaim(
  line: Record<string, unknown>,
  options: {
    placedAt?: Date | null
    defaultWarrantyMonths?: number | null
    notes?: string
    orderId?: string
    orderLine?: Record<string, unknown>
  } = {},
): Promise<ClaimCreateInput> {
  const em = {
    fork: () => em,
    findOne: async () => null,
    getKysely: () => kyselyWith({
      sales_orders: [{ id: ORDER_ID, currency_code: 'USD', placed_at: options.placedAt ?? null }],
      sales_order_lines: [{ id: ORDER_LINE_ID, order_id: ORDER_ID, product_id: ORDER_PRODUCT_ID, ...options.orderLine }],
    }),
  }
  jest.mocked(createRequestContainer).mockResolvedValue(createContainer().register({
    commandBus: asValue({ execute }),
    em: asValue(em),
  }) as never)
  jest.mocked(resolveEffectiveWarrantyClaimSettings).mockResolvedValue({
    ...WARRANTY_CLAIM_SETTINGS_DEFAULTS,
    defaultWarrantyMonths: options.defaultWarrantyMonths === undefined ? 24 : options.defaultWarrantyMonths,
  })
  const response = await POST(new Request('https://example.test/api/warranty_claims/portal/claims', {
    method: 'POST',
    body: JSON.stringify({
      reasonCode: 'defect',
      orderId: options.orderId,
      notes: options.notes,
      lines: [{ faultDescription: 'Fixture defect', ...line }],
    }),
  }))
  expect(response.status).toBe(201)
  const call = execute.mock.calls.find(([command]) => command === 'warranty_claims.claim.create')
  return call![1].input as ClaimCreateInput
}

const coverageOf = (input: ClaimCreateInput) => computeWarrantySnapshot({ ...input.lines![0] }, NOW)

beforeEach(() => {
  execute.mockReset().mockResolvedValue({ result: { claimId: CLAIM_ID } })
  jest.mocked(resolveAuthorizedLinkedCustomerAuth).mockResolvedValue({
    sub: CUSTOMER_USER_ID,
    sid: 'fixture-session',
    type: 'customer',
    tenantId: TENANT_ID,
    orgId: ORGANIZATION_ID,
    customerEntityId: CUSTOMER_ID,
    email: 'fixture@example.test',
    displayName: 'Fixture customer',
    resolvedFeatures: [],
  })
})

describe('warranty basis of portal claim lines', () => {
  it('keeps an expired order out of warranty whatever dates the customer states', async () => {
    const input = await submitPortalClaim({ orderLineId: ORDER_LINE_ID, ...STATED }, { placedAt: EXPIRED_ORDER_DATE })
    expect(input.lines![0]).toMatchObject({ purchaseDate: EXPIRED_ORDER_DATE, warrantyMonths: 24 })
    expect(coverageOf(input).warrantyStatus).toBe('out_of_warranty')
    expect(input.notes).toContain('not verified')
    expect(input.notes).toContain('2026-06-01')
    expect(input.notes).toContain('600')
  })

  it('covers a recent order without any stated dates and adds no note', async () => {
    const input = await submitPortalClaim({ orderLineId: ORDER_LINE_ID }, { placedAt: RECENT_ORDER_DATE, notes: 'Please call me' })
    expect(coverageOf(input).warrantyStatus).toBe('in_warranty')
    expect(input.notes).toBe('Please call me')
  })

  it('adds no note when an older client sends back the values of the order', async () => {
    const input = await submitPortalClaim(
      { orderLineId: ORDER_LINE_ID, purchaseDate: RECENT_ORDER_DATE.toISOString(), warrantyMonths: 24 },
      { placedAt: RECENT_ORDER_DATE },
    )
    expect(input.notes).toBeNull()
  })

  it.each([
    ['without an order', {}],
    ['with an order that is not linked to the line', { orderId: ORDER_ID, placedAt: RECENT_ORDER_DATE }],
  ])('keeps the coverage of a line %s unknown', async (_name, options) => {
    const input = await submitPortalClaim(STATED, options)
    expect(input.lines![0]).toMatchObject({ purchaseDate: null, warrantyMonths: null })
    expect(coverageOf(input).warrantyStatus).toBe('unknown')
    expect(input.notes).toContain('600')
  })

  it.each([
    ['the order has no date', { placedAt: null }],
    ['the organization has no default warranty', { placedAt: RECENT_ORDER_DATE, defaultWarrantyMonths: null }],
  ])('keeps the coverage unknown when %s', async (_name, options) => {
    const input = await submitPortalClaim({ orderLineId: ORDER_LINE_ID, ...STATED }, options)
    expect(coverageOf(input).warrantyStatus).toBe('unknown')
  })

  it('takes the product of a linked line from the order', async () => {
    const linked = await submitPortalClaim({ orderLineId: ORDER_LINE_ID, productId: OTHER_PRODUCT_ID }, { placedAt: RECENT_ORDER_DATE })
    expect(linked.lines![0].productId).toBe(ORDER_PRODUCT_ID)
    execute.mockClear()
    const unlinked = await submitPortalClaim({ productId: OTHER_PRODUCT_ID })
    expect(unlinked.lines![0].productId).toBe(OTHER_PRODUCT_ID)
  })

  describe('product name and SKU', () => {
    const typed = { productName: 'Typed name', sku: 'TYPED-1' }

    it.each([
      ['the order line', { name: 'Ordered pump', catalog_snapshot: { title: 'Catalog pump', sku: 'PUMP-1' } }, 'Ordered pump', 'PUMP-1'],
      ['its catalog snapshot', { name: null, catalog_snapshot: { title: 'Catalog pump', variantSku: 'PUMP-1-XL' } }, 'Catalog pump', 'PUMP-1-XL'],
      ['an order line without them', { name: null, catalog_snapshot: null }, null, null],
      [
        'an order line with values longer than a claim stores',
        { name: 'n'.repeat(400), catalog_snapshot: { sku: 's'.repeat(400) } }, 'n'.repeat(300), 's'.repeat(191),
      ],
    ])('come from %s', async (_source, orderLine, productName, sku) => {
      const input = await submitPortalClaim({ orderLineId: ORDER_LINE_ID, ...typed }, { placedAt: RECENT_ORDER_DATE, orderLine })
      expect(input.lines![0]).toMatchObject({ productName, sku })
      expect(input.notes).toContain('Line 1: product Typed name, SKU TYPED-1')
    })

    it('are the stated ones for a line without an order line', async () => {
      const input = await submitPortalClaim(typed)
      expect(input.lines![0]).toMatchObject(typed)
    })
  })
})

describe('unverified warranty statements', () => {
  const translate = (key: string, _fallback?: string, params?: Record<string, string | number>) =>
    Object.entries(params ?? {}).reduce(
      (text, [name, value]) => text.replace(`{${name}}`, String(value)),
      (en as Record<string, string>)[key],
    )
  const stated = { faultDescription: 'Fixture defect', purchaseDate: new Date('2026-06-01'), warrantyMonths: 600 }
  const stored = { purchaseDate: null, warrantyMonths: null }

  it('names the line of each statement and keeps the note of the customer first', () => {
    const notes = appendUnverifiedWarrantyStatements(
      'Please call me',
      [{ faultDescription: 'No statement' }, { ...stated, warrantyMonths: null }],
      [stored, stored],
      translate,
    )
    expect(notes).toBe(
      'Please call me\n\nStated by the customer, not verified:\nLine 2: purchase date 2026-06-01, warranty months -',
    )
  })

  it('keeps a stated product only where it differs from the claim line', () => {
    const notes = appendUnverifiedWarrantyStatements(
      null,
      [
        { faultDescription: 'Same', productName: ' Pump ', sku: 'P-1' },
        { faultDescription: 'No name on the order line', productName: 'Valve', sku: 'V-1' },
      ],
      [{ ...stored, productName: 'Pump', sku: 'P-1' }, { ...stored, productName: null, sku: 'V-1' }],
      translate,
    )
    expect(notes).toBe('Stated by the customer, not verified:\nLine 2: product Valve, SKU -')
  })

  it('shortens the text of the customer at the length limit and keeps the statement complete', () => {
    const statement = '\n\nStated by the customer, not verified:\nLine 1: purchase date 2026-06-01, warranty months 600'
    const result = appendUnverifiedWarrantyStatements('a'.repeat(8000), [stated], [stored], translate)
    expect(result).toBe('a'.repeat(8000 - statement.length) + statement)
  })

  it('keeps whole statement lines when the statements alone exceed the length limit', () => {
    const lines = Array.from({ length: 200 }, () => stated)
    const result = appendUnverifiedWarrantyStatements(null, lines, lines.map(() => stored), translate)!
    expect(result.length).toBeLessThanOrEqual(8000)
    expect(result.startsWith('Stated by the customer, not verified:\nLine 1: ')).toBe(true)
    expect(result.endsWith('warranty months 600')).toBe(true)
  })
})
