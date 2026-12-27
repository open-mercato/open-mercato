import type { ZodError } from 'zod'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { getIntegration } from '@open-mercato/shared/modules/integrations/types'
import { resolveProgressService } from '../lib/resolve-progress-service'
import type { IntegrationStateService } from '../../integrations/lib/state-service'
import { SYNC_RUN_OVERLAP_MESSAGE, isSyncRunOverlapError, type SyncRunService } from '../lib/sync-run-service'
import { runSyncRequestSchema } from '../data/validators'
import { startDataSyncRun } from '../lib/start-run'
import { supportsSyncDirection, unsupportedDirectionError } from '../lib/direction'
import { getDataSyncAdapter } from '../lib/adapter-registry'
import { normalizeRunParameters, type RunParameterError } from '../lib/run-parameters'
import { persistsSharedCursor } from '../lib/start-cursor'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('data_sync').child({ component: 'run' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_sync.run'] },
}

export const openApi = {
  tags: ['DataSync'],
  summary: 'Start a data sync run',
}

function invalidRunParametersResponse(parameters: RunParameterError[]) {
  return NextResponse.json({ error: 'Invalid run parameters', details: { parameters } }, { status: 422 })
}

function invalidPayloadResponse(error: ZodError) {
  return NextResponse.json({ error: 'Invalid payload', details: error.flatten() }, { status: 422 })
}

export async function POST(req: Request) {
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth?.tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const container = await createRequestContainer()
    let organizationId: string | null
    try {
      organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
    } catch (scopeError) {
      if (isCrudHttpError(scopeError)) return NextResponse.json(scopeError.body, { status: scopeError.status })
      throw scopeError
    }
    if (!organizationId) {
      return organizationScopeRequiredResponse()
    }

    const payload = await readJsonSafe(req)
    const parsed = runSyncRequestSchema.safeParse(payload)
    if (!parsed.success) return invalidPayloadResponse(parsed.error)

    const syncRunService = container.resolve('dataSyncRunService') as SyncRunService
    const progressService = resolveProgressService(container)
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

    if (!supportsSyncDirection(adapter, parsed.data.direction)) {
      return NextResponse.json(await unsupportedDirectionError(), { status: 422 })
    }

    let normalizedParameters = normalizeRunParameters(
      adapter.runParameters,
      parsed.data.direction,
      parsed.data.parameters,
      parsed.data.entityType,
    )
    if (!normalizedParameters.ok) return invalidRunParametersResponse(normalizedParameters.errors)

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

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        tenantId: auth.tenantId,
        organizationId: scope.organizationId,
        userId: auth.sub,
      },
      input: {
        resourceKind: 'data_sync.run',
        resourceId: parsed.data.integrationId,
        operation: 'create',
        mutationPayload: parsed.data,
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      const updated = runSyncRequestSchema.safeParse({
        ...guardResult.modifiedPayload,
        integrationId: parsed.data.integrationId,
        entityType: parsed.data.entityType,
        direction: parsed.data.direction,
      })
      if (!updated.success) return invalidPayloadResponse(updated.error)
      parsed.data = updated.data
      normalizedParameters = normalizeRunParameters(
        adapter.runParameters, parsed.data.direction, parsed.data.parameters, parsed.data.entityType,
      )
      if (!normalizedParameters.ok) return invalidRunParametersResponse(normalizedParameters.errors)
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

    await guardResult.runAfterSuccess(run.id)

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
