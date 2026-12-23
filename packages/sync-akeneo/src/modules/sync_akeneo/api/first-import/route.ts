import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { ProgressJob } from '@open-mercato/core/modules/progress/data/entities'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import type { IntegrationStateService } from '@open-mercato/core/modules/integrations/lib/state-service'
import { getSyncQueue } from '@open-mercato/core/modules/data_sync/lib/queue'
import type { SyncRunService } from '@open-mercato/core/modules/data_sync/lib/sync-run-service'
import {
  AKENEO_FIRST_IMPORT_QUEUE,
  getAkeneoFirstImportStatus,
} from '../../lib/first-import'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['data_sync.configure'] },
  POST: { requireAuth: true, requireFeatures: ['data_sync.run'] },
}

export const openApi = {
  GET: {
    tags: ['Akeneo'],
    summary: 'Get the current Akeneo first-import sequence status',
  },
  POST: {
    tags: ['Akeneo'],
    summary: 'Start the first full Akeneo import sequence',
  },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  let organizationId: string | null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status, headers: error.headers })
    }
    throw error
  }
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const syncRunService = container.resolve('dataSyncRunService') as SyncRunService
  const scope = {
    organizationId,
    tenantId: auth.tenantId,
  }
  const status = await getAkeneoFirstImportStatus({
    container,
    scope,
  })
  const completedProductRuns = await syncRunService.listRuns(
    {
      integrationId: 'sync_akeneo',
      entityType: 'products',
      direction: 'import',
      status: 'completed',
      page: 1,
      pageSize: 1,
    },
    scope,
  )

  return NextResponse.json({
    ok: true,
    sequence: status,
    hasCompletedProductImport: completedProductRuns.total > 0,
  })
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  let organizationId: string | null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status, headers: error.headers })
    }
    throw error
  }
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const scope = {
    organizationId,
    tenantId: auth.tenantId,
    userId: auth.sub,
  }
  const integrationStateService = container.resolve<IntegrationStateService>('integrationStateService')
  if (!(await integrationStateService.isEnabled('sync_akeneo', scope))) {
    const { t } = await resolveTranslations()
    return NextResponse.json(
      { ok: false, error: t('sync_akeneo.firstImport.integrationDisabled'), code: 'integrationDisabled' },
      { status: 409 },
    )
  }

  const em = container.resolve('em') as EntityManager
  const progressService = container.resolve('progressService') as ProgressService
  const [activeJob] = await findWithDecryption(
    em,
    ProgressJob,
    {
      jobType: 'sync_akeneo.first_import',
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      status: { $in: ['pending', 'running'] },
    },
    {
      limit: 1,
      orderBy: { createdAt: 'DESC' },
    },
    scope,
  )

  if (activeJob) {
    return NextResponse.json(
      {
        ok: false,
        error: 'The first full Akeneo import is already running.',
      },
      { status: 409 },
    )
  }

  const progressJob = await progressService.createJob(
    {
      jobType: 'sync_akeneo.first_import',
      name: 'Akeneo first full import',
      description: 'Categories, attributes, then products',
      totalCount: 3,
      cancellable: false,
      meta: {
        integrationId: 'sync_akeneo',
        workflow: 'first_import',
        hiddenFromTopBar: true,
        currentStep: null,
        currentRunId: null,
      },
    },
    scope,
  )

  const queue = getSyncQueue(AKENEO_FIRST_IMPORT_QUEUE)
  await queue.enqueue({
    progressJobId: progressJob.id,
    scope,
  })

  return NextResponse.json({
    ok: true,
    progressJobId: progressJob.id,
  }, { status: 202 })
}
