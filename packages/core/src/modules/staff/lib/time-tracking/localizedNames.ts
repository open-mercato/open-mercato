import type { AwilixContainer } from 'awilix'
import { detectLocale } from '@open-mercato/shared/lib/i18n/server'
import { getTranslationOverlayPlugin } from '@open-mercato/shared/lib/localization/overlay-plugin'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const nameFields = {
  staff_time_project: 'name',
  staff_time_task_status: 'name',
  staff_team_member: 'display_name',
  staff_time_tag: 'label',
} as const

type NameScope = {
  tenantId: string
  organizationId: string
  container?: AwilixContainer
  request?: Request
}

/** Pass only the visible label and ID to the overlay, never the tracked ORM entities. */
export async function localizedStaffNames(
  scope: NameScope,
  entity: keyof typeof nameFields,
  records: ReadonlyArray<readonly [string, string | null | undefined]>,
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  for (const [id, name] of records) {
    if (typeof name === 'string') names.set(id, name)
  }
  const { overlay, resolveLocale } = getTranslationOverlayPlugin()
  if (!overlay || !scope.container || !scope.tenantId || !scope.organizationId || !names.size) return names
  const field = nameFields[entity]
  try {
    const locale = (scope.request && resolveLocale?.(scope.request)) || await detectLocale()
    const rows = await overlay(Array.from(names, ([id, value]) => ({ id, [field]: value })), {
      entityType: 'staff:' + entity,
      locale,
      container: scope.container,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    for (const row of rows) {
      const label = row[field]
      if (typeof row.id === 'string' && names.has(row.id) && typeof label === 'string' && label.trim()) {
        names.set(row.id, label)
      }
    }
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'staff', code: 'staff.time_tracking_translation_failed' })
  }
  return names
}
