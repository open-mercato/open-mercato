import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { NextResponse } from 'next/server'
import { reportErrorSafely } from './report-error-safely'

type VersionedSettings = Pick<ModuleConfigService, 'getScopedRecordFresh' | 'mutateScopedRecord'>
type SettingsVersion = { updatedAt?: string }
const UNSET = new Date(0).toISOString()

export async function workflowSettingsVersion(service: unknown, tenantId: string, key: string): Promise<SettingsVersion> {
  const config = service as VersionedSettings | null
  if (!config?.getScopedRecordFresh) return {}
  try {
    const row = await config.getScopedRecordFresh('workflows', key, { tenantId })
    return { updatedAt: row?.updatedAt ?? UNSET }
  } catch (error) {
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_read_failed' })
    return {}
  }
}

export async function writeWorkflowSettings(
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
    const container = await createRequestContainer()
    const service = container.resolve<ModuleConfigService>('moduleConfigService')
    if (!service) return NextResponse.json({ error: 'Settings storage unavailable' }, { status: 503 })
    const guard = await runRouteMutationGuards({
      container,
      req: request,
      auth: { tenantId, userId: auth.sub, organizationId: auth.orgId ?? null },
      input: { resourceKind, resourceId: tenantId, operation: 'update', mutationPayload: payload },
    })
    if (!guard.ok) return guard.response
    const input = { ...payload, ...guard.modifiedPayload }
    const validate = (current: string | null | undefined) => enforceCommandOptimisticLock({
      resourceKind, resourceId: tenantId, current: current ?? UNSET, request,
    })
    let result: unknown
    let version: SettingsVersion = {}
    if (service.mutateScopedRecord) {
      const updated = await service.mutateScopedRecord('workflows', key, { tenantId }, current => {
        validate(current?.updatedAt)
        result = resolveValue(input, current?.value)
        return { action: 'write', value: result }
      })
      version = { updatedAt: updated.after?.updatedAt ?? UNSET }
    } else {
      // Compatibility with a module config service implementing only get/set.
      const current = await service.getScopedRecordFresh?.('workflows', key, { tenantId })
      validate(current?.updatedAt)
      result = resolveValue(input, current?.value ?? await service.getValue('workflows', key, { scope: { tenantId } }))
      const written = await service.setValue('workflows', key, result, { tenantId })
      if (written?.updatedAt) version = { updatedAt: written.updatedAt }
    }
    await guard.runAfterSuccess()
    return NextResponse.json(respond(result, version))
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_write_failed' })
    return NextResponse.json({ error: 'Settings storage unavailable' }, { status: 503 })
  }
}
