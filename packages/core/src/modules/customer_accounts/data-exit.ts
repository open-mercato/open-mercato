import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'customer_accounts:customer_user_session': {
      reason: 'Customer portal login sessions and session token hashes are credentials excluded from tenant exports.',
    },
    'customer_accounts:customer_user_email_verification': {
      reason: 'Customer email verification and magic-link tokens are credentials excluded from tenant exports.',
    },
    'customer_accounts:customer_user_password_reset': {
      reason: 'Customer password reset tokens are credentials excluded from tenant exports.',
    },
  },
  denyFields: {
    'customer_accounts:customer_user': ['email_hash', 'password_hash'],
    'customer_accounts:customer_user_invitation': ['email_hash', 'token'],
  },
  gdprReturn: {
    entities: {
      'customer_accounts:customer_user': {
        allowFields: [
          'id',
          'organization_id',
          'email',
          'display_name',
          'email_verified_at',
          'failed_login_attempts',
          'locked_until',
          'last_login_at',
          'sessions_revoked_at',
          'person_entity_id',
          'customer_entity_id',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
          'anonymized_at',
        ],
      },
      'customer_accounts:customer_role': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'slug',
          'description',
          'is_default',
          'is_system',
          'customer_assignable',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'customer_accounts:customer_role_acl': {
        allowFields: [
          'id',
          'role_id',
          'features_json',
          'is_portal_admin',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'customer_accounts:customer_user_role': {
        allowFields: [
          'id',
          'user_id',
          'role_id',
          'created_at',
          'deleted_at',
        ],
      },
      'customer_accounts:customer_user_acl': {
        allowFields: [
          'id',
          'user_id',
          'features_json',
          'is_portal_admin',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'customer_accounts:customer_user_invitation': {
        allowFields: [
          'id',
          'organization_id',
          'email',
          'customer_entity_id',
          'person_entity_id',
          'role_ids_json',
          'invited_by_user_id',
          'invited_by_customer_user_id',
          'display_name',
          'expires_at',
          'accepted_at',
          'cancelled_at',
          'created_at',
        ],
      },
      'customer_accounts:domain_mapping': {
        allowFields: [
          'id',
          'organization_id',
          'hostname',
          'replaces_domain_id',
          'status',
          'verified_at',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
