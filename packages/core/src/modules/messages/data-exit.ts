import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

const MESSAGE_ACTION_DATA_ALLOWED_PATHS = ['primaryActionId', 'expiresAt']

export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'messages:message_access_token': {
      reason: 'External message access tokens are bearer credentials excluded from tenant exports.',
    },
  },
  denyFields: {
    'messages:message': ['external_email_hash'],
    'messages:message_recipient': ['email_claimed_at'],
    'messages:message_external_recipient_day': ['recipient_hash'],
    'messages:message_external_participant': ['email_hash'],
  },
  gdprReturn: {
    entities: {
      'messages:message': {
        allowFields: [
          'id',
          'organization_id',
          'type',
          'thread_id',
          'parent_message_id',
          'sender_user_id',
          'subject',
          'body',
          'body_format',
          'priority',
          'status',
          'is_draft',
          'sent_at',
          'action_taken',
          'action_taken_by_user_id',
          'action_taken_at',
          'send_via_email',
          'visibility',
          'source_entity_type',
          'source_entity_id',
          'external_email',
          'external_name',
          'email_send_separately',
          'email_delivery_route',
          'scheduled_at',
          'scheduled_release_attempts',
          'sender_channel_id',
          'external_email_sent_at',
          'external_email_failed_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          action_data: [...MESSAGE_ACTION_DATA_ALLOWED_PATHS],
        },
      },
      'messages:message_recipient': {
        allowFields: [
          'id',
          'message_id',
          'recipient_user_id',
          'recipient_type',
          'status',
          'read_at',
          'archived_at',
          'deleted_at',
          'email_sent_at',
          'email_delivered_at',
          'email_opened_at',
          'email_failed_at',
          'created_at',
        ],
      },
      'messages:message_channel_inbox_state': {
        allowFields: [
          'id',
          'organization_id',
          'message_id',
          'recipient_user_id',
          'status',
          'read_at',
          'archived_at',
          'deleted_at',
          'created_at',
          'updated_at',
        ],
      },
      'messages:message_object': {
        allowFields: [
          'id',
          'message_id',
          'entity_module',
          'entity_type',
          'entity_id',
          'action_required',
          'action_type',
          'action_label',
          'created_at',
        ],
      },
      'messages:message_confirmation': {
        allowFields: [
          'id',
          'organization_id',
          'message_id',
          'confirmed',
          'confirmed_by_user_id',
          'confirmed_at',
          'created_at',
          'updated_at',
        ],
      },
      'messages:message_external_recipient_day': {
        allowFields: [
          'id',
          'utc_day',
          'created_at',
        ],
      },
      'messages:message_external_email_window': {
        allowFields: [
          'id',
          'scope',
          'subject_id',
          'window_start',
          'count',
          'created_at',
          'updated_at',
        ],
      },
      'messages:message_external_participant': {
        allowFields: [
          'id',
          'organization_id',
          'message_id',
          'role',
          'email',
          'name',
          'delivery_status',
          'next_attempt_at',
          'sent_at',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
