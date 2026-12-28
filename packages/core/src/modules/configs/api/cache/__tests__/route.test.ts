/** @jest-environment node */

/**
 * Regression for #13963: the cache stats API must never return raw cache keys.
 * CRUD cache keys embed the request query (search terms), the caller's user id
 * and organization scope, so returning them leaks activity across organizations.
 */

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgA = '22222222-2222-4222-8222-222222222222'
const orgB = '55555555-5555-4555-8555-555555555555'
const userA = '33333333-3333-4333-8333-333333333333'
const userB = '44444444-4444-4444-8444-444444444444'
const searchTerm = 'kowalska-13963'

const store = new Map<string, unknown>()

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`)
}

const mockCache = {
  keys: jest.fn(async (pattern?: string) => {
    const all = Array.from(store.keys())
    return pattern ? all.filter((key) => globToRegExp(pattern).test(key)) : all
  }),
  get: jest.fn(async (key: string) => store.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown) => {
    store.set(key, value)
  }),
  delete: jest.fn(async (key: string) => store.delete(key)),
  clear: jest.fn(async () => {
    const size = store.size
    store.clear()
    return size
  }),
}

const mockAuth = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockAuth(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    hasRegistration: () => false,
    resolve: (name: string) => {
      if (name === 'cache') return mockCache
      throw new Error(`unexpected resolve: ${name}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async <T,>(_tenant: string | null, fn: () => Promise<T> | T) => fn(),
}))

import { GET, POST } from '../route'

function crudKey(path: string, org: string, user: string, query: string): string {
  return [
    'crud',
    'customers.person',
    'GET',
    path,
    `tenant:${tenantId}`,
    `selectedOrg:${org}`,
    `scope:${org}`,
    `user:${user}`,
    `query:${query}`,
    'deletedPolicy:hidden',
    'listFieldPolicy:v2',
  ].join('|')
}

function seedCache() {
  store.clear()
  // Admin of organization A searched for a person.
  store.set(crudKey('/api/customers/people', orgA, userA, `search=${searchTerm}`), { items: [] })
  store.set(crudKey('/api/customers/people', orgB, userB, 'page=1'), { items: [] })
  store.set(`widget-data:${orgA}:${userA}:${searchTerm}`, { value: 1 })
}

function request(method: 'GET' | 'POST', body?: unknown): Request {
  return new Request('http://localhost/api/configs/cache', {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function expectNoLeak(raw: string) {
  expect(raw).not.toContain(searchTerm)
  expect(raw).not.toContain(orgA)
  expect(raw).not.toContain(userA)
  expect(raw).not.toContain('query:')
}

describe('configs cache route — raw keys are not exposed (#13963)', () => {
  beforeEach(() => {
    seedCache()
    // Caller is limited to organization B.
    mockAuth.mockResolvedValue({ sub: userB, tenantId, orgId: orgB })
  })

  it('GET returns segment counts without raw keys, search terms or other organizations ids', async () => {
    const response = await GET(request('GET'))
    expect(response.status).toBe(200)
    const raw = await response.text()
    expectNoLeak(raw)

    const body = JSON.parse(raw) as {
      totalKeys: number
      segments: Array<{ segment: string; keyCount: number; keys: string[] }>
    }
    expect(body.totalKeys).toBe(3)
    const people = body.segments.find((segment) => segment.segment === 'people')
    expect(people?.keyCount).toBe(2)
    const widgets = body.segments.find((segment) => segment.segment === 'widget-data')
    expect(widgets?.keyCount).toBe(1)
    for (const segment of body.segments) {
      expect(segment.keys).toEqual([])
    }
  })

  it('POST purgeSegment returns stats without raw keys', async () => {
    const response = await POST(request('POST', { action: 'purgeSegment', segment: 'widget-data' }))
    expect(response.status).toBe(200)
    const raw = await response.text()
    expectNoLeak(raw)
    const body = JSON.parse(raw) as {
      deleted: number
      stats: { totalKeys: number; segments: Array<{ keys: string[] }> }
    }
    expect(body.deleted).toBe(1)
    expect(body.stats.totalKeys).toBe(2)
    for (const segment of body.stats.segments) expect(segment.keys).toEqual([])
  })

  it('POST purgeAll returns empty stats', async () => {
    const response = await POST(request('POST', { action: 'purgeAll' }))
    expect(response.status).toBe(200)
    const body = (await response.json()) as { action: string; stats: { totalKeys: number } }
    expect(body.action).toBe('purgeAll')
    expect(body.stats.totalKeys).toBe(0)
  })

  it('GET still rejects unauthenticated callers', async () => {
    mockAuth.mockResolvedValue(null)
    const response = await GET(request('GET'))
    expect(response.status).toBe(401)
  })
})
