/** @jest-environment node */
type Row = Record<string, unknown>
type StoredRow = Row & { id: string; createdAt: Date }
type ListOptions = { offset: number; limit: number }

let sessions: StoredRow[] = []
let events: StoredRow[] = []

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => (key === 'deletedAt' ? row.deletedAt == null : row[key] === value))
}

const mockFindAndCountWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Row, options: ListOptions) => {
  const filtered = sessions
    .filter((row) => matches(row, where))
    .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
  return [filtered.slice(options.offset, options.offset + options.limit), filtered.length]
})
const mockFindOneWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Row) =>
  sessions.find((row) => matches(row, where)) ?? null)
const mockFindWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Row) =>
  events
    .filter((row) => matches(row, where))
    .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime()))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: (...args: unknown[]) => mockFindAndCountWithDecryption(...(args as [never, never, Row, ListOptions])),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [never, never, Row])),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [never, never, Row])),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => `t(${key})`, t: (key: string) => `t(${key})` })),
}))

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_TENANT_ID = '66666666-6666-4666-8666-666666666666'
const auth = { tenantId: TENANT_ID, orgId: ORG_ID, sub: 'user-1' }
const mockUserHasCheckoutFeature = jest.fn(async (..._args: unknown[]) => false)
const mockRequireAdminContext = jest.fn(async (..._args: unknown[]) => ({ auth, container: {}, em: {}, commandBus: {} }))

