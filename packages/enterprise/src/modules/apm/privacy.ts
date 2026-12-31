import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Enterprise APM owns zero tables in the main application database and stores
 * no subject personal data in main-DB entities. When `OM_APM_RL_HASH_KEY` is
 * unset, startup may insert at most one installation-global random 256-bit key
 * row in existing `module_configs` (`module_id='apm'`, `name='rl_hash_key_v1'`,
 * `tenant_id IS NULL`), never exposed via API/UI or Data Exit.
 *
 * Its external APM database (`OM_APM_DATABASE_URL`) persists:
 * - Non-PII operational aggregates (`apm_tenant_health_*` keyed by opaque
 *   tenant UUID, auto-expired by 14d/60d retention, opt-out via
 *   `OM_APM_TENANT_ATTRIBUTION=off`).
 * - Pseudonymized rate-limit overrun telemetry (`apm_rl_buckets_*` and
 *   `apm_rl_offenders_*`) using keyed HMAC-SHA256 `client_hash` (with the
 *   non-static installation secret kept outside the external APM DB), default
 *   `OM_APM_RL_CLIENT_HINT=off` (`NULL` for IPs; opt-in `masked` `/24` / `/48`),
 *   auto-dropped daily partitions (`7d`/`30d`), and full opt-out via
 *   `OM_APM_RL_OFFENDERS_ENABLED=false` or `OM_APM_RL_ENABLED=false`.
 *   Threat-model note: a reader with access to both the main app DB and
 *   external APM DB can recover IPv4 hashes unless `OM_APM_RL_HASH_KEY` is
 *   configured in the environment. Operators should include the external APM
 *   database in their GDPR ROPA / retention schedule.
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
