import { randomUUID } from 'node:crypto'
import { Queue, QueueEvents, UnrecoverableError, Worker } from 'bullmq'
import { NextRequest } from 'next/server'
import { bullMQOptions } from '@open-mercato/queue/bullmqOptions'
import { resolveQueueRedisConnection } from '@open-mercato/queue/factory'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { TriggerScheduleResult } from '../../../commands/trigger'
import '../../../commands/trigger'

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
  beforeEach(() => {
    jest.clearAllMocks()
    findOneMock.mockImplementation(async (_entity: unknown, where: { id: string }) => {
      if (!guidPattern.test(where.id)) {
        throw new Error(`invalid input syntax for type uuid: "${where.id}"`)
      }
      return null
    })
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

<<<<<<< HEAD
  const redisUrl = process.env.QUEUE_TEST_REDIS_URL
  const itWithRedis = redisUrl ? it : it.skip
  itWithRedis('preserves completed and failed manual triggers with PostgreSQL timing and BullMQ execution', async () => {
    const previousEnv = process.env
    process.env = {
      ...previousEnv,
      QUEUE_REDIS_URL: redisUrl,
      REDIS_KEY_PREFIX: `scheduler-executions-${randomUUID()}`,
      QUEUE_STRATEGY: 'async',
      OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/postgres',
=======
  it('pages scoped durable history and keeps the total independent of the items returned', async () => {
    findOneMock.mockResolvedValue({ id: scheduleId, scopeType: 'organization', tenantId, organizationId })
    executeMock.mockResolvedValue([{ items: [], total: '11' }])
    const response = await GET(
      request(scheduleId, '?view=durable&page=3&pageSize=10'),
      { params: { id: scheduleId } },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], total: 11, page: 3, pageSize: 10, logsAvailable: false })
    expect(executeMock).toHaveBeenCalledWith(expect.stringContaining('order by started_at desc, sort_id desc limit ? offset ?'), [
      scheduleId, 'organization', tenantId, organizationId,
      scheduleId, 'organization', tenantId, organizationId, '30 days', 10, 20,
    ])
    expect(mockGetActiveProvider).not.toHaveBeenCalled()
    expect(mockGetFailed).not.toHaveBeenCalled()
  })

  it.each(['open-mercato/postgres', 'open-mercato/bullmq'])('uses durable history by default for %s timing with an async execution queue', async (providerId) => {
    mockResolveSelection.mockReturnValue({ providerId })
    findOneMock.mockResolvedValue({ id: scheduleId, scopeType: 'organization', tenantId, organizationId })
    executeMock.mockResolvedValue([{ items: [], total: '12' }])

    const response = await GET(request(scheduleId, '?page=2&pageSize=10'), { params: { id: scheduleId } })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], total: 12, page: 2, pageSize: 10, logsAvailable: false })
    expect(mockGetActiveProvider).not.toHaveBeenCalled()
    expect(mockGetFailed).not.toHaveBeenCalled()
  })

  it('offers explicit provider samples without disclosing raw failures to viewers', async () => {
    findOneMock.mockResolvedValue({ id: scheduleId, scopeType: 'organization', tenantId, organizationId })
    const timestamp = Date.parse('2026-12-11T10:00:00Z')
    const failedState = jest.fn(async () => 'failed')
    const scrubbedState = jest.fn(async () => 'completed')
    mockGetCompleted.mockResolvedValue([{
      id: `repeat:schedule-${scheduleId}:${timestamp}`,
      data: {},
      timestamp,
      getState: scrubbedState,
    }])
    mockGetFailed.mockResolvedValue([
      {
        id: 'legacy-failure',
        data: { payload: { scheduleId, triggerType: 'manual', triggeredByUserId: userId } },
        processedOn: timestamp + 500,
        finishedOn: timestamp + 1000,
        getState: failedState,
        failedReason: 'Previous failed execution',
        stacktrace: ['Failure stack'],
        attemptsMade: 2,
      },
      { id: 'another-schedule', data: { scheduleId: tenantId }, getState: failedState },
    ])
    mockGetActive.mockResolvedValue([{
      id: 'legacy-active',
      data: { scheduleId },
      processedOn: timestamp + 2000,
      getState: async () => 'active',
    }])
    mockGetWaiting.mockResolvedValue([{
      id: 'legacy-waiting',
      data: { scheduleId },
      timestamp: timestamp + 3000,
      getState: async () => 'waiting',
    }])

    const response = await GET(request(scheduleId, '?view=queue&page=2&pageSize=10'), { params: { id: scheduleId } })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      items: [
        expect.objectContaining({ id: 'legacy-waiting', scheduleId, status: 'waiting', finishedAt: null, result: null }),
        expect.objectContaining({ id: 'legacy-active', scheduleId, status: 'running', finishedAt: null, result: null }),
        expect.objectContaining({
          id: 'legacy-failure', scheduleId, status: 'failed', triggerType: 'manual', triggeredByUserId: userId,
          errorMessage: null, errorStack: null, durationMs: 500, attemptsMade: 2,
        }),
      ],
      total: 3,
      page: 1,
      pageSize: 10,
      logsAvailable: false,
    })
    expect(mockGetFailed).toHaveBeenCalledWith(0, 99)
    expect(failedState).toHaveBeenCalledTimes(1)
    expect(scrubbedState).not.toHaveBeenCalled()
    expect(mockClose).toHaveBeenCalledTimes(1)
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('keeps the existing trigger-provider hook and its execution DTO', async () => {
    findOneMock.mockResolvedValue({ id: scheduleId, scopeType: 'organization', tenantId, organizationId })
    const providerItem = {
      id: 'provider-record',
      scheduleId,
      startedAt: '2026-12-11T10:00:00.000Z',
      finishedAt: '2026-12-11T10:00:01.000Z',
      status: 'completed',
      triggerType: 'scheduled',
      triggeredByUserId: null,
      errorMessage: null,
      errorStack: null,
      durationMs: 1000,
      queueJobId: 'provider-job',
      queueName: 'provider-queue',
      attemptsMade: 1,
      result: { reference: 'provider-result' },
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    }
    delete process.env.QUEUE_ROUTES

<<<<<<< HEAD
    const options = bullMQOptions({ connection: resolveQueueRedisConnection() })
    const queueName = 'scheduler-execution'
    const queue = new Queue(queueName, options)
    const queueEvents = new QueueEvents(queueName, options)
    const scheduleId = randomUUID()
    const schedule = { id: scheduleId, scopeType: 'organization', tenantId, organizationId, targetType: 'queue' }
    findOneMock.mockResolvedValue(schedule)
    const result = { handled: true }
    const failure = 'Scheduler test worker failed'
    const handleExecution = jest.fn()
      .mockResolvedValueOnce(result)
      .mockRejectedValueOnce(new UnrecoverableError(failure))
    const worker = new Worker(queueName, handleExecution, options)

    try {
      await queueEvents.waitUntilReady()
      const trigger = commandRegistry.get<{ id: string }, TriggerScheduleResult>('scheduler.jobs.trigger')
      if (!trigger) throw new Error('[internal] Scheduler trigger command was not registered')
      const context = {
        auth: { sub: userId, tenantId, orgId: organizationId },
        container: { resolve: () => ({ findOne: findOneMock }) },
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: [organizationId],
      } as CommandRuntimeContext
=======
    const response = await GET(request(scheduleId, '?view=queue&pageSize=7'), { params: { id: scheduleId } })

    expect(response.status).toBe(200)
    expect(mockListExecutions).toHaveBeenCalledWith({ scheduleId, limit: 7 })
    expect(await response.json()).toEqual({ items: [{ ...providerItem, result: null }], total: 1, page: 1, pageSize: 7, logsAvailable: false })
    expect(executeMock).not.toHaveBeenCalled()
    expect(mockGetFailed).not.toHaveBeenCalled()
  })
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

      const successfulRun = await trigger.execute({ id: scheduleId }, context)
      expect(successfulRun.outcome).toBe('enqueued')
      const completedJob = await queue.getJob(successfulRun.queueJobId!)
      await expect(completedJob?.waitUntilFinished(queueEvents, 5000)).resolves.toEqual(result)

      const failedRun = await trigger.execute({ id: scheduleId }, context)
      expect(failedRun.outcome).toBe('enqueued')
      const failedJob = await queue.getJob(failedRun.queueJobId!)
      await expect(failedJob?.waitUntilFinished(queueEvents, 5000)).rejects.toThrow(failure)

<<<<<<< HEAD
      const response = await GET(request(scheduleId), { params: { id: scheduleId } })
      expect(response.status).toBe(200)
      expect((await response.json()).items).toEqual(expect.arrayContaining([
        expect.objectContaining({
          queueJobId: successfulRun.queueJobId,
          status: 'completed',
          triggerType: 'manual',
          triggeredByUserId: userId,
          result,
        }),
        expect.objectContaining({
          queueJobId: failedRun.queueJobId,
          status: 'failed',
          triggerType: 'manual',
          triggeredByUserId: userId,
          errorMessage: failure,
          errorStack: expect.stringContaining(failure),
        }),
      ]))
      expect(executeMock).not.toHaveBeenCalled()
    } finally {
      try {
        await Promise.allSettled([worker.close(), queueEvents.close()])
        await queue.obliterate({ force: true })
      } finally {
        process.env = previousEnv
        await queue.close()
      }
    }
  }, 20_000)
