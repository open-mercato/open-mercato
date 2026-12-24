/** @jest-environment node */

import { createContainer, asValue, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
import { SalesOrder, SalesQuote } from '../../data/entities'
import { createSalesDocumentLockKyselyFixture } from './salesDocumentLockFixture'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({ invalidateCrudCache: jest.fn() }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
}))

const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const tenantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const documentId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const editedLineId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

type PersistedLine = Record<string, unknown> & {
  id: string
  quantity: string
  unitPriceNet: string
  unitPriceGross: string
  taxRate: string
  taxAmount: string | null
  totalNetAmount: string
  totalGrossAmount: string
}
type TestWorld = {
  document: Record<string, unknown>
  lines: PersistedLine[]
}
let mockWorld: TestWorld

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, entityClass: unknown) => {
    if (entityClass === SalesOrder || entityClass === SalesQuote) return mockWorld.document
    return null
  }),
  findWithDecryption: jest.fn(async (_em: unknown, entityClass: { name?: string }) => {
    if (entityClass.name === 'SalesOrderLine' || entityClass.name === 'SalesQuoteLine') {
      return [...mockWorld.lines]
    }
    return []
  }),
}))

function buildLine(overrides: Partial<PersistedLine> = {}): PersistedLine {
  return {
    id: editedLineId,
    lineNumber: 1,
    kind: 'product',
    name: 'Line',
    currencyCode: 'USD',
    quantity: '2',
    unitPriceNet: '10',
    unitPriceGross: '12',
    taxRate: '20',
    taxAmount: '4',
    discountAmount: '0',
    discountPercent: '0',
    totalNetAmount: '20',
    totalGrossAmount: '24',
    updatedAt: new Date('2026-09-17T00:00:00Z'),
    ...overrides,
  }
}

function setWorld(lines: PersistedLine[], document: Record<string, unknown> = {}) {
  mockWorld = {
    document: {
      id: documentId,
      organizationId,
      tenantId,
      deletedAt: null,
      currencyCode: 'USD',
      paidTotalAmount: '0',
      refundedTotalAmount: '0',
      updatedAt: new Date('2026-09-17T00:00:00Z'),
      ...document,
    },
    lines,
  }
}

let createdLines: Array<Record<string, unknown>> = []

function makeTaxService() {
  return {
    calculateUnitAmounts: jest.fn(async (input: { amount: number; mode: 'net' | 'gross'; taxRate?: number }) => {
      const rate = Number(input.taxRate ?? 0)
      const factor = 1 + rate / 100
      const net = input.mode === 'gross' ? Math.round((input.amount / factor) * 10000) / 10000 : input.amount
      const gross = input.mode === 'net' ? Math.round(input.amount * factor * 10000) / 10000 : input.amount
      return { netAmount: net, grossAmount: gross, taxAmount: gross - net, taxRate: rate }
    }),
  }
}

function makeContext(documentKind: 'order' | 'quote', withTaxService: boolean) {
  const em = {
    fork() { return this },
    getKysely: () => createSalesDocumentLockKyselyFixture(documentId),
    find: jest.fn(async (entityClass: { name?: string }) =>
      entityClass.name === 'SalesOrderLine' || entityClass.name === 'SalesQuoteLine'
        ? [...mockWorld.lines]
        : [],
    ),
    findOne: jest.fn(async () => null),
    count: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      createdLines.push(data)
      return data
    }),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn(async () => {}),
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    isInTransaction: jest.fn(() => false),
    getUnitOfWork: () => ({ getChangeSets: () => [], computeChangeSets: () => {} }),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    getConnection: () => ({ execute: jest.fn(async () => [{ value: 1 }]) }),
  }
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue(em),
    dataEngine: asValue({ markOrmEntityChange: jest.fn() }),
    salesCalculationService: asValue(new DefaultSalesCalculationService(null)),
    ...(withTaxService ? { taxCalculationService: asValue(makeTaxService()) } : {}),
  })
  return {
    container,
    auth: { tenantId, orgId: organizationId, sub: 'user-1' },
    selectedOrganizationId: organizationId,
    organizationScope: null,
    organizationIds: null,
    request: new Request(`https://example.test/api/sales/${documentKind}-lines`, { method: 'PUT' }),
  }
}

