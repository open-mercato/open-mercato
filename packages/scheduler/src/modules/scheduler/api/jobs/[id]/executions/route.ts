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
import { listScheduleExecutionHistory } from '../../../../lib/executionHistory.js'
import { resolveScheduleAccess, resolveScheduleRequestScope } from '../../../../lib/scheduleAccess.js'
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
    const { auth: scopedAuth, organizationScope } = await resolveScheduleRequestScope({
      container,
      auth,
      request: req,
    })

    // Load by id alone, then apply isolation to the loaded row. Folding the actor's
    // tenant/org into the lookup would make every system-scoped schedule unmatchable.
    const schedule = await em.findOne(ScheduledJob, { id: scheduleId, deletedAt: null })

    if (!schedule) {
      return NextResponse.json({ error: translate('scheduler.error.not_found', 'Schedule not found') }, { status: 404 })
    }

    const access = resolveScheduleAccess(schedule, scopedAuth, organizationScope)
    if (access === 'not_found') {
      return NextResponse.json({ error: translate('scheduler.error.not_found', 'Schedule not found') }, { status: 404 })
    }
    if (access === 'forbidden') {
      return NextResponse.json({ error: translate('scheduler.error.access_denied', 'Access denied') }, { status: 403 })
    }

    const externalExecution = isExternalQueueSelected('scheduler-execution')
    const queueStrategy = resolveQueueStrategySetting()
    let usesPostgresOccurrences = externalExecution
    if (!externalExecution) {
      try {
        const { providerId } = resolveSchedulerTriggerSelection()
        usesPostgresOccurrences = providerId === 'open-mercato/postgres'
          || providerId === '@open-mercato/scheduler-provider-postgres'
      } catch {
        usesPostgresOccurrences = false
      }
    }

    if (!usesPostgresOccurrences && queueStrategy !== 'async') {
      return NextResponse.json({
        error: translate('scheduler.error.async_strategy_required', 'Execution history requires QUEUE_STRATEGY=async'),
        message: translate('scheduler.error.async_strategy_hint', 'Please set QUEUE_STRATEGY=async to view execution history'),
        items: [],
        code: 'history_unavailable_for_strategy',
      }, { status: 400 })
    }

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

    const page = pageSchema.catch(1).parse(query.get('page') ?? undefined)
    const result = await listScheduleExecutionHistory(em, schedule, page, pageSize)

    return NextResponse.json({ ...result, page, pageSize, logsAvailable })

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

const pageSchema = z.coerce.number().int().min(1).max(2_147_483_647).default(1)
const pageSizeSchema = z.coerce.number().int().min(1).max(100).default(20)
const executionsQuerySchema = z.object({
  page: pageSchema.describe('Page of durable history. Provider inspection always returns page 1.'),
  pageSize: pageSizeSchema,
  view: z.enum(['durable', 'queue']).optional().describe('Paginated durable history by default. Use queue for a legacy provider sample.'),
})

// Response schemas
const executionItemSchema = z.object({
  id: z.string(),
  scheduleId: z.guid(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  status: z.enum(['running', 'completed', 'failed', 'waiting']),
  outcome: z.enum(['completed', 'dispatched', 'failed', 'skipped', 'attention_required']).nullable().optional(),
  reasonCode: z.string().nullable().optional(),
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
  items: z.array(z.unknown()).optional(),
  code: z.string().optional(),
})

// OpenAPI specification
export const openApi: OpenApiRouteDoc = {
  tag: 'Scheduler',
  summary: 'Get execution history',
  description: 'Fetches execution history for a scheduled job.',
  methods: {
    GET: {
      operationId: 'getScheduleExecutions',
      summary: 'Get execution history for a schedule',
      description: 'Use view=durable for paginated scheduler history and its total. Async queues return the legacy BullMQ or trigger-provider sample by default. PostgreSQL occurrence and external execution routes serve durable history by default.',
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
        { status: 500, description: 'Execution history is unavailable', schema: errorResponseSchema },
      ],
    },
  },
}
