import { resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import { isExternalQueueSelected } from '@open-mercato/queue/driver-runtime'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { checkLiveInstallationSuperAdmin } from '@open-mercato/shared/lib/auth/installationSuperAdmin'
import { type AuthContext, getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/core'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { ScheduledJob } from '../../../../data/entities.js'
import { listPostgresScheduleExecutionsInEm } from '../../../../lib/postgresTriggerStore.js'
import { resolveScheduleAccess } from '../../../../lib/scheduleAccess.js'
import { listScheduleExecutions } from '../../../../lib/triggerProviderOps.js'
import { resolveSchedulerTriggerSelection } from '../../../../../../trigger-provider/runtime.js'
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
  context: { params: { id: string }; auth?: AuthContext }
) {
  const { translate } = await resolveTranslations()
  const auth = context.auth === undefined ? await getAuthFromRequest(req) : context.auth
  if (!auth?.sub) {
    return NextResponse.json({ error: translate('scheduler.error.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const scheduleId = context.params.id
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

    const externalExecution = isExternalQueueSelected('scheduler-execution')
    const queueStrategy = resolveQueueStrategySetting()
    let usesPostgresOccurrences = externalExecution
    if (!externalExecution && queueStrategy !== 'async') {
      try {
        const { providerId } = resolveSchedulerTriggerSelection()
        usesPostgresOccurrences = providerId === 'open-mercato/postgres'
          || providerId === '@open-mercato/scheduler-provider-postgres'
          || providerId === '@open-mercato/scheduler-trigger-postgres'
      } catch {
        usesPostgresOccurrences = false
      }
    }

    if (!usesPostgresOccurrences && queueStrategy !== 'async') {
      return NextResponse.json({
        error: translate('scheduler.error.async_strategy_required', 'Execution history requires QUEUE_STRATEGY=async'),
        message: translate('scheduler.error.async_strategy_hint', 'Please set QUEUE_STRATEGY=async to view execution history'),
        items: [],
      }, { status: 400 })
    }

<<<<<<< HEAD
    // Validate query params with Zod schema
    const queryResult = executionsQuerySchema.safeParse({
      pageSize: req.nextUrl.searchParams.get('pageSize') ?? undefined,
    })
    const limit = queryResult.success ? queryResult.data.pageSize : 20
=======
    const query = req.nextUrl.searchParams
    const pageSize = pageSizeSchema.catch(20).parse(query.get('pageSize') ?? undefined)
    const logsAvailable = !externalExecution && queueStrategy === 'async' && await checkLiveInstallationSuperAdmin(container, auth)
    if (!usesPostgresOccurrences && query.get('view') === 'queue') {
      const executions = await listScheduleExecutions({ scheduleId: schedule.id, limit: pageSize })
      const items = executions
        .filter((execution) => execution.scheduleId === schedule.id)
        .map((execution) => logsAvailable
          ? execution
          : { ...execution, errorMessage: null, errorStack: null, result: null })
      return NextResponse.json({ items, total: items.length, page: 1, pageSize, logsAvailable })
    }
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

    const jobsWithState = usesPostgresOccurrences
      ? await listPostgresScheduleExecutionsInEm(em, { scheduleId, limit })
      : await listScheduleExecutions({ scheduleId, limit })

<<<<<<< HEAD
    return NextResponse.json({
      items: jobsWithState,
      total: jobsWithState.length,
      page: 1,
      pageSize: limit,
    })
=======
    return NextResponse.json({ ...result, page, pageSize, logsAvailable })
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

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
<<<<<<< HEAD
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
=======
  page: pageSchema.describe('Page of durable history. Provider inspection always returns page 1.'),
  pageSize: pageSizeSchema,
  view: z.enum(['durable', 'queue']).optional().describe('Paginated durable history by default. Use queue for a legacy provider sample.'),
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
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
  logsAvailable: z.boolean(),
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