jest.mock('../../helpers', () => ({
  requireAdminContext: (...args: unknown[]) => mockRequireAdminContext(...args),
  userHasCheckoutFeature: (...args: unknown[]) => mockUserHasCheckoutFeature(...args),
  handleCheckoutRouteError: jest.requireActual('../../helpers').handleCheckoutRouteError,
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { GET as listSessions, metadata as listMetadata } from '../route'
import { GET as getSession, metadata as detailMetadata } from '../[id]/route'

let counter = 0
function seed(overrides: Row = {}): StoredRow {
  counter += 1
  const row = {
    id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(counter).padStart(12, '0')}`,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    tokenHash: 'hash-secret',
    cartId: '44444444-4444-4444-8444-444444444444',
    channel: 'storefront',
    status: 'open',
    step: 'contact',
    currencyCode: 'EUR',
    email: 'buyer@example.com',
    phone: '+48100100100',
    shippingAddress: { addressLine1: 'Main St 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' },
    billingSameAsShipping: true,
    submitAttempt: 0,
    creditReservationKey: 'credit-secret',
    expiresAt: new Date('2026-12-18T12:00:00.000Z'),
    createdAt: new Date(Date.UTC(2026, 11, 18, 9, counter)),
    updatedAt: new Date(Date.UTC(2026, 11, 18, 9, counter)),
    deletedAt: null,
    ...overrides,
  }
  sessions.push(row)
  return row
}

const list = (params: Record<string, string> = {}) => {
  const url = new URL('https://admin.example.com/api/checkout/sessions')
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return listSessions(new Request(url.toString(), { method: 'GET' }))
}

const detail = (id: string) =>
  getSession(new Request(`https://admin.example.com/api/checkout/sessions/${id}`, { method: 'GET' }), { params: { id } })

const NOT_FOUND = { error: 'not_found', message: 't(checkout.sessions.errors.not_found)' }

beforeEach(() => {
  jest.clearAllMocks()
  sessions = []
  events = []
  counter = 0
  mockUserHasCheckoutFeature.mockResolvedValue(false)
})

describe('staff session routes metadata', () => {
  it('requires checkout.sessions.view on both GETs and keeps the buyer create public', () => {
    expect(listMetadata.GET).toEqual({ requireAuth: true, requireFeatures: ['checkout.sessions.view'] })
    expect(listMetadata.POST).toEqual({ requireAuth: false })
    expect(detailMetadata.GET).toEqual({ requireAuth: true, requireFeatures: ['checkout.sessions.view'] })
  })
})

describe('GET /api/checkout/sessions', () => {
  it('lists only the caller organization, newest first', async () => {
    const older = seed()
    const newer = seed()
    seed({ tenantId: OTHER_TENANT_ID })
    seed({ organizationId: '77777777-7777-4777-8777-777777777777' })
    seed({ deletedAt: new Date() })

    const response = await list()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.items.map((item: Row) => item.id)).toEqual([newer.id, older.id])
    expect(body).toEqual(expect.objectContaining({ total: 2, page: 1, pageSize: 25, totalPages: 1, canViewPii: false }))
    expect(mockFindAndCountWithDecryption.mock.calls[0][2]).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null })
    expect(mockFindAndCountWithDecryption.mock.calls[0][4]).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it('hides PII without checkout.viewPii and shows it with it', async () => {
    seed()
    const hidden = (await (await list()).json()).items[0]
    expect(hidden).toEqual(expect.objectContaining({ email: null, phone: null, shippingAddress: null }))

    mockUserHasCheckoutFeature.mockResolvedValue(true)
    const shown = await (await list()).json()
    expect(shown.canViewPii).toBe(true)
    expect(shown.items[0]).toEqual(expect.objectContaining({ email: 'buyer@example.com', phone: '+48100100100' }))
    expect(mockUserHasCheckoutFeature).toHaveBeenCalledWith(expect.anything(), auth, 'checkout.viewPii')
  })

  it('never returns the token hash or internal columns', async () => {
    seed()
    mockUserHasCheckoutFeature.mockResolvedValue(true)
    expect(JSON.stringify(await (await list()).json())).not.toMatch(/tokenHash|hash-secret|credit-secret/)
  })

  it('caps pageSize at 100 and pages with offsets', async () => {
    await list({ pageSize: '500', page: '3' })
    expect(mockFindAndCountWithDecryption.mock.calls[0][3]).toEqual(expect.objectContaining({ limit: 100, offset: 200 }))
  })

  it('filters by status and rejects an unknown status with 400', async () => {
    seed({ status: 'expired' })
    seed()
    const body = await (await list({ status: 'expired' })).json()
    expect(body.items.map((item: Row) => item.status)).toEqual(['expired'])

    const invalid = await list({ status: 'nope' })
    expect(invalid.status).toBe(400)
    expect((await invalid.json()).error).toBe('invalid_request')
  })

  it('passes the admin-context refusal through', async () => {
    mockRequireAdminContext.mockRejectedValueOnce(new CrudHttpError(401, { error: 'Unauthorized' }))
    expect((await list()).status).toBe(401)
  })
})

describe('GET /api/checkout/sessions/[id]', () => {
  it('returns the session and its events oldest first', async () => {
    const row = seed()
    events.push(
      { id: 'e2', tenantId: TENANT_ID, organizationId: ORG_ID, sessionId: row.id, kind: 'step_entered', actor: 'buyer', payload: { fromStep: 'contact', toStep: 'addresses' }, createdAt: new Date('2026-12-18T09:05:00.000Z') },
      { id: 'e1', tenantId: TENANT_ID, organizationId: ORG_ID, sessionId: row.id, kind: 'session_created', actor: 'buyer', payload: null, createdAt: new Date('2026-12-18T09:00:00.000Z') },
      { id: 'e3', tenantId: OTHER_TENANT_ID, organizationId: ORG_ID, sessionId: row.id, kind: 'leak', actor: 'system', payload: null, createdAt: new Date('2026-12-18T09:01:00.000Z') },
    )

    const response = await detail(row.id)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.session.id).toBe(row.id)
    expect(body.session.email).toBeNull()
    expect(body.events).toEqual([
      { id: 'e1', kind: 'session_created', actor: 'buyer', payload: null, createdAt: '2026-12-18T09:00:00.000Z' },
      { id: 'e2', kind: 'step_entered', actor: 'buyer', payload: { fromStep: 'contact', toStep: 'addresses' }, createdAt: '2026-12-18T09:05:00.000Z' },
    ])
    expect(body).not.toHaveProperty('transactions')
    expect(mockFindWithDecryption.mock.calls[0][3]).toEqual(expect.objectContaining({ orderBy: { createdAt: 'asc', id: 'asc' }, limit: 500 }))
  })

  it('shows PII with checkout.viewPii', async () => {
    const row = seed()
    mockUserHasCheckoutFeature.mockResolvedValue(true)
    expect((await (await detail(row.id)).json()).session.email).toBe('buyer@example.com')
  })

  it('answers the uniform 404 for another tenant, another organization, a deleted row or a malformed id', async () => {
    const foreign = seed({ tenantId: OTHER_TENANT_ID })
    const otherOrg = seed({ organizationId: '77777777-7777-4777-8777-777777777777' })
    const deleted = seed({ deletedAt: new Date() })
    for (const id of [foreign.id, otherOrg.id, deleted.id, 'not-a-uuid']) {
      const response = await detail(id)
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual(NOT_FOUND)
    }
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })
})