=======
  it('allows reading execution history for a non-home organization included in the resolved scope', async () => {
    mockResolveScopeForRequest.mockResolvedValueOnce({
      tenantId,
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId],
      allowedIds: [organizationId, secondaryOrganizationId],
    })
    findOneMock.mockResolvedValue({
      id: scheduleId,
      scopeType: 'organization',
      tenantId,
      organizationId: secondaryOrganizationId,
    })
    executeMock.mockResolvedValue([{ items: [], total: '2' }])

    const response = await GET(request(scheduleId, '?view=durable'), { params: { id: scheduleId } })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], total: 2, page: 1, pageSize: 20, logsAvailable: false })
    expect(mockResolveScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({
      auth: { sub: userId, tenantId, orgId: organizationId },
    }))
  })

  it('allows reading execution history under an unrestricted All organizations scope', async () => {
    mockResolveScopeForRequest.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    findOneMock.mockResolvedValue({
      id: scheduleId,
      scopeType: 'organization',
      tenantId,
      organizationId: secondaryOrganizationId,
    })
    executeMock.mockResolvedValue([{ items: [], total: '1' }])

    const response = await GET(request(scheduleId, '?view=durable'), { params: { id: scheduleId } })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], total: 1, page: 1, pageSize: 20, logsAvailable: false })
  })

  it('returns 404 when resolved organization scope is explicitly empty', async () => {
    mockResolveScopeForRequest.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })
    findOneMock.mockResolvedValue({ id: scheduleId, scopeType: 'organization', tenantId, organizationId })

    const response = await GET(request(scheduleId, '?view=durable'), { params: { id: scheduleId } })

    expect(response.status).toBe(404)
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('fails closed with 500 when organizationScopeService rejects', async () => {
    mockResolveScopeForRequest.mockRejectedValueOnce(new Error('scope service unavailable'))
    findOneMock.mockResolvedValue({ id: scheduleId, scopeType: 'organization', tenantId, organizationId })

    const response = await GET(request(scheduleId, '?view=durable'), { params: { id: scheduleId } })

    expect(response.status).toBe(500)
    expect(executeMock).not.toHaveBeenCalled()
  })
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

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
    executeMock.mockResolvedValueOnce([
      {
        id: occId,
        scheduled_job_id: scheduleId,
        scheduled_at: new Date('2026-12-12T10:00:00.000Z'),
        claimed_at: new Date('2026-12-12T10:00:01.000Z'),
        settled_at: new Date('2026-12-12T10:00:02.000Z'),
        delivery_state: 'accepted',
        execution_state: 'completed',
        trigger_source: 'manual',
        triggered_by_user_id: userId,
        attention_reason: null,
        queue_job_id: `occ-${occId}`,
        attempt_count: 1,
        created_at: new Date('2026-12-12T10:00:00.000Z'),
      },
    ])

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
        logsAvailable: false,
      })
    } finally {
      if (prevStrategy === undefined) delete process.env.QUEUE_STRATEGY
      else process.env.QUEUE_STRATEGY = prevStrategy
      if (prevRoutes === undefined) delete process.env.QUEUE_ROUTES
      else process.env.QUEUE_ROUTES = prevRoutes
    }
  })
})
