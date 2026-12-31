import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Enterprise APM owns zero tables in the main application database and stores
 * no customer/tenant exportable business records. The optional global
 * `module_configs` hash key (`tenant_id IS NULL`) is installation-scoped and
 * excluded from tenant Data Exit exports. External APM aggregates
 * (`apm_tenant_health_*`, `apm_rl_buckets_*`, `apm_rl_offenders_*` in
 * `OM_APM_DATABASE_URL`) are operational / pseudonymized network telemetry
 * auto-expired by daily partition retention (opt-out via
 * `OM_APM_TENANT_ATTRIBUTION=off`, `OM_APM_RL_OFFENDERS_ENABLED=false`, or
 * `OM_APM_RL_ENABLED=false`).
 */
export const dataExit: DataExitModuleDeclaration = {}

export default dataExit
