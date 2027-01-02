import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getZodIssueTranslation } from '@open-mercato/shared/lib/i18n/translate'
import { enqueueBulkJob } from '../../../lib/enqueueBulkJob'
import { withRowCustomFields } from '../../../lib/bulkCreateCustomFields'
import {
  CATALOG_BULK_PROGRESS_UNAVAILABLE_STATUS,
  resolveCatalogProgressService,
  resolveCatalogProgressUnavailableMessage,
} from '../../../lib/bulkProgress'
import { productsBulkCreateSchema } from '../../../data/validators'
import { DEFAULT_CHECKPOINT_INTERVAL } from '../../../lib/bulkCreateCheckpoint'
import { runBulkCreateMutationGuards } from '../../../lib/bulkCreateMutationGuards'
import {
  CATALOG_PRODUCT_BULK_CREATE_JOB_TYPE,
  CATALOG_PRODUCT_BULK_CREATE_QUEUE,
  getCatalogQueue,
} from '../../../lib/bulkCreateProducts'

const MAX_REPORTED_ISSUES = 20

const responseSchema = z.object({
  ok: z.boolean(),
  progressJobId: z.string().uuid().nullable(),
  message: z.string(),
  // Additive: existing consumers that only read `ok`/`progressJobId`/`message` are unaffected.
  // A batch of up to several thousand structurally rich rows is impossible to debug from a bare
  // "Invalid payload", so the first failing paths are reported back.
  errors: z
    .array(z.object({ path: z.string(), message: z.string() }))
    .optional(),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['catalog.products.manage'] },
}

export const openApi = {
  tags: ['Catalog'],
  summary: 'Start bulk creating catalog products',
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: null,
      message: 'Unauthorized',
    }), { status: 401 })
  }

  const body = await readJsonSafe(req)
  const parsed = productsBulkCreateSchema.safeParse(body)
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: null,
      message: 'Invalid payload',
      errors: parsed.error.issues.slice(0, MAX_REPORTED_ISSUES).map((issue) => {
        const translation = getZodIssueTranslation(issue as { message: string; params?: Record<string, unknown> })
        return {
          path: issue.path.join('.'),
          message: translation ? translate(translation.key, translation.fallback) : issue.message,
        }
      }),
    }), { status: 400 })
  }

  const items = withRowCustomFields(parsed.data.items, body)
  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  if (scope.selectionRejected) {
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: null,
      message: 'Your selected organization is no longer available. Please re-select an organization and try again.',
    }), { status: 422 })
  }
  const organizationId = scope.selectedId
  if (!organizationId) {
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: null,
      message: 'Organization context is required',
    }), { status: 400 })
  }

  const progressService = resolveCatalogProgressService(container)
  if (!progressService) {
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: null,
      message: await resolveCatalogProgressUnavailableMessage(),
    }), { status: CATALOG_BULK_PROGRESS_UNAVAILABLE_STATUS })
  }

  const guardDecision = await runBulkCreateMutationGuards({
    container,
    auth,
    request: req,
    tenantId: auth.tenantId,
    organizationId,
    userId: auth.sub ?? '',
    resourceKind: 'catalog.product',
    itemCount: items.length,
  })
  if (!guardDecision.ok) {
    return NextResponse.json(guardDecision.body, { status: guardDecision.status })
  }

  const progressJob = await progressService.createJob(
    {
      jobType: 'catalog.products.bulk_create',
      name: 'Bulk create products',
      description: `${items.length} catalog products queued for creation`,
      totalCount: items.length,
      cancellable: true,
      meta: {
        source: 'catalog.bulk-create',
        checkpointInterval: DEFAULT_CHECKPOINT_INTERVAL,
        lastCompletedRowIndex: -1,
      },
    },
    {
      tenantId: auth.tenantId,
      organizationId,
      userId: auth.sub,
    },
  )

  const { translate } = await resolveTranslations()
  const enqueueResult = await enqueueBulkJob({
    queueName: CATALOG_PRODUCT_BULK_CREATE_QUEUE,
    jobType: CATALOG_PRODUCT_BULK_CREATE_JOB_TYPE,
    getQueue: getCatalogQueue,
    payload: {
      progressJobId: progressJob.id,
      items,
      scope: {
        organizationId,
        tenantId: auth.tenantId,
        userId: auth.sub,
      },
    },
    progressService,
    progressContext: { tenantId: auth.tenantId, organizationId, userId: auth.sub },
    failureMessage: translate('catalog.bulk.errors.enqueueFailed', 'The bulk operation could not be queued'),
    uncertainFailureMessage: translate(
      'catalog.bulk.errors.enqueueOutcomeUncertain',
      'Could not confirm the bulk operation was queued in time. It will not run — please try again.',
    ),
  })
  if (!enqueueResult.ok) {
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: progressJob.id,
      message: enqueueResult.message,
    }), { status: 500 })
  }

  return NextResponse.json(responseSchema.parse({
    ok: true,
    progressJobId: progressJob.id,
    message: 'Bulk create started.',
  }), { status: 202 })
}
