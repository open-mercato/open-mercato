import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { enqueueBulkJob } from '../../lib/enqueueBulkJob'
import {
  CATALOG_BULK_PROGRESS_UNAVAILABLE_STATUS,
  resolveCatalogProgressService,
  resolveCatalogProgressUnavailableMessage,
} from '../../lib/bulkProgress'
import {
  CATALOG_PRODUCT_BULK_DELETE_QUEUE,
  getCatalogQueue,
} from '../../lib/bulkDelete'

const requestSchema = z.object({
  confirm: z.literal(true),
  ids: z.array(z.string().uuid()).min(1).max(10000),
  scope: z.enum(['selected', 'filtered']),
})

const responseSchema = z.object({
  ok: z.boolean(),
  progressJobId: z.string().uuid().nullable(),
  message: z.string(),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['catalog.products.manage'] },
}

export const openApi = {
  tags: ['Catalog'],
  summary: 'Start bulk deleting catalog products',
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: null,
      message: 'Unauthorized',
    }), { status: 401 })
  }

  const parsed = requestSchema.safeParse(await readJsonSafe(req))
  if (!parsed.success) {
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: null,
      message: 'Invalid payload',
    }), { status: 400 })
  }

  const ids = Array.from(new Set(parsed.data.ids))
  const container = await createRequestContainer()
  const progressService = resolveCatalogProgressService(container)
  if (!progressService) {
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: null,
      message: await resolveCatalogProgressUnavailableMessage(),
    }), { status: CATALOG_BULK_PROGRESS_UNAVAILABLE_STATUS })
  }
  const orgScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  if (orgScope?.selectionRejected) {
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: null,
      message: 'Your selected organization is no longer available. Please re-select an organization and try again.',
    }), { status: 422 })
  }
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(responseSchema.parse({
      ok: false,
      progressJobId: null,
      message: translate('api.errors.unauthorized', 'Unauthorized'),
    }), { status: 401 })
  }

  const progressJob = await progressService.createJob(
    {
      jobType: 'catalog.products.bulk_delete',
      name: parsed.data.scope === 'filtered'
        ? 'Delete filtered products'
        : 'Delete selected products',
      description: `${ids.length} catalog products queued for deletion`,
      totalCount: ids.length,
      cancellable: false,
      meta: {
        source: 'catalog.bulk-delete',
        scope: parsed.data.scope,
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
    queueName: CATALOG_PRODUCT_BULK_DELETE_QUEUE,
    getQueue: getCatalogQueue,
    payload: {
      progressJobId: progressJob.id,
      ids,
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
    message: 'Bulk delete started.',
  }), { status: 202 })
}
