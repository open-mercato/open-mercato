import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { ProgressService } from '../../../../progress/lib/progressService'
import {
  CUSTOMERS_DEALS_BULK_UPDATE_OWNER_QUEUE,
  getCustomersQueue,
} from '../../../lib/bulkDeals'
import {
  dealsBulkUpdateOwnerSchema as requestSchema,
  dealsBulkUpdateResponseSchema as responseSchema,
} from '../../../data/validators'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('customers')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['customers.deals.manage'] },
}

export const openApi = {
  tags: ['Customers'],
  summary: 'Bulk reassign deal owner',
  description:
    'Queues a background job that reassigns the listed deals to a new owner (or clears the owner when null).',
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
      mutationPayload: { ids: requestedIds, ownerUserId: parsed.data.ownerUserId },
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
    logger.error('progressService resolve failed', { component: 'deals.bulk-update-owner', err: resolveError })
    throw new Error(
      `progressService resolve failed: ${resolveError instanceof Error ? resolveError.message : String(resolveError)}`,
    )
  }

  let progressJob: Awaited<ReturnType<ProgressService['createJob']>>
  try {
    progressJob = await progressService.createJob(
      {
        jobType: 'customers.deals.bulk_update_owner',
        name: translate(
          'customers.deals.kanban.bulk.changeOwner.progress.name',
          'Reassign selected deals to a new owner',
        ),
        description: translate(
          'customers.deals.kanban.bulk.changeOwner.progress.description',
          '{count} deals queued for owner reassignment',
          { count: ids.length },
        ),
        totalCount: ids.length,
        cancellable: false,
        meta: {
          source: 'customers.deals.bulk-update-owner',
          ownerUserId: payload.ownerUserId,
        },
      },
      {
        tenantId: auth.tenantId,
        organizationId: auth.orgId,
        userId: auth.sub,
      },
    )
  } catch (createError) {
    logger.error('progressService.createJob failed', { component: 'deals.bulk-update-owner', err: createError })
    throw new Error(
      `progressService.createJob failed: ${createError instanceof Error ? createError.message : String(createError)}`,
    )
  }

  const queue = getCustomersQueue(CUSTOMERS_DEALS_BULK_UPDATE_OWNER_QUEUE)
  try {
    await queue.enqueue({
      progressJobId: progressJob.id,
      ids,
      ownerUserId: payload.ownerUserId,
      scope: {
        organizationId: auth.orgId,
        tenantId: auth.tenantId,
        userId: auth.sub,
      },
    })
  } catch (error) {
    // See bulk-update-stage route for rationale: without this guard the progress
    // job hangs in `pending` because the worker will never pick it up after a
    // failed enqueue, and the top-bar polls indefinitely.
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
        logger.warn('failed to mark progress job as failed', { component: 'deals.bulk-update-owner', err: failErr })
      })
    throw error
  }

  await guard.runAfterSuccess(ids.join(','))

  return NextResponse.json(
    responseSchema.parse({
      ok: true,
      progressJobId: progressJob.id,
      message: translate(
        'customers.deals.kanban.bulk.changeOwner.queued',
        'Bulk owner update started ({count} deals).',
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
    logger.error('route failed', { component: 'deals.bulk-update-owner', err: error })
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
