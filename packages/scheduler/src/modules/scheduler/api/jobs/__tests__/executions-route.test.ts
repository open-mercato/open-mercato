import { NextRequest } from 'next/server'
const userId = '33333333-3333-4333-8333-333333333333'
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const findOneMock = jest.fn()
const executeMock = jest.fn()

jest.mock('@open-mercato/queue', () => jest.requireActual('@open-mercato/queue/factory'), { virtual: true })

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'em') {
        return {
          findOne: findOneMock,
          getConnection: () => ({ execute: executeMock }),
          getTransactionContext: () => undefined,
        }
      }
      return {}
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: userId, tenantId, orgId: organizationId }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => `t:${key}:${fallback ?? ''}`,
  }),
}))

import { GET } from '../[id]/executions/route'

function request(id: string): NextRequest {
  return new NextRequest(`http://localhost/api/scheduler/jobs/${id}/executions`)
}

describe('GET /api/scheduler/jobs/[id]/executions', () => {
  const originalQueueStrategy = process.env.QUEUE_STRATEGY

  beforeEach(() => {
    jest.clearAllMocks()
    executeMock.mockReset()
    process.env.QUEUE_STRATEGY = 'async'
    findOneMock.mockImplementation(async (_entity: unknown, where: { id: string }) => {
      if (!guidPattern.test(where.id)) {
        throw new Error(`invalid input syntax for type uuid: "${where.id}"`)
      }
      return null
    })
  })

  afterEach(() => {
    if (originalQueueStrategy === undefined) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = originalQueueStrategy
  })

  it('answers a translated 400 for a malformed schedule id without querying the database', async () => {
    const response = await GET(request('not-a-uuid'), { params: { id: 'not-a-uuid' } })
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.error).toBe('t:scheduler.error.invalid_id:Invalid schedule id')
    expect(body.error).not.toMatch(/invalid input syntax/i)
    expect(findOneMock).not.toHaveBeenCalled()
  })

  it.each([
    ['an RFC 4122 schedule id', '44444444-4444-4444-8444-444444444444'],
    ['a module-registered schedule id without RFC 4122 version/variant bits', 'a1b2c3d4-e5f6-a7b8-c9d0-e1f2a3b4c5d6'],
  ])('still looks up %s', async (_label, scheduleId) => {
    const response = await GET(request(scheduleId), { params: { id: scheduleId } })

    expect(response.status).toBe(404)
    expect(findOneMock).toHaveBeenCalledWith(expect.anything(), { id: scheduleId, deletedAt: null })
  })

  it('pages scoped durable history and keeps the total independent of the items returned', async () => {
    const scheduleId = '44444444-4444-4444-8444-444444444444'
    findOneMock.mockResolvedValue({ id: scheduleId, scopeType: 'organization', tenantId, organizationId })
    executeMock.mockResolvedValue([{ items: [], total: '11' }])
    const response = await GET(
      new NextRequest(`${request(scheduleId).url}?page=3&pageSize=10`),
      { params: { id: scheduleId } },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], total: 11, page: 3, pageSize: 10 })
    expect(executeMock).toHaveBeenCalledWith(expect.stringContaining('order by started_at desc, sort_id desc limit ? offset ?'), [
      scheduleId, 'organization', tenantId, organizationId,
      scheduleId, 'organization', tenantId, organizationId, '30 days', 10, 20,
    ])
  })

  it('returns a retryable failure when the history read fails', async () => {
    const scheduleId = '44444444-4444-4444-8444-444444444444'
    findOneMock.mockResolvedValue({ id: scheduleId, scopeType: 'organization', tenantId, organizationId })
    executeMock.mockRejectedValueOnce(new Error('database connection closed'))
    const response = await GET(request(scheduleId), { params: { id: scheduleId } })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 't:scheduler.error.fetch_executions_failed:Failed to fetch execution history' })
  })

  it('does not read history for an out-of-scope schedule', async () => {
    const scheduleId = '44444444-4444-4444-8444-444444444444'
    findOneMock.mockResolvedValue({ id: scheduleId, scopeType: 'organization', tenantId, organizationId: userId })
    expect((await GET(request(scheduleId), { params: { id: scheduleId } })).status).toBe(404)
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('serves PostgreSQL occurrence history without BullMQ when scheduler-execution is externally routed', async () => {
    const prevStrategy = process.env.QUEUE_STRATEGY
    const prevRoutes = process.env.QUEUE_ROUTES
    process.env.QUEUE_STRATEGY = 'npm:@open-mercato/enterprise-queue-kafka'
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: { 'scheduler-execution': { topic: 'sched.work', deadLetterTopic: 'sched.dlt' } },
    })

    const scheduleId = '44444444-4444-4444-8444-444444444444'
    const occId = '55555555-5555-4555-8555-555555555555'
    findOneMock.mockResolvedValueOnce({
      id: scheduleId,
      scopeType: 'organization',
      tenantId,
      organizationId,
    })
    executeMock.mockResolvedValueOnce([{ total: '1', items: [{
      id: occId,
      started_at: '2026-12-12T10:00:01.000Z',
      finished_at: '2026-12-12T10:00:02.000Z',
      outcome: null,
      legacy_completed: true,
      trigger_source: 'manual',
      triggered_by_user_id: userId,
      reason: null,
      queue_job_id: `occ-${occId}`,
      attempts_made: 1,
      has_started: true,
    }] }])

    try {
      const response = await GET(request(scheduleId), { params: { id: scheduleId } })
      const body = await response.json()

      expect(response.status).toBe(200)
      expect(body).toEqual({
        items: [
          {
            id: occId,
            scheduleId,
            startedAt: '2026-12-12T10:00:01.000Z',
            finishedAt: '2026-12-12T10:00:02.000Z',
            status: 'completed',
            outcome: null,
            reasonCode: null,
            triggerType: 'manual',
            triggeredByUserId: userId,
            errorMessage: null,
            errorStack: null,
            durationMs: 1000,
            queueJobId: `occ-${occId}`,
            queueName: 'scheduler-execution',
            attemptsMade: 1,
            result: null,
          },
        ],
        total: 1,
        page: 1,
        pageSize: 20,
      })
    } finally {
      if (prevStrategy === undefined) delete process.env.QUEUE_STRATEGY
      else process.env.QUEUE_STRATEGY = prevStrategy
      if (prevRoutes === undefined) delete process.env.QUEUE_ROUTES
      else process.env.QUEUE_ROUTES = prevRoutes
    }
  })
})
