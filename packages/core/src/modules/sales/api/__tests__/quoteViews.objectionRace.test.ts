/** @jest-environment node */

import { createCapturingKysely, type CapturedQuery } from '../../lib/__tests__/helpers/capturingKysely'

type LockCallback = (txEm: unknown) => Promise<unknown>
type PendingLock = { key: string; run: () => Promise<void> }

const mockLockQueue: PendingLock[] = []
const mockEm: Record<string, unknown> = {}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => (token === 'em' ? mockEm : null),
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => null),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers'),
  checkRateLimit: jest.fn(async () => null),
  getClientIp: jest.fn(() => null),
}))

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: jest.fn(() => ({ trustProxyDepth: 0 })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, entity: { name?: string }) => {
    if (entity?.name === 'SalesQuote') {
      return {
        id: '33333333-3333-4333-8333-333333333333',
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        sentAt: new Date('2026-12-01T10:00:00.000Z'),
        deletedAt: null,
      }
    }
    if (entity?.name === 'SalesQuoteCustomerSettings') {
      return { id: 'settings', trackingMode: 'notice', retentionDays: 180, privacyPolicyUrl: null }
    }
    return null
  }),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/db/advisoryLock')
  return {
    ...actual,
    withAdvisoryXactLock: jest.fn(
      (_em: unknown, key: string, callback: LockCallback) =>
        new Promise((resolve, reject) => {
          mockLockQueue.push({
            key,
            run: () => callback(mockEm).then(resolve, reject),
          })
        }),
    ),
  }
})

jest.mock('@open-mercato/core/modules/sales/lib/quoteViewRetention', () => ({
  maybeEnqueueQuoteViewPurge: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/sales/events', () => ({
  emitSalesEvent: jest.fn(async () => undefined),
}))

import { POST as startVisit } from '@open-mercato/core/modules/sales/api/quote-views/route'
import { POST as objectToTracking } from '@open-mercato/core/modules/sales/api/quote-views/objections/route'
import { emitSalesEvent } from '@open-mercato/core/modules/sales/events'
import { quoteViewLockKey } from '@open-mercato/core/modules/sales/lib/quoteViewTracking'

const TOKEN = '66666666-6666-4666-8666-666666666666'
const QUOTE_ID = '33333333-3333-4333-8333-333333333333'
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

type QuoteViewDbState = { objected: boolean; openVisits: number; insertedVisits: number }

function request(url: string, body: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'user-agent': CHROME },
    body: JSON.stringify(body),
  })
}

function installFakeDatabase(state: QuoteViewDbState) {
  const capturing = createCapturingKysely((query: CapturedQuery) => {
    if (query.sql.startsWith('select exists (')) {
      return [{ objected: state.objected, visit_count: state.openVisits, db_now: new Date() }]
    }
    if (query.sql.startsWith('insert into sales_quote_view_objections')) {
      state.objected = true
      return []
    }
    if (query.sql.startsWith('with deleted as ( delete from sales_quote_views')) {
      const count = state.openVisits
      state.openVisits = 0
      return [{ count }]
    }
    return []
  })
  Object.assign(mockEm, {
    getKysely: capturing.em.getKysely,
    create: (_entity: unknown, data: Record<string, unknown>) => data,
    persist: () => ({
      flush: async () => {
        state.openVisits += 1
        state.insertedVisits += 1
      },
    }),
  })
  return capturing.queries
}

async function waitForQueuedLocks(count: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && mockLockQueue.length < count; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  expect(mockLockQueue).toHaveLength(count)
}

async function raceStartAndObjection(order: Array<'start' | 'objection'>) {
  const startResponse = startVisit(
    request('http://localhost/api/sales/quote-views', { token: TOKEN, activeSeconds: 4, tabSeconds: 6, maxScrollPercent: 30 }),
  )
  await waitForQueuedLocks(1)
  const objectionResponse = objectToTracking(request('http://localhost/api/sales/quote-views/objections', { token: TOKEN }))
  await waitForQueuedLocks(2)
  const [startLock, objectionLock] = mockLockQueue
  expect(startLock.key).toBe(quoteViewLockKey(QUOTE_ID))
  expect(objectionLock.key).toBe(quoteViewLockKey(QUOTE_ID))
  const byName = { start: startLock, objection: objectionLock }
  for (const name of order) await byName[name].run()
  return { start: await startResponse, objection: await objectionResponse }
}

function statementKinds(queries: CapturedQuery[]): string[] {
  return queries.map((query) => {
    if (query.sql.startsWith('select exists (')) return 'start_gate'
    if (query.sql.startsWith('insert into sales_quote_view_objections')) return 'insert_objection'
    if (query.sql.startsWith('with deleted as ( delete from sales_quote_views')) return 'delete_open_visits'
    return query.sql
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockLockQueue.length = 0
  for (const key of Object.keys(mockEm)) delete mockEm[key]
})

describe('objection vs start race under the per-quote advisory lock', () => {
  test('a start serialized after the objection sees it and records nothing', async () => {
    const state: QuoteViewDbState = { objected: false, openVisits: 0, insertedVisits: 0 }
    const queries = installFakeDatabase(state)

    const responses = await raceStartAndObjection(['objection', 'start'])

    expect(responses.objection.status).toBe(204)
    expect(responses.start.status).toBe(204)
    expect(statementKinds(queries)).toEqual(['insert_objection', 'delete_open_visits', 'start_gate'])
    expect(state.insertedVisits).toBe(0)
    expect(emitSalesEvent).not.toHaveBeenCalled()
  })

  test('an objection serialized after the start deletes the visit the start inserted', async () => {
    const state: QuoteViewDbState = { objected: false, openVisits: 0, insertedVisits: 0 }
    const queries = installFakeDatabase(state)

    const responses = await raceStartAndObjection(['start', 'objection'])

    expect(responses.start.status).toBe(201)
    expect(responses.objection.status).toBe(204)
    expect(statementKinds(queries)).toEqual(['start_gate', 'insert_objection', 'delete_open_visits'])
    expect(state.insertedVisits).toBe(1)
    expect(state.openVisits).toBe(0)
    expect(state.objected).toBe(true)
    const deleteStatement = queries.find((query) => query.sql.startsWith('with deleted as ( delete from sales_quote_views'))
    expect(deleteStatement?.parameters).toEqual(expect.arrayContaining([QUOTE_ID]))
  })
})
