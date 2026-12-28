import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { AwilixContainer } from 'awilix'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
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

async function inheritedValue(service: ModuleConfigService, key: string): Promise<unknown> {
  if (service.getScopedRecordFresh) return (await service.getScopedRecordFresh('workflows', key))?.value
  return service.getValue('workflows', key)
}

/** A tenant override owns its version. An inherited value still means the
 * first write will create a new tenant row, regardless of the global version. */
async function settingsSnapshot(
  service: ModuleConfigService,
  tenantId: string,
  key: string,
): Promise<{ value: unknown } & SettingsVersion> {
  if (service.getScopedRecordFresh) {
    const row = await service.getScopedRecordFresh('workflows', key, { tenantId })
    if (row) return { value: row.value, updatedAt: row.updatedAt }
    return { value: await inheritedValue(service, key), updatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }
  }
  if (typeof service.getRecord === 'function') {
    // The original service returns either a tenant record or the instance default.
    const row = await service.getRecord('workflows', key, { tenantId })
    if (row?.source === 'tenant' && row.tenantId === tenantId) {
      return { value: row.value, updatedAt: row.updatedAt }
    }
    if (row && (row.source !== 'instance' || row.tenantId !== null)) {
      throw new Error('[internal] Unexpected workflow settings record scope')
    }
    return { value: row?.value, updatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }
  }
  // Minimal overrides can read only the value. They cannot compare a version
  // on the next save, even if setValue happens to return a dated record.
  return { value: await service.getValue('workflows', key, { scope: { tenantId } }) }
}

export async function readWorkflowSettings(
  container: AwilixContainer | null,
  tenantId: string,
  key: string,
): Promise<{ value: unknown } & SettingsVersion> {
  try {
    const service = container?.resolve<ModuleConfigService>('moduleConfigService')
    if (!service) return { value: undefined }
    return await settingsSnapshot(service, tenantId, key)
  } catch (error) {
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_read_failed' })
    return { value: undefined }
  }
}

export async function canWriteWorkflowSettings(
  container: AwilixContainer | null,
  userId: string,
  tenantId: string,
  features: readonly string[],
): Promise<boolean> {
  if (!container) return false
  try {
    await requireTenantWideWriteAccess({ container, userId, tenantId, features })
    return true
  } catch (error) {
    if (!isCrudHttpError(error) || error.status !== 403) {
      reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_access_failed' })
    }
    return false
  }
}

export async function writeWorkflowSettings(
  container: AwilixContainer | null,
  request: Request,
  auth: { sub: string; tenantId: string; orgId?: string | null },
  features: readonly string[],
  key: string,
  payload: Record<string, unknown>,
  resolveValue: (payload: Record<string, unknown>, current: unknown) => unknown,
  respond: (value: unknown, version: SettingsVersion) => Record<string, unknown>,
) {
  const tenantId = auth.tenantId
  const resourceKind = 'workflows.' + key
  try {
    if (!container) return settingsUnavailable()
    await requireTenantWideWriteAccess({ container, userId: auth.sub, tenantId, features })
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
      resourceKind, resourceId: tenantId, current, request,
    })
    let result: unknown
    let version: SettingsVersion = {}
    if (service.mutateScopedRecord) {
      const updated = await service.mutateScopedRecord('workflows', key, { tenantId }, async current => {
        await validate(current?.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION)
        result = resolveValue(input, current ? current.value : await inheritedValue(service, key))
        return { action: 'write' as const, value: result }
      })
      version = { updatedAt: updated.after?.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }
    } else {
      const current = await settingsSnapshot(service, tenantId, key)
      await validate(current.updatedAt)
      result = resolveValue(input, current.value)
      const written = await service.setValue('workflows', key, result, { tenantId })
      if (current.updatedAt && written?.updatedAt) version = { updatedAt: written.updatedAt }
    }
    await guard.runAfterSuccess()
    return NextResponse.json(respond(result, version))
  } catch (error) {
    if (isCrudHttpError(error) && error.status !== 503) return NextResponse.json(error.body, { status: error.status })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_write_failed' })
    return settingsUnavailable()
  }
}