async function upsert(
  documentKind: 'order' | 'quote',
  changes: Record<string, unknown>,
  options: { withTaxService: boolean; newLine?: boolean },
) {
  const handler = commandRegistry.get(`sales.${documentKind}s.lines.upsert`)!
  await handler.execute({ body: {
    ...(options.newLine ? {} : { id: editedLineId }),
    [`${documentKind}Id`]: documentId,
    organizationId,
    tenantId,
    currencyCode: 'USD',
    quantity: 2,
    ...changes,
  } } as never, makeContext(documentKind, options.withTaxService) as never)
}

async function upsertMany(changes: Record<string, unknown>, options: { withTaxService: boolean }) {
  const handler = commandRegistry.get('sales.orders.lines.upsert_many')!
  await handler.execute({ body: {
    orderId: documentId,
    organizationId,
    tenantId,
    lines: [{ id: editedLineId, currencyCode: 'USD', quantity: 2, ...changes }],
  } } as never, makeContext('order', options.withTaxService) as never)
}

function expectLine(
  line: Record<string, unknown> | undefined,
  expected: { unitNet: number; unitGross: number; totalNet: number; totalGross: number },
) {
  expect(line).toBeDefined()
  expect(Number(line!.unitPriceNet)).toBeCloseTo(expected.unitNet, 2)
  expect(Number(line!.unitPriceGross)).toBeCloseTo(expected.unitGross, 2)
  expect(Number(line!.totalNetAmount)).toBeCloseTo(expected.totalNet, 2)
  expect(Number(line!.totalGrossAmount)).toBeCloseTo(expected.totalGross, 2)
}

function editedLine() {
  return mockWorld.lines.find((line) => line.id === editedLineId)
}

beforeAll(async () => {
  commandRegistry.clear?.()
  await import('../documents')
})

beforeEach(() => {
  createdLines = []
})

describe.each([
  ['order', true],
  ['order', false],
  ['quote', true],
  ['quote', false],
] as const)('%s line upsert with a one-sided unit price (#12374), tax service: %s', (documentKind, withTaxService) => {
  it('derives net from a gross-only update instead of keeping the stored net', async () => {
    setWorld([buildLine()])
    await upsert(documentKind, { unitPriceGross: 6 }, { withTaxService })
    expectLine(editedLine(), { unitNet: 5, unitGross: 6, totalNet: 10, totalGross: 12 })
  })

  it('derives net from a gross-only update sent with priceMode gross', async () => {
    setWorld([buildLine()])
    await upsert(documentKind, { unitPriceGross: 6, priceMode: 'gross' }, { withTaxService })
    expectLine(editedLine(), { unitNet: 5, unitGross: 6, totalNet: 10, totalGross: 12 })
  })

  it('derives gross from a net-only update instead of keeping the stored gross', async () => {
    setWorld([buildLine()])
    await upsert(documentKind, { unitPriceNet: 5 }, { withTaxService })
    expectLine(editedLine(), { unitNet: 5, unitGross: 6, totalNet: 10, totalGross: 12 })
  })

  it('derives net for a new gross-only line instead of storing net 0', async () => {
    setWorld([buildLine()])
    await upsert(documentKind, { unitPriceGross: 12, taxRate: 20 }, { withTaxService, newLine: true })
    expectLine(createdLines[0], { unitNet: 10, unitGross: 12, totalNet: 20, totalGross: 24 })
  })

  it('keeps both caller-supplied sides untouched', async () => {
    setWorld([buildLine()])
    await upsert(documentKind, { unitPriceNet: 20, unitPriceGross: 24 }, { withTaxService })
    expectLine(editedLine(), { unitNet: 20, unitGross: 24, totalNet: 40, totalGross: 48 })
  })

  it('keeps the stored prices when the update sends no unit price', async () => {
    setWorld([buildLine()])
    await upsert(documentKind, { quantity: 3 }, { withTaxService })
    expectLine(editedLine(), { unitNet: 10, unitGross: 12, totalNet: 30, totalGross: 36 })
  })

  it('does not multiply the unit net rounding by the quantity', async () => {
    setWorld([buildLine({ taxRate: '23' })])
    await upsert(documentKind, { unitPriceGross: 100, quantity: 1000 }, { withTaxService })
    expect(Number(editedLine()!.unitPriceNet)).toBe(81.3008)
    expect(Number(editedLine()!.unitPriceGross)).toBe(100)
    expect(Number(editedLine()!.totalGrossAmount)).toBe(100000)
  })

  it.each([
    ['unitPriceGross', { unitPriceGross: 12 }],
    ['unitPriceNet', { unitPriceNet: 10.01 }],
  ])('keeps the stored pair when the update sends back the stored %s', async (_field, echoed) => {
    setWorld([buildLine({ unitPriceNet: '10.01' })])
    await upsert(documentKind, { ...echoed, quantity: 3 }, { withTaxService })
    expect(Number(editedLine()!.unitPriceNet)).toBe(10.01)
    expect(Number(editedLine()!.unitPriceGross)).toBe(12)
  })

  it('derives net again when the stored gross comes with a new tax rate', async () => {
    setWorld([buildLine()])
    await upsert(documentKind, { unitPriceGross: 12, taxRate: 50 }, { withTaxService })
    expectLine(editedLine(), { unitNet: 8, unitGross: 12, totalNet: 16, totalGross: 24 })
  })
})

