import { getEnabledModuleIds } from '@open-mercato/shared/modules/widgets/injection-loader'

/** Reports whether the client bootstrap registered a module. */
export function isClientModuleEnabled(moduleId: string): boolean | null {
  return getEnabledModuleIds()?.has(moduleId) ?? null
}
