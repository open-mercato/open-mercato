/**
 * #12658: the customers dashboard widgets used to return record data (people, companies,
 * deals, linked customer names) to a role holding only the widget features. Each widget
 * must now hide what the caller cannot read through the dedicated endpoints: rows are
 * dropped (new-customers, new-deals) or the linked customer name is redacted
 * (customer-todos, next-interactions) per the record's kind and organization.
 */
const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const mockFind = jest.fn()
const mockUserHasAllFeatures = jest.fn(async (_userId: string, features: string[], _scope: unknown) => true)

jest.mock('../utils', () => ({
  resolveWidgetScope: async () => ({
    container: {
      resolve: (name: string) => {
        if (name === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
        return null
      },
    },
    em: { find: mockFind },
    tenantId: TENANT,
    organizationIds: [ORG_A, ORG_B],
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG_A },
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('../../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn(async () => ({ unified: true })),
}))

jest.mock('../../../../lib/todoCompatibility', () => ({
  listLegacyTodoRows: jest.fn(async () => []),
  listCanonicalTodoRows: jest.fn(async (_em, _container, _auth, _org, _orgs, opts: { pageSize?: number } = {}) => ({
    items: mockCanonicalTodoRows.slice(0, opts.pageSize ?? 5),
    bridgeIds: new Set<string>(),
  })),
  sortTodoRows: jest.fn((rows: unknown[]) => rows),
}))

const mockCanonicalTodoRows: Array<{
  id: string
  todoId: string
  todoSource: string
  todoTitle: string | null
  createdAt: string
  organizationId: string | null
  customer: { id: string; displayName: string; kind: string } | null
}> = []

import { GET as getNewCustomers } from '../new-customers/route'
import { GET as getNewDeals } from '../new-deals/route'
import { GET as getNextInteractions } from '../next-interactions/route'
import { GET as getCustomerTodos } from '../customer-todos/route'

function widgetRequest(): Request {
  return new Request('http://localhost/api/customers/dashboard/widgets/x?limit=5')
}

beforeEach(() => {
  mockFind.mockReset()
  mockCanonicalTodoRows.length = 0
  mockUserHasAllFeatures.mockClear()
  mockUserHasAllFeatures.mockImplementation(async (_userId, features) => features.every((f) => f !== 'denied'))
})

describe('new-customers drops rows of unreadable kinds', () => {
  it('keeps readable rows and drops the rest, per organization', async () => {
    mockFind.mockResolvedValueOnce([
      { id: 'person-a', kind: 'person', displayName: 'Readable person', organizationId: ORG_A, createdAt: new Date('2026-01-01') },
      { id: 'company-a', kind: 'company', displayName: 'Denied company', organizationId: ORG_A, createdAt: new Date('2026-01-02') },
    ])
    mockUserHasAllFeatures.mockImplementation(async (_userId, features, scope) => {
      const org = (scope as { organizationId: string | null }).organizationId
      return !features.includes('customers.companies.view') || org === ORG_B
    })

    const response = await getNewCustomers(widgetRequest())
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.items.map((item: { id: string }) => item.id)).toEqual(['person-a'])
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['customers.companies.view'],
      { tenantId: TENANT, organizationId: ORG_A },
    )
  })

  it('returns no rows when the caller can read neither kind', async () => {
    mockFind.mockResolvedValueOnce([
      { id: 'person-a', kind: 'person', displayName: 'Hidden', organizationId: ORG_A, createdAt: new Date('2026-01-01') },
    ])
    mockUserHasAllFeatures.mockResolvedValue(false)

    const response = await getNewCustomers(widgetRequest())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [] })
  })
})

describe('new-deals drops deals the caller cannot read', () => {
  it('keeps only deals in organizations granting customers.deals.view', async () => {
    mockFind.mockResolvedValueOnce([
      { id: 'deal-a', title: 'Readable deal', organizationId: ORG_A, createdAt: new Date('2026-01-01') },
      { id: 'deal-b', title: 'Denied deal', organizationId: ORG_B, createdAt: new Date('2026-01-02') },
    ])
    mockUserHasAllFeatures.mockImplementation(async (_userId, features, scope) => {
      const org = (scope as { organizationId: string | null }).organizationId
      return org === ORG_A || !features.includes('customers.deals.view')
    })

    const response = await getNewDeals(widgetRequest())
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.items.map((item: { id: string }) => item.id)).toEqual(['deal-a'])
  })
})

describe('next-interactions redacts unreadable customer names', () => {
  it('keeps the schedule but hides names of unreadable records', async () => {
    mockFind.mockResolvedValueOnce([
      { id: 'person-a', kind: 'person', displayName: 'Readable person', organizationId: ORG_A, nextInteractionAt: new Date('2026-02-01') },
      { id: 'company-a', kind: 'company', displayName: 'Hidden company', organizationId: ORG_A, nextInteractionAt: new Date('2026-02-02') },
    ])
    mockUserHasAllFeatures.mockImplementation(async (_userId, features) =>
      !features.includes('customers.companies.view'))

    const response = await getNextInteractions(widgetRequest())
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.items).toEqual([
      expect.objectContaining({ id: 'person-a', displayName: 'Readable person' }),
      expect.objectContaining({ id: 'company-a', displayName: null }),
    ])
  })
})

describe('customer-todos redacts unreadable linked customer names', () => {
  it('keeps the task but hides the linked customer name', async () => {
    mockCanonicalTodoRows.push(
      {
        id: 'todo-1',
        todoId: 'interaction-1',
        todoSource: 'canonical',
        todoTitle: 'Follow up',
        createdAt: '2026-01-01T00:00:00.000Z',
        organizationId: ORG_A,
        customer: { id: 'person-a', displayName: 'Readable person', kind: 'person' },
      },
      {
        id: 'todo-2',
        todoId: 'interaction-2',
        todoSource: 'canonical',
        todoTitle: 'Prepare offer',
        createdAt: '2026-01-02T00:00:00.000Z',
        organizationId: ORG_A,
        customer: { id: 'company-a', displayName: 'Hidden company', kind: 'company' },
      },
    )
    mockUserHasAllFeatures.mockImplementation(async (_userId, features) =>
      !features.includes('customers.companies.view'))

    const response = await getCustomerTodos(widgetRequest())
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.items).toEqual([
      expect.objectContaining({
        id: 'todo-1',
        todoTitle: 'Follow up',
        entity: expect.objectContaining({ id: 'person-a', displayName: 'Readable person' }),
      }),
      expect.objectContaining({
        id: 'todo-2',
        todoTitle: 'Prepare offer',
        entity: expect.objectContaining({ id: 'company-a', displayName: null }),
      }),
    ])
  })
})
