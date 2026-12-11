import { resolveQueueRedisConnection, resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import { bullMQOptions } from '@open-mercato/queue/bullmqOptions'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/core'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { ScheduledJob } from '../../../../data/entities.js'
import { resolveScheduleAccess } from '../../../../lib/scheduleAccess.js'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('scheduler').child({ component: 'executions' })


export const metadata = {
  requireAuth: true,
  requireFeatures: ['scheduler.jobs.view'],
}

/**
 * GET /api/scheduler/jobs/[id]/executions
 * Fetch execution history for a schedule from BullMQ
 * 
 * Returns jobs from the scheduler-execution queue filtered by scheduleId.
 * This replaces the old /api/scheduler/runs endpoint that used the database table.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  const { translate } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return NextResponse.json({ error: translate('scheduler.error.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const scheduleId = params.id
  if (!scheduleIdSchema.safeParse(scheduleId).success) {
    return NextResponse.json({ error: translate('scheduler.error.invalid_id', 'Invalid schedule id') }, { status: 400 })
  }

  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em')

  try {
    // Load by id alone, then apply isolation to the loaded row. Folding the actor's
    // tenant/org into the lookup would make every system-scoped schedule unmatchable.
    const schedule = await em.findOne(ScheduledJob, { id: scheduleId, deletedAt: null })

    if (!schedule) {
      return NextResponse.json({ error: translate('scheduler.error.not_found', 'Schedule not found') }, { status: 404 })
    }

    const access = resolveScheduleAccess(schedule, auth)
    if (access === 'not_found') {
      return NextResponse.json({ error: translate('scheduler.error.not_found', 'Schedule not found') }, { status: 404 })
    }
    if (access === 'forbidden') {
      return NextResponse.json({ error: translate('scheduler.error.access_denied', 'Access denied') }, { status: 403 })
    }

    // Check if using async strategy
    const queueStrategy = resolveQueueStrategySetting()
    if (queueStrategy !== 'async') {
      return NextResponse.json({
        error: translate('scheduler.error.async_strategy_required', 'Execution history requires QUEUE_STRATEGY=async'),
        message: translate('scheduler.error.async_strategy_hint', 'Please set QUEUE_STRATEGY=async to view execution history'),
        items: [],
      }, { status: 400 })
    }

    // Fetch jobs from BullMQ scheduler-execution queue
    const { Queue } = await import('bullmq')
    const queue = new Queue('scheduler-execution', bullMQOptions({
      connection: resolveQueueRedisConnection(),
    }))

    try {
      // Validate query params with Zod schema
      const queryResult = executionsQuerySchema.safeParse({
        pageSize: req.nextUrl.searchParams.get('pageSize') ?? undefined,
      })
      const limit = queryResult.success ? queryResult.data.pageSize : 20

      const [completed, failed, active, waiting, delayed] = await Promise.all([
        queue.getCompleted(0, limit - 1),
        queue.getFailed(0, limit - 1),
        queue.getActive(0, limit - 1),
        queue.getWaiting(0, limit - 1),
        queue.getDelayed(0, limit - 1),
      ])

      // Combine all jobs and filter by scheduleId
      const allJobs = [...completed, ...failed, ...active, ...waiting, ...delayed]
      type BullJobData = { payload?: { scheduleId?: string; triggerType?: string; triggeredByUserId?: string }; scheduleId?: string; triggerType?: string; triggeredByUserId?: string }

      const filteredJobs = allJobs
        .filter(job => {
          const data = job.data as BullJobData | undefined
          return data?.payload?.scheduleId === scheduleId || data?.scheduleId === scheduleId
        })
        .slice(0, limit)

      // Get state for each job (parallel)
      const jobsWithState = await Promise.all(
        filteredJobs.map(async (job) => {
          const state = await job.getState()
          const data = job.data as BullJobData | undefined
          
          return {
            id: job.id,
            scheduleId: data?.payload?.scheduleId || data?.scheduleId,
            startedAt: job.processedOn ? new Date(job.processedOn).toISOString() : new Date(job.timestamp).toISOString(),
            finishedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
            status: state === 'completed' ? 'completed' : state === 'failed' ? 'failed' : state === 'active' ? 'running' : 'waiting',
            triggerType: data?.payload?.triggerType || data?.triggerType || 'scheduled',
            triggeredByUserId: data?.payload?.triggeredByUserId || data?.triggeredByUserId || null,
            errorMessage: job.failedReason || null,
            errorStack: job.stacktrace ? job.stacktrace.join('\n') : null,
            durationMs: (job.finishedOn && job.processedOn) ? (job.finishedOn - job.processedOn) : null,
            queueJobId: job.id,
            queueName: 'scheduler-execution',
            attemptsMade: job.attemptsMade,
            result: job.returnvalue,
          }
        })
      )

      // Sort by startedAt descending (most recent first)
      jobsWithState.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())

      return NextResponse.json({
        items: jobsWithState,
        total: jobsWithState.length,
        page: 1,
        pageSize: limit,
      })
    } finally {
      await queue.close()
    }

  } catch (error: unknown) {
    logger.error('Error fetching execution history', { err: error })
    try {
      getTelemetryRuntime()?.reportError(error, { module: 'scheduler', code: 'scheduler.fetch_executions_failed' })
    } catch (telemetryError) {
      logger.warn('Failed to report execution history error to telemetry', { err: telemetryError })
    }
    return NextResponse.json(
      { error: translate('scheduler.error.fetch_executions_failed', 'Failed to fetch execution history') },
      { status: 500 }
    )
  }
}

const scheduleIdSchema = z.guid()

// Query schemas
const executionsQuerySchema = z.object({
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

// Response schemas
const executionItemSchema = z.object({
  id: z.string(),
  scheduleId: z.guid(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  status: z.enum(['running', 'completed', 'failed', 'waiting']),
  triggerType: z.enum(['scheduled', 'manual']),
  triggeredByUserId: z.string().uuid().nullable(),
  errorMessage: z.string().nullable(),
  errorStack: z.string().nullable(),
  durationMs: z.number().nullable(),
  queueJobId: z.string(),
  queueName: z.string(),
  attemptsMade: z.number(),
  result: z.unknown().nullable(),
})

const executionsResponseSchema = z.object({
  items: z.array(executionItemSchema),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
})

const errorResponseSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
  items: z.array(z.any()).optional(),
})

// OpenAPI specification
export const openApi: OpenApiRouteDoc = {
  tag: 'Scheduler',
  summary: 'Get execution history',
  description: 'Fetches recent execution history for a scheduled job from BullMQ.',
  methods: {
    GET: {
      operationId: 'getScheduleExecutions',
      summary: 'Get execution history for a schedule',
      description: 'Fetch recent executions from BullMQ for a scheduled job. Requires QUEUE_STRATEGY=async.',
      query: executionsQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Execution history',
          schema: executionsResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid schedule id or local strategy not supported', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 403, description: 'Access denied', schema: errorResponseSchema },
        { status: 404, description: 'Schedule not found', schema: errorResponseSchema },
      ],
    },
  },
}
