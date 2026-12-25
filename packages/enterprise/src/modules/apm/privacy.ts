import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Enterprise APM owns zero tables in the main application database and stores
 * no subject personal data. Its external APM database (`OM_APM_DATABASE_URL`)
 * persists strictly non-PII operational aggregates (`apm_tenant_health_*`
 * keyed by opaque tenant UUID, auto-expired by 14d/60d retention, opt-out via
 * `OM_APM_TENANT_ATTRIBUTION=off`).
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
