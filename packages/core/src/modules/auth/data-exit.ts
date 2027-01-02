import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

const SIDEBAR_SETTINGS_ALLOWED_PATHS = ['version', 'groupOrder', 'hiddenItems']

export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'auth:session': {
      reason: 'Ephemeral staff login sessions and session tokens are credentials excluded from tenant exports.',
    },
    'auth:password_reset': {
      reason: 'Staff password reset tokens are credentials excluded from tenant exports.',
    },
    'auth:login_token': {
      reason: 'Single-use staff login tokens are credentials excluded from tenant exports.',
    },
    'auth:email_change_request': {
      reason: 'Single-use staff email-change confirmation tokens are credentials excluded from tenant exports.',
    },
    'auth:consent_subject': {
      reason: 'Per-subject pseudonymization salts implement Art. 17 consent erasure and must never be exported.',
    },
    'auth:app_initialization': {
      reason: 'Deployment bootstrap sentinel with no tenant ownership.',
    },
  },
  denyFields: {
    'auth:user': ['email_hash', 'password_hash'],
    // The label digest fingerprints rendered consent text. Keep this internal
    // evidence in the consent ledger, with the paired label key omitted from GDPR return.
    'auth:consent_event': ['label_hash'],
  },
  gdprReturn: {
    entities: {
      'auth:user': {
        allowFields: [
          'id',
          'organization_id',
          'email',
          'name',
          'is_confirmed',
          'kind',
          'last_login_at',
          'created_at',
          'updated_at',
          'deleted_at',
          'anonymized_at',
        ],
      },
      'auth:role': {
        allowFields: [
          'id',
          'name',
          'min_active_holders',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'auth:role_acl': {
        allowFields: [
          'id',
          'role_id',
          'features_json',
          'is_super_admin',
          'organizations_json',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'auth:user_acl': {
        allowFields: [
          'id',
          'user_id',
          'features_json',
          'is_super_admin',
          'organizations_json',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'auth:user_role': {
        allowFields: [
          'id',
          'user_id',
          'role_id',
          'created_at',
          'deleted_at',
        ],
      },
      'auth:user_sidebar_preference': {
        allowFields: [
          'id',
          'user_id',
          'organization_id',
          'locale',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          settings_json: [...SIDEBAR_SETTINGS_ALLOWED_PATHS],
        },
      },
      'auth:role_sidebar_preference': {
        allowFields: [
          'id',
          'role_id',
          'locale',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          settings_json: [...SIDEBAR_SETTINGS_ALLOWED_PATHS],
        },
      },
      'auth:sidebar_variant': {
        allowFields: [
          'id',
          'user_id',
          'organization_id',
          'locale',
          'name',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          settings_json: [...SIDEBAR_SETTINGS_ALLOWED_PATHS],
        },
      },
      'auth:user_consent': {
        allowFields: [
          'id',
          'user_id',
          'organization_id',
          'consent_type',
          'is_granted',
          'granted_at',
          'withdrawn_at',
          'source',
          'ip_address',
          'document_id',
          'document_kind',
          'document_version',
          'document_content_hash',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'auth:consent_event': {
        allowFields: [
          'id',
          'subject_ref',
          'organization_id',
          'consent_type',
          'action',
          'occurred_at',
          'source',
          'ip_address',
          'document_id',
          'document_kind',
          'document_version',
          'document_content_hash',
          'anonymized_at',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
