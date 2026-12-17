import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse, resolveActiveOrganizationId } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { getIntegration } from '@open-mercato/shared/modules/integrations/types'
import type { ProgressService } from '../../progress/lib/progressService'
import type { IntegrationStateService } from '../../integrations/lib/state-service'
<<<<<<< HEAD
import type { SyncRunService } from '../lib/sync-run-service'
import { runSyncSchema } from '../data/validators'
import { startDataSyncRun } from '../lib/start-run'
import { getDataSyncAdapter } from '../lib/adapter-registry'
import { normalizeRunParameters } from '../lib/run-parameters'
import { resolveStartCursor } from '../lib/start-cursor'
import {
  runCrudMutationGuardAfterSuccess,
  validateCrudMutationGuard,
} from '@open-mercato/shared/lib/crud/mutation-guard'
=======
import { SYNC_RUN_OVERLAP_MESSAGE, isSyncRunOverlapError, type SyncRunService } from '../lib/sync-run-service'
import { runSyncRequestSchema } from '../data/validators'
import { startDataSyncRun } from '../lib/start-run'
import { getDataSyncAdapter } from '../lib/adapter-registry'
import { normalizeRunParameters, type RunParameterError } from '../lib/run-parameters'
import { persistsSharedCursor } from '../lib/start-cursor'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('data_sync').child({ component: 'run' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_sync.run'] },
}

export const openApi = {
  tags: ['DataSync'],
  summary: 'Start a data sync run',
}

export async function POST(req: Request) {
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth?.tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const organizationId = resolveActiveOrganizationId(auth)
    if (!organizationId) {
      return organizationScopeRequiredResponse()
    }

    const payload = await readJsonSafe(req)
    const parsed = runSyncSchema.safeParse(payload)
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid payload', details: parsed.error.flatten() }, { status: 422 })
    }

    const container = await createRequestContainer()
    const syncRunService = container.resolve('dataSyncRunService') as SyncRunService
    const progressService = container.resolve('progressService') as ProgressService
    const integrationStateService = container.resolve('integrationStateService') as IntegrationStateService

    const scope = {
      organizationId,
      tenantId: auth.tenantId,
    }

    const integration = getIntegration(parsed.data.integrationId)
    if (!integration?.providerKey) {
      return NextResponse.json({ error: 'Integration not found' }, { status: 404 })
    }

    const adapter = getDataSyncAdapter(integration.providerKey)
    if (!adapter) {
      return NextResponse.json({ error: 'No registered sync adapter for provider' }, { status: 404 })
    }
    if (adapter.runMode === 'provider') {
      return NextResponse.json(
        {
          error: 'This integration must be started from its provider-specific import flow.',
          settingsPath: `/backend/integrations/${encodeURIComponent(parsed.data.integrationId)}`,
        },
        { status: 422 },
      )
    }

    if (!adapter.supportedEntities.includes(parsed.data.entityType)) {
      return NextResponse.json({ error: 'Unsupported entity type for this integration' }, { status: 422 })
    }

    const normalizedParameters = normalizeRunParameters(
      adapter.runParameters,
      parsed.data.direction,
      parsed.data.parameters,
      parsed.data.entityType,
    )
    if (!normalizedParameters.ok) {
      return NextResponse.json(
        { error: 'Invalid run parameters', details: { parameters: normalizedParameters.errors } },
        { status: 422 },
      )
    }

    const integrationEnabled = await integrationStateService.isEnabled(parsed.data.integrationId, scope)
    if (!integrationEnabled) {
      return NextResponse.json({ error: 'Integration is disabled' }, { status: 409 })
    }

    const overlap = await syncRunService.findRunningOverlap(
      parsed.data.integrationId,
      parsed.data.entityType,
      parsed.data.direction,
      scope,
    )
    if (overlap) {
      return NextResponse.json({ error: SYNC_RUN_OVERLAP_MESSAGE }, { status: 409 })
    }

    const guardResult = await validateCrudMutationGuard(container, {
      tenantId: auth.tenantId,
      organizationId: scope.organizationId,
      userId: auth.sub,
      resourceKind: 'data_sync.run',
      resourceId: parsed.data.integrationId,
      operation: 'custom',
      requestMethod: req.method,
      requestHeaders: req.headers,
      mutationPayload: parsed.data,
    })
    if (guardResult && !guardResult.ok) {
      return NextResponse.json(guardResult.body, { status: guardResult.status })
    }

    const resolveCursorOnAdmission = parsed.data.fullSync
      ? undefined
      : (persistsSharedCursor(adapter, parsed.data.entityType) ? 'shared' as const : 'resume' as const)

    const { run, progressJob } = await startDataSyncRun({
      syncRunService,
      progressService,
      scope: {
        ...scope,
        userId: auth.sub,
      },
      input: {
        integrationId: parsed.data.integrationId,
        entityType: parsed.data.entityType,
        direction: parsed.data.direction,
        cursor: null,
        ...(resolveCursorOnAdmission ? { resolveCursorOnAdmission } : {}),
        triggeredBy: parsed.data.triggeredBy ?? auth.sub,
        batchSize: parsed.data.batchSize,
        parameters: Object.keys(normalizedParameters.values).length > 0
          ? normalizedParameters.values
          : null,
      },
    })

    if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
      await runCrudMutationGuardAfterSuccess(container, {
        tenantId: auth.tenantId,
        organizationId: scope.organizationId,
        userId: auth.sub,
        resourceKind: 'data_sync.run',
        resourceId: run.id,
        operation: 'custom',
        requestMethod: req.method,
        requestHeaders: req.headers,
        metadata: guardResult.metadata ?? null,
      })
    }

    return NextResponse.json({ id: run.id, progressJobId: progressJob?.id ?? null }, { status: 201 })
  } catch (error) {
    if (isSyncRunOverlapError(error)) {
      return NextResponse.json({ error: SYNC_RUN_OVERLAP_MESSAGE }, { status: 409 })
    }
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error ? error.stack : undefined
    logger.error('Unhandled error starting sync run', { message, stack })
    return NextResponse.json(
      { error: 'Failed to start data sync run.' },
      { status: 500 },
    )
  }
}
