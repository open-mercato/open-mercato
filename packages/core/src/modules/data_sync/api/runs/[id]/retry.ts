import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { IntegrationStateService } from '../../../../integrations/lib/state-service'
import { resolveProgressService } from '../../../lib/resolve-progress-service'
import { SYNC_RUN_OVERLAP_MESSAGE, isSyncRunOverlapError, type SyncRunService } from '../../../lib/sync-run-service'
import { retrySyncSchema } from '../../../data/validators'
import { startDataSyncRun } from '../../../lib/start-run'
import { supportsSyncDirection, unsupportedDirectionError } from '../../../lib/direction'
import { needsRunInput, operatorParameters, readRunInput, runInputAvailability, withRunInput } from '../../../lib/run-input'
import { normalizeRunParameters } from '../../../lib/run-parameters'
import { persistsSharedCursor, resolveAdapterForIntegration } from '../../../lib/start-cursor'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'

const paramsSchema = z.object({ id: z.string().uuid() })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_sync.run'] },
}

export const openApi = {
  tags: ['DataSync'],
  summary: 'Retry a failed sync run',
}

function invalidPayloadResponse(error: z.ZodError) {
  return NextResponse.json({ error: 'Invalid payload', details: error.flatten() }, { status: 422 })
}

class ExpiredRunInputError extends Error {}

async function missingRunInputResponse() {
  const { translate } = await resolveTranslations()
  return NextResponse.json({
    error: translate('data_sync.errors.missingRunInput', 'This run has no saved input. Reopen the integration and confirm the mapping before importing again.'),
    code: 'missingRunInput',
  }, { status: 422 })
}

export async function POST(req: Request, ctx: { params?: Promise<{ id?: string }> | { id?: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const rawParams = (ctx.params && typeof (ctx.params as Promise<unknown>).then === 'function')
    ? await (ctx.params as Promise<{ id?: string }>)
    : (ctx.params as { id?: string } | undefined)

  const parsedParams = paramsSchema.safeParse(rawParams)
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid run id' }, { status: 400 })
  }

  const payload = await readJsonSafe(req)
  const parsedBody = retrySyncSchema.safeParse(payload ?? {})
  if (!parsedBody.success) return invalidPayloadResponse(parsedBody.error)

  const syncRunService = container.resolve('dataSyncRunService') as SyncRunService
  const progressService = resolveProgressService(container)
  const integrationStateService = container.resolve('integrationStateService') as IntegrationStateService
  const scope = { organizationId, tenantId: auth.tenantId }

  const previous = await syncRunService.getRun(parsedParams.data.id, scope)
  if (!previous) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  }
  if (previous.status !== 'failed' && previous.status !== 'cancelled') {
    return NextResponse.json({ error: 'Only failed or cancelled runs can be retried' }, { status: 409 })
  }
  if (!(await integrationStateService.isEnabled(previous.integrationId, scope))) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        error: translate('data_sync.errors.integrationDisabled', 'Integration is disabled'),
        code: 'integrationDisabled',
      },
      { status: 409 },
    )
  }

  const overlap = await syncRunService.findRunningOverlap(
    previous.integrationId,
    previous.entityType,
    previous.direction,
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
      resourceId: previous.id,
      operation: 'create',
      mutationPayload: { action: 'retry', ...parsedBody.data },
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  if (guardResult.modifiedPayload) {
    const updated = retrySyncSchema.safeParse(guardResult.modifiedPayload)
    if (!updated.success) return invalidPayloadResponse(updated.error)
    parsedBody.data = updated.data
  }

  // A retry replays the stored parameters, but the adapter's declaration may
  // have moved on since the original run — a parameter dropped, a bound
  // tightened, a select option removed, a scope narrowed. Re-normalize against
  // the current declaration so an adapter never receives a set the run API
  // would reject today. Undeclared keys fall away silently; values that are now
  // invalid stop the retry, because the operator has no form here to fix them.
  const retryAdapter = resolveAdapterForIntegration(previous.integrationId)
  if (!retryAdapter || !supportsSyncDirection(retryAdapter, previous.direction)) {
    return NextResponse.json(await unsupportedDirectionError(), { status: 422 })
  }
  const savedInput = readRunInput(previous)
  if (needsRunInput(retryAdapter) && !savedInput) return missingRunInputResponse()
  const normalizedParameters = normalizeRunParameters(
    retryAdapter.runParameters,
    previous.direction,
    operatorParameters(previous.parameters),
    previous.entityType,
  )
  if (!normalizedParameters.ok) {
    return NextResponse.json(
      {
        error: 'Stored run parameters are no longer valid for this integration. Start a new run from the Data Sync dashboard.',
        // Machine-readable so the dashboard can render the way out in the
        // operator's language; the English sentence stays for non-UI callers.
        code: 'parametersStale',
        details: { parameters: normalizedParameters.errors },
      },
      { status: 422 },
    )
  }
  const retryParameters = Object.keys(normalizedParameters.values).length > 0
    ? normalizedParameters.values
    : null

  const cursor = parsedBody.data.fromBeginning ? null : previous.cursor ?? savedInput?.initialCursor ?? null
  const resolveCursorOnAdmission = !parsedBody.data.fromBeginning && cursor === null
    ? (persistsSharedCursor(retryAdapter, previous.entityType) ? 'shared' as const : 'resume' as const)
    : undefined

  const inputAvailable = runInputAvailability(retryAdapter)
  const started = await startDataSyncRun({
    syncRunService,
    progressService,
    scope: {
      ...scope,
      userId: auth.sub,
    },
    onAdmitted: inputAvailable && savedInput ? async (tx) => {
      if (!tx || !await inputAvailable(tx, savedInput.initialCursor, scope)) throw new ExpiredRunInputError()
    } : undefined,
    input: {
      integrationId: previous.integrationId,
      entityType: previous.entityType,
      direction: previous.direction,
      cursor,
      ...(resolveCursorOnAdmission ? { resolveCursorOnAdmission } : {}),
      triggeredBy: auth.sub,
      // No page size: the run row does not record the one the original run used,
      // so a hardcoded value here was only ever core's default wearing a retry's
      // clothes. Left out, the adapter's declared default applies.
      parameters: savedInput ? withRunInput(retryParameters, savedInput) : retryParameters,
      progressJob: {
        name: `Retry data sync ${previous.integrationId} — ${previous.entityType}`,
      },
    },
  }).catch((error: unknown) => {
    if (isSyncRunOverlapError(error)) return null
    if (error instanceof ExpiredRunInputError) return undefined
    throw error
  })
  if (started === undefined) return missingRunInputResponse()
  if (!started) {
    return NextResponse.json({ error: SYNC_RUN_OVERLAP_MESSAGE }, { status: 409 })
  }
  const { run, progressJob } = started

  await guardResult.runAfterSuccess(run.id)

  return NextResponse.json({ id: run.id, progressJobId: progressJob?.id ?? null }, { status: 201 })
}
