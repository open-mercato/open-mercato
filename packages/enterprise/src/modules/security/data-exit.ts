import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Enterprise `security` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * tenant-shared opt-in, and explicit exclusions only for credential/factor
 * tables already denied globally by `DENIED_TABLES`).
 *
 * Policy exemptions (`exclude`, matching `DENIED_TABLES`):
 * - `security:user_mfa_method` (`user_mfa_methods`): MFA enrollment secrets,
 *   secret hashes, and encrypted provider credentials/passkey keys.
 * - `security:mfa_recovery_code` (`mfa_recovery_codes`): MFA recovery code hashes.
 * - `security:mfa_challenge` (`mfa_challenges`): short-lived MFA challenges,
 *   OTP code hashes, and WebAuthn provider challenge payloads.
 * - `security:sudo_session` (`sudo_sessions`): ephemeral step-up (sudo)
 *   sessions and session tokens.
 *
 * Explicit GDPR return field omissions:
 * - `tenant_id` is omitted across all projected entities as the scope root.
 * - `security:sudo_challenge_config.is_developer_default` is omitted as an
 *   internal platform-seeding flag (platform defaults have `tenant_id IS NULL`
 *   and are automatically excluded by tenant scoping).
 * - `security:mfa_verification_state` is tenant-scoped without `organization_id`
 *   (exported in tenant scope; policy-exempt as `tenant_only_in_organization_scope`
 *   in organization-scoped runs).
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'security:user_mfa_method': {
      reason: 'MFA enrollment secrets, factor hashes, and provider credentials are protected authentication material excluded from tenant exports.',
    },
    'security:mfa_recovery_code': {
      reason: 'MFA recovery code hashes are protected authentication credentials excluded from tenant exports.',
    },
    'security:mfa_challenge': {
      reason: 'Short-lived MFA challenges, OTP code hashes, and provider challenge payloads are ephemeral authentication material excluded from tenant exports.',
    },
    'security:sudo_session': {
      reason: 'Ephemeral step-up (sudo) sessions and session tokens are authentication credentials excluded from tenant exports.',
    },
  },
  gdprReturn: {
    entities: {
      'security:known_device': {
        allowFields: ['id', 'user_id', 'first_seen_at', 'last_seen_at'],
      },
      'security:sign_in_mfa_receipt': {
        allowFields: ['id', 'user_id', 'source_attempt_id', 'verified_at', 'created_at'],
      },
      'security:sign_in_attempt': {
        allowFields: [
          'id',
          'organization_id',
          'source_attempt_id',
          'user_id',
          'email',
          'result',
          'reason',
          'ip_address',
          'browser_name',
          'browser_major',
          'os_name',
          'device_type',
          'mfa_status',
          'occurred_at',
          'created_at',
        ],
      },
      'security:sign_in_notification_intent': {
        allowFields: [
          'id',
          'organization_id',
          'user_id',
          'source_attempt_id',
          'known_device_id',
          'status',
          'created_at',
          'delivered_at',
        ],
      },
      'security:mfa_enforcement_policy': {
        allowFields: [
          'id',
          'audience',
          'scope',
          'organization_id',
          'is_enforced',
          'allowed_methods',
          'enforcement_deadline',
          'enforced_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'security:sudo_challenge_config': {
        allowFields: [
          'id',
          'organization_id',
          'label',
          'target_identifier',
          'is_enabled',
          'ttl_seconds',
          'challenge_method',
          'configured_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'security:mfa_verification_state': {
        allowFields: [
          'id',
          'principal_type',
          'user_id',
          'attempts',
          'reset_at',
          'locked_until',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
