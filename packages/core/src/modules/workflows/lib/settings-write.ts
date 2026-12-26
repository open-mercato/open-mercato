import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { AwilixContainer } from 'awilix'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { NextResponse } from 'next/server'
import { reportErrorSafely } from './report-error-safely'

type SettingsVersion = { updatedAt?: string }

export function reportSettingsUnavailable(error: unknown): null {
  reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_service_unavailable' })
  return null
}

async function settingsUnavailable() {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    { error: translate('workflows.settings.unavailable', 'Workflow settings are unavailable. Try again later.') },
    { status: 503 },
  )
}

/** Pair a tenant value with its own uncached version. Inherited values are
 * read at instance scope and never carry a tenant override's version. */
export async function readWorkflowSettings(
  container: AwilixContainer | null,
  tenantId: string,
  key: string,
): Promise<{ value: unknown } & SettingsVersion> {
  try {
    const service = container?.resolve<ModuleConfigService>('moduleConfigService')
    if (!service) return { value: undefined }
    if (!service.getScopedRecordFresh) {
      // Older custom services expose only getValue/setValue.
      return { value: await service.getValue('workflows', key, { scope: { tenantId } }) }
    }
    const row = await service.getScopedRecordFresh('workflows', key, { tenantId })
    if (row) return { value: row.value, updatedAt: row.updatedAt }
    const inherited = await service.getScopedRecordFresh('workflows', key)
    return { value: inherited?.value, updatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }
  } catch (error) {
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_read_failed' })
    return { value: undefined }
  }
}

export async function writeWorkflowSettings(
  container: AwilixContainer | null,
  request: Request,
  auth: { sub: string; tenantId: string; orgId?: string | null },
  key: string,
  payload: Record<string, unknown>,
  resolveValue: (payload: Record<string, unknown>, current: unknown) => unknown,
  respond: (value: unknown, version: SettingsVersion) => Record<string, unknown>,
) {
  const tenantId = auth.tenantId
  const resourceKind = 'workflows.' + key
  try {
    if (!container) return settingsUnavailable()
    const service = container.resolve<ModuleConfigService>('moduleConfigService')
    if (!service) return settingsUnavailable()
    const guard = await runRouteMutationGuards({
      container,
      req: request,
      auth: { tenantId, userId: auth.sub, organizationId: auth.orgId ?? null },
      input: { resourceKind, resourceId: tenantId, operation: 'update', mutationPayload: payload },
    })
    if (!guard.ok) return guard.response
    const input = { ...payload, ...guard.modifiedPayload }
    const validate = (current: string | null | undefined) => enforceCommandOptimisticLockWithGuards(container, {
      resourceKind, resourceId: tenantId, current: current ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION, request,
    })
    let result: unknown
    let version: SettingsVersion = {}
    if (service.mutateScopedRecord) {
      const updated = await service.mutateScopedRecord('workflows', key, { tenantId }, async current => {
        await validate(current?.updatedAt)
        result = resolveValue(input, current?.value)
        return { action: 'write' as const, value: result }
      })
      version = { updatedAt: updated.after?.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }
    } else {
      // Compatibility with a module config service implementing only get/set.
      const current = await service.getScopedRecordFresh?.('workflows', key, { tenantId })
      await validate(current?.updatedAt)
      result = resolveValue(input, current?.value ?? await service.getValue('workflows', key, { scope: { tenantId } }))
      const written = await service.setValue('workflows', key, result, { tenantId })
      if (written?.updatedAt) version = { updatedAt: written.updatedAt }
    }
    await guard.runAfterSuccess()
    return NextResponse.json(respond(result, version))
  } catch (error) {
    if (isCrudHttpError(error) && error.status !== 503) return NextResponse.json(error.body, { status: error.status })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_write_failed' })
    return settingsUnavailable()
  }
}
