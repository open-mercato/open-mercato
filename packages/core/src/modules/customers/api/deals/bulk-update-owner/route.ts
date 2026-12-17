import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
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

  let payload = {
    ids: Array.from(new Set(parsed.data.ids)),
    ownerUserId: parsed.data.ownerUserId,
  }
  const container = await createRequestContainer()

<<<<<<< HEAD
  // Mutation-guard contract for custom write routes — see comment on bulk-update-stage
  // route for full rationale. Per-record locks are enforced inside the worker (per id).
  // The guard at the bulk-entry point is best-effort: failures (e.g. a guard that
  // expects a single-record id, or transient lock-table errors) must NOT take the whole
  // bulk enqueue down — swallow so the bulk job still gets queued.
  let guardResult: Awaited<ReturnType<typeof validateCrudMutationGuard>> = null
  try {
    guardResult = await validateCrudMutationGuard(container, {
      tenantId: auth.tenantId,
      organizationId: auth.orgId,
      userId: auth.sub,
      resourceKind: 'customers.deal',
      resourceId: ids.join(','),
      operation: 'custom',
      requestMethod: req.method,
      requestHeaders: req.headers,
      mutationPayload: { ids, ownerUserId: parsed.data.ownerUserId },
=======
  const tenantId = auth.tenantId
  const sameIdSet = (left: string[], right: string[]) =>
    left.length === right.length && left.every((id) => right.includes(id))
  const validate = (currentPayload: typeof payload) =>
    runRouteMutationGuards({
      container,
      req,
      auth: { tenantId, organizationId, userId: auth.sub },
      input: {
        resourceKind: 'customers.deal',
        resourceId: currentPayload.ids.join(','),
        operation: 'update',
        mutationPayload: currentPayload,
      },
      legacyOperation: 'custom',
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
    })

  let guard = await validate(payload)
  for (let pass = 1; guard.ok && guard.modifiedPayload; pass++) {
    const rewritten = requestSchema.safeParse({ ...payload, ...guard.modifiedPayload })
    if (!rewritten.success) {
      return NextResponse.json(
        responseSchema.parse({
          ok: false,
          progressJobId: null,
          message: translate('customers.errors.invalid_payload', 'Invalid payload'),
        }),
        { status: 400 },
      )
    }
    const nextPayload = {
      ids: Array.from(new Set(rewritten.data.ids)),
      ownerUserId: rewritten.data.ownerUserId,
    }
    const idsChanged = !sameIdSet(payload.ids, nextPayload.ids)
    payload = nextPayload
    if (!idsChanged) break
    if (pass === 2) {
      return NextResponse.json(
        responseSchema.parse({
          ok: false,
          progressJobId: null,
          message: translate(
            'customers.errors.bulk_guard_target_changed',
            'Bulk deal targets changed during guard validation; retry the request.',
          ),
        }),
        { status: 409 },
      )
    }
    guard = await validate(payload)
  }
  if (!guard.ok) {
    return NextResponse.json(guard.errorBody, { status: guard.errorStatus })
  }
  const ids = payload.ids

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
<<<<<<< HEAD
    })
=======
    }, resolveRouteAccessSubject({
      request: req,
      auth,
      requiredFeatures: metadata.POST.requireFeatures,
      effectiveOrganizationId: organizationId,
    })))
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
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

<<<<<<< HEAD
  // After-success half of the mutation-guard contract — see bulk-update-stage route.
  if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
    await runCrudMutationGuardAfterSuccess(container, {
      tenantId: auth.tenantId,
      organizationId: auth.orgId,
      userId: auth.sub,
      resourceKind: 'customers.deal',
      resourceId: ids.join(','),
      operation: 'custom',
      requestMethod: req.method,
      requestHeaders: req.headers,
      metadata: guardResult.metadata ?? null,
    })
  }
=======
  await guard.runAfterSuccess(ids.join(','))
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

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

// Outer wrapper: every uncaught error becomes a controlled JSON 500 instead of
// Next.js's default HTML error page. See bulk-update-stage for the same rationale.
export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    return await postImpl(req, translate)
  } catch (error) {
    logger.error('route failed', { component: 'deals.bulk-update-owner', err: error })
    return toRouteErrorResponse(error, {
      request: req,
      module: 'customers',
      code: 'customers.bulk_update_owner_failed',
      translate,
      body: () => responseSchema.parse({
        ok: false,
        progressJobId: null,
        message: translate('customers.errors.bulk_enqueue_failed', 'Failed to enqueue bulk job'),
      }),
    })
  }
}