describe.each([true, false])('order line batch with a one-sided unit price, tax service: %s', (withTaxService) => {
  it('does not multiply the unit net rounding by the quantity', async () => {
    setWorld([buildLine({ taxRate: '23' })])
    await upsertMany({ unitPriceGross: 100, quantity: 1000 }, { withTaxService })
    expect(Number(editedLine()!.unitPriceNet)).toBe(81.3008)
    expect(Number(editedLine()!.totalGrossAmount)).toBe(100000)
  })

  it('keeps the stored pair when the update sends back the stored gross', async () => {
    setWorld([buildLine({ unitPriceNet: '10.01' })])
    await upsertMany({ unitPriceGross: 12, quantity: 3 }, { withTaxService })
    expect(Number(editedLine()!.unitPriceNet)).toBe(10.01)
    expect(Number(editedLine()!.unitPriceGross)).toBe(12)
  })
})

describe.each([true, false])('external order line with a one-sided unit price, tax service: %s', (withTaxService) => {
  const externalLine = { taxAmount: 4, totalNetAmount: 20, totalGrossAmount: 24 }
  const orderTotals = {
    subtotalNetAmount: 20,
    subtotalGrossAmount: 24,
    discountTotalAmount: 0,
    taxTotalAmount: 4,
    grandTotalNetAmount: 20,
    grandTotalGrossAmount: 24,
  }

  it('refuses a new line that has no unit net from the source', async () => {
    setWorld([buildLine({ amountsMode: 'external' })], { totalsMode: 'external' })
    await expect(
      upsert(
        'order',
        { unitPriceGross: 12, taxRate: 20, ...externalLine, orderTotals },
        { withTaxService, newLine: true },
      ),
    ).rejects.toMatchObject({ status: 400 })
    expect(createdLines).toEqual([])
  })

  it('keeps the stored unit net when only the gross is sent', async () => {
    setWorld([buildLine({ amountsMode: 'external' })], { totalsMode: 'external' })
    await upsert('order', { unitPriceGross: 6, ...externalLine, orderTotals }, { withTaxService })
    expect(Number(editedLine()!.unitPriceNet)).toBe(10)
    expect(Number(editedLine()!.unitPriceGross)).toBe(6)
    expect(Number(editedLine()!.discountAmount)).toBe(0)
  })
})
