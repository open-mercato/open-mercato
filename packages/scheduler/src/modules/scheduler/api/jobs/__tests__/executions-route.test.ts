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
    }
    delete process.env.QUEUE_ROUTES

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

      const successfulRun = await trigger.execute({ id: scheduleId }, context)
      expect(successfulRun.outcome).toBe('enqueued')
      const completedJob = await queue.getJob(successfulRun.queueJobId!)
      await expect(completedJob?.waitUntilFinished(queueEvents, 5000)).resolves.toEqual(result)

      const failedRun = await trigger.execute({ id: scheduleId }, context)
      expect(failedRun.outcome).toBe('enqueued')
      const failedJob = await queue.getJob(failedRun.queueJobId!)
      await expect(failedJob?.waitUntilFinished(queueEvents, 5000)).rejects.toThrow(failure)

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
      })
    } finally {
      if (prevStrategy === undefined) delete process.env.QUEUE_STRATEGY
      else process.env.QUEUE_STRATEGY = prevStrategy
      if (prevRoutes === undefined) delete process.env.QUEUE_ROUTES
      else process.env.QUEUE_ROUTES = prevRoutes
    }
  })
})
