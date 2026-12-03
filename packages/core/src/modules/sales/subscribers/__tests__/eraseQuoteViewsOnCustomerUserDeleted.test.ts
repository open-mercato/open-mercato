/** @jest-environment node */
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

import handle, { metadata } from '@open-mercato/core/modules/sales/subscribers/eraseQuoteViewsOnCustomerUserDeleted'
import { createCapturingKysely } from '../../lib/__tests__/helpers/capturingKysely'

const TENANT = '00000000-0000-4000-8000-000000000001'
const ORG = '00000000-0000-4000-8000-000000000002'
const USER = '00000000-0000-4000-8000-000000000003'

function makeCtx(getKysely: () => unknown) {
  const em = { fork: () => em, getKysely }
  return { resolve: <T = unknown>(name: string): T => (name === 'em' ? (em as T) : (undefined as unknown as T)) }
}

describe('eraseQuoteViewsOnCustomerUserDeleted', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('subscribes to customer_accounts.user.deleted without persistence', () => {
    expect(metadata).toEqual({
      event: 'customer_accounts.user.deleted',
      persistent: false,
      id: 'sales:erase-quote-views-on-customer-user-delete',
    })
  })

  test('deletes the user portal visits and objections scoped to tenant and organization', async () => {
    const { db, queries } = createCapturingKysely(() => [{ deleted_visits: 2, deleted_objections: 1 }])
    await handle({ id: USER, tenantId: TENANT, organizationId: ORG, email: 'x@example.com' }, makeCtx(() => db))
    expect(queries).toHaveLength(1)
    const [query] = queries
    expect(query.sql).toContain('delete from sales_quote_views as v')
    expect(query.sql).toContain('delete from sales_quote_view_objections as o')
    expect(query.sql).toContain('v.tenant_id = $1::uuid and v.organization_id = $2::uuid')
    expect(query.sql).toContain('o.tenant_id = $4::uuid and o.organization_id = $5::uuid')
    expect(query.parameters).toEqual([TENANT, ORG, [USER], TENANT, ORG, [USER]])
  })

  test.each([
    [{ tenantId: TENANT, organizationId: ORG }],
    [{ id: USER, organizationId: ORG }],
    [{ id: USER, tenantId: TENANT }],
    [{ id: 'not-a-uuid', tenantId: TENANT, organizationId: ORG }],
    [null],
  ])('ignores an incomplete payload %#', async (payload) => {
    const { db, queries } = createCapturingKysely()
    await handle(payload, makeCtx(() => db))
    expect(queries).toHaveLength(0)
  })

  test('a failed delete is reported and does not throw', async () => {
    const ctx = makeCtx(() => {
      throw new Error('db down')
    })
    await expect(handle({ id: USER, tenantId: TENANT, organizationId: ORG }, ctx)).resolves.toBeUndefined()
    expect(mockReportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'sales.quote_view_portal_user_erasure_failed' }),
    )
  })
})
