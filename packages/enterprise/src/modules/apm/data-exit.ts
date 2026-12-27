import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Enterprise APM owns zero tables in the main application database and stores
 * no customer/tenant exportable business records. External APM aggregates
 * (`apm_tenant_health_*` in `OM_APM_DATABASE_URL`) are strictly non-PII
 * operational telemetry auto-expired by retention (`14d`/`60d`, opt-out via
 * `OM_APM_TENANT_ATTRIBUTION=off`).
 */
export const dataExit: DataExitModuleDeclaration = {}

export default dataExit
