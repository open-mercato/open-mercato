/** @jest-environment node */
import {
  Kysely,
  PostgresAdapter,
  PostgresQueryCompiler,
  PostgresIntrospector,
  DummyDriver,
  type CompiledQuery,
} from 'kysely'

const mockGetCustomerAuth = jest.fn()
const queries: CompiledQuery[] = []

const db = new Kysely<unknown>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createIntrospector: (instance: Kysely<unknown>) => new PostgresIntrospector(instance),
  },
})
const executor = db.getExecutor() as unknown as { executeQuery: (compiled: CompiledQuery) => Promise<unknown> }
executor.executeQuery = async (compiled: CompiledQuery) => {
  queries.push(compiled)
  if (compiled.sql.includes('from "sales_orders"') && compiled.sql.includes('where "id" =')) {
    return { rows: [{ id: compiled.parameters[0], placed_at: null }] }
  }
  if (compiled.sql.includes('from "sales_order_lines"')) {
    const rows = Array.from({ length: 101 }, (_, index) => ({ id: 'line-' + (index + 1), kind: 'product' }))
    return { rows: rows.slice(Number(compiled.parameters.at(-1))) }
  }
  return { rows: compiled.sql.includes('count(*)') ? [{ total: '45' }] : [] }
}
const em = { fork: () => em, getKysely: () => db }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => em }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  requireCustomerFeature: jest.fn(async () => undefined),
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuth(...args),
}))

jest.mock('../lib/settings', () => ({
  resolveEffectiveWarrantyClaimSettings: async () => ({ defaultWarrantyMonths: null }),
}))

import { GET } from '../api/portal/orders/route'
import { GET as getLines } from '../api/portal/orders/lines/route'

describe('portal order picker pagination', () => {
  beforeEach(() => {
    queries.length = 0
    mockGetCustomerAuth.mockResolvedValue({ tenantId: 'tenant-1', orgId: 'org-1', customerEntityId: 'customer-1' })
  })

  it('filters non-products in SQL before paging by line number and id', async () => {
    const id = '11111111-1111-4111-8111-111111111111'
    const url = 'http://localhost/api/warranty_claims/portal/orders/lines?orderId=' + id
    const first = await (await getLines(new Request(url))).json()
    expect(first).toMatchObject({ page: 1, pageSize: 100, hasMore: true })
    expect(first.items).toHaveLength(100)
    const second = await (await getLines(new Request(url + '&page=2'))).json()
    expect(second).toMatchObject({ page: 2, hasMore: false, items: [{ orderLineId: 'line-101' }] })
    const pageQuery = queries.at(-1)
    expect(pageQuery?.sql).toMatch(/"kind" = \$\d+ order by "line_number" asc, "id" asc limit \$\d+ offset \$\d+$/)
    expect(pageQuery?.parameters).toEqual([id, 'tenant-1', 'org-1', 'product', 101, 100])
  })

  it('breaks placed_at ties by id so orders sharing a timestamp land on exactly one page', async () => {
    const response = await GET(new Request('http://localhost/api/warranty_claims/portal/orders?page=2'))
    expect(response.status).toBe(200)
    const listQuery = queries.find((query) => query.sql.includes('order by'))
    expect(listQuery?.sql).toMatch(/order by "placed_at" desc, "id" desc limit \$\d+ offset \$\d+$/)
    expect(listQuery?.parameters).toEqual(['tenant-1', 'org-1', 'customer-1', 20, 20])
  })
})
