import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export const AUTO_GRANT_MODULE_ROLE_FEATURES_ENV = 'OM_AUTO_GRANT_MODULE_ROLE_FEATURES'

const REQUIRED_MODULE_IDS = ['auth', 'configs', 'directory'] as const

export function isAutoGrantModuleRoleFeaturesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanWithDefault(env[AUTO_GRANT_MODULE_ROLE_FEATURES_ENV], true)
}

export type ModuleRoleFeatureGrantResult = {
  tenants: number
  grants: number
  failedTenants: string[]
}

export type GrantModuleRoleFeaturesDeps = {
  enabledModuleIds: readonly string[]
  countTenants: () => Promise<number>
  applyForAllTenants: () => Promise<ModuleRoleFeatureGrantResult>
  onInfo?: (message: string) => void
  onWarn?: (message: string) => void
  env?: NodeJS.ProcessEnv
}

export type GrantModuleRoleFeaturesOutcome =
  | 'disabled'
  | 'modules-missing'
  | 'no-tenants'
  | 'applied'
  | 'failed'

export async function grantNewModuleRoleFeaturesAfterMigrate(
  deps: GrantModuleRoleFeaturesDeps,
): Promise<GrantModuleRoleFeaturesOutcome> {
  if (!isAutoGrantModuleRoleFeaturesEnabled(deps.env)) return 'disabled'
  if (!REQUIRED_MODULE_IDS.every((moduleId) => deps.enabledModuleIds.includes(moduleId))) return 'modules-missing'
  try {
    const tenants = await deps.countTenants()
    if (tenants === 0) return 'no-tenants'
    const result = await deps.applyForAllTenants()
    if (result.grants > 0) {
      deps.onInfo?.(
        `[auth] Granted ${result.grants} new module default role feature set(s) across ${result.tenants} tenant(s). Set ${AUTO_GRANT_MODULE_ROLE_FEATURES_ENV}=false to turn this off.`,
      )
    }
    if (result.failedTenants.length > 0) {
      deps.onWarn?.(
        `[auth] Could not apply new module default role features for tenant(s) ${result.failedTenants.join(', ')}; run \`mercato auth sync-role-acls --tenant <id>\` after checking the logs.`,
      )
    }
    return 'applied'
  } catch (error) {
    reportTelemetryError(error, { module: 'auth', code: 'auth.module_role_features_grant_failed' })
    deps.onWarn?.(
      `[auth] Could not apply new module default role features: ${error instanceof Error ? error.message : String(error)}`,
    )
    return 'failed'
  }
}
