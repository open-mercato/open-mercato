import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Enterprise `sso` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * tenant-shared opt-in, explicit exclusion only for `sso:scim_token` already
 * denied globally by `DENIED_TABLES`, and defense-in-depth field denial for
 * `sso:sso_config.client_secret_enc` already in `DENIED_COLUMNS`).
 *
 * Policy exemptions (`exclude`, matching `DENIED_TABLES`):
 * - `sso:scim_token` (`scim_tokens`): SCIM bearer token hashes, lookup hashes,
 *   and token prefixes are integration credentials excluded from tenant exports.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id` is omitted across all projected entities as the scope root.
 * - `sso:sso_config.client_secret_enc`: encrypted OIDC client secret credential
 *   (denied in `denyFields` and `DENIED_COLUMNS`).
 * - `sso:sso_config.app_role_mappings`: dynamic-key `Record<string, string>`
 *   JSON map without fixed leaf paths (omitted by default-deny projection;
 *   requires a separate reviewed map-projection design if exported).
 * - `sso:sso_domain_proof.{challenge_issued_at,challenge_expires_at,last_checked_at,last_check_result}`:
 *   DNS TXT challenge derivation version inputs and verification probe diagnostics.
 * - `sso:scim_provisioning_log.error_message`: unredacted runtime provisioning
 *   error text.
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'sso:scim_token': {
      reason: 'SCIM bearer token hashes, lookup hashes, and token prefixes are integration credentials excluded from tenant exports.',
    },
  },
  denyFields: {
    'sso:sso_config': ['client_secret_enc'],
  },
  gdprReturn: {
    entities: {
      'sso:sso_config': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'protocol',
          'issuer',
          'client_id',
          'allowed_domains',
          'jit_enabled',
          'auto_link_by_email',
          'is_active',
          'sso_required',
          'authorization_user_id',
          'mfa_assurance_acr_values',
          'mfa_assurance_amr_values',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'sso:sso_domain_proof': {
        allowFields: [
          'id',
          'sso_config_id',
          'organization_id',
          'domain',
          'verified_at',
          'verified_by_user_id',
          'released_at',
          'released_by_user_id',
          'release_reason',
          'created_at',
          'updated_at',
        ],
      },
      'sso:sso_identity': {
        allowFields: [
          'id',
          'organization_id',
          'sso_config_id',
          'user_id',
          'idp_subject',
          'idp_email',
          'idp_name',
          'idp_groups',
          'external_id',
          'provisioning_method',
          'first_login_at',
          'last_login_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'sso:sso_user_deactivation': {
        allowFields: [
          'id',
          'organization_id',
          'user_id',
          'sso_config_id',
          'deactivated_at',
          'reactivated_at',
          'created_at',
        ],
      },
      'sso:scim_provisioning_log': {
        allowFields: [
          'id',
          'organization_id',
          'sso_config_id',
          'operation',
          'resource_type',
          'resource_id',
          'scim_external_id',
          'response_status',
          'created_at',
        ],
      },
      'sso:sso_role_grant': {
        allowFields: [
          'id',
          'organization_id',
          'user_id',
          'role_id',
          'sso_config_id',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
