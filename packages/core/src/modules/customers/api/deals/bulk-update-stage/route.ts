import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { ProgressService } from '../../../../progress/lib/progressService'
import {
  CUSTOMERS_DEALS_BULK_UPDATE_STAGE_QUEUE,
  getCustomersQueue,
} from '../../../lib/bulkDeals'
import {
  dealsBulkUpdateStageSchema as requestSchema,
  dealsBulkUpdateResponseSchema as responseSchema,
} from '../../../data/validators'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('customers')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['customers.deals.manage'] },
}

export const openApi = {
  tags: ['Customers'],
  summary: 'Bulk update deal pipeline stage',
  description:
    'Queues a background job that moves the listed deals to the same pipeline stage. Returns a progress job id to poll for completion.',
}

async function postImpl(req: Request, translate: TranslateWithFallbackFn): Promise<NextResponse> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json(
      responseSchema.parse({
        ok: false,
        progressJobId: null,
        message: translate('customers.errors.unauthorized', 'Unauthorized'),
      }),
      { status: 401 },
    )
  }

  const parsed = requestSchema.safeParse(await readJsonSafe(req))
  if (!parsed.success) {
    return NextResponse.json(
      responseSchema.parse({
        ok: false,
        progressJobId: null,
        message: translate('customers.errors.invalid_payload', 'Invalid payload'),
      }),
      { status: 400 },
    )
  }

  const requestedIds = Array.from(new Set(parsed.data.ids))
  const container = await createRequestContainer()
  const guard = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId: auth.tenantId, organizationId: auth.orgId, userId: auth.sub },
    input: {
      resourceKind: 'customers.deal',
      resourceId: requestedIds.join(','),
      operation: 'custom',
      mutationPayload: { ids: requestedIds, pipelineStageId: parsed.data.pipelineStageId },
    },
    legacyOperation: 'custom',
  })
  if (!guard.ok) {
    return NextResponse.json(guard.errorBody, { status: guard.errorStatus })
  }

  const payload = requestSchema.parse(guard.modifiedPayload ?? parsed.data)
  const ids = Array.from(new Set(payload.ids))

  let progressService: ProgressService
  try {
    progressService = container.resolve('progressService') as ProgressService
  } catch (resolveError) {
    logger.error('progressService resolve failed', { component: 'deals.bulk-update-stage', err: resolveError })
    throw new Error(
      `progressService resolve failed: ${resolveError instanceof Error ? resolveError.message : String(resolveError)}`,
    )
  }

  let progressJob: Awaited<ReturnType<ProgressService['createJob']>>
  try {
    progressJob = await progressService.createJob(
      {
        jobType: 'customers.deals.bulk_update_stage',
        name: translate(
          'customers.deals.kanban.bulk.changeStage.progress.name',
          'Move selected deals to a new stage',
        ),
        description: translate(
          'customers.deals.kanban.bulk.changeStage.progress.description',
          '{count} deals queued for stage update',
          { count: ids.length },
        ),
        totalCount: ids.length,
        cancellable: false,
        meta: {
          source: 'customers.deals.bulk-update-stage',
          pipelineStageId: payload.pipelineStageId,
        },
      },
      {
        tenantId: auth.tenantId,
        organizationId: auth.orgId,
        userId: auth.sub,
      },
    )
  } catch (createError) {
    logger.error('progressService.createJob failed', { component: 'deals.bulk-update-stage', err: createError })
    throw new Error(
      `progressService.createJob failed: ${createError instanceof Error ? createError.message : String(createError)}`,
    )
  }

  const queue = getCustomersQueue(CUSTOMERS_DEALS_BULK_UPDATE_STAGE_QUEUE)
  try {
    await queue.enqueue({
      progressJobId: progressJob.id,
      ids,
      pipelineStageId: payload.pipelineStageId,
      scope: {
        organizationId: auth.orgId,
        tenantId: auth.tenantId,
        userId: auth.sub,
      },
    })
  } catch (error) {
    // Without this guard the progress row sits in `pending` forever — the worker
    // never picks the job up, and the top-bar polls a job that will never finish.
    // Mark it failed so the operator gets a deterministic UX (a failure toast +
    // ability to retry) instead of an invisible stuck job.
    await progressService
      .failJob(
        progressJob.id,
        {
          errorMessage:
            error instanceof Error
              ? error.message
              : translate('customers.errors.bulk_enqueue_failed', 'Failed to enqueue bulk job'),
        },
        {
          tenantId: auth.tenantId,
          organizationId: auth.orgId,
          userId: auth.sub,
        },
      )
      .catch((failErr) => {
        logger.warn('failed to mark progress job as failed', { component: 'deals.bulk-update-stage', err: failErr })
      })
    throw error
  }

  await guard.runAfterSuccess(ids.join(','))

  return NextResponse.json(
    responseSchema.parse({
      ok: true,
      progressJobId: progressJob.id,
      message: translate(
        'customers.deals.kanban.bulk.changeStage.queued',
        'Bulk stage update started ({count} deals).',
        { count: ids.length },
      ),
    }),
    { status: 202 },
  )
}

export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    return await postImpl(req, translate)
  } catch (error) {
    logger.error('route failed', { component: 'deals.bulk-update-stage', err: error })
    return NextResponse.json(
      responseSchema.parse({
        ok: false,
        progressJobId: null,
        message: translate('customers.errors.bulk_enqueue_failed', 'Failed to enqueue bulk job'),
      }),
      { status: 500 },
    )
  }
}
