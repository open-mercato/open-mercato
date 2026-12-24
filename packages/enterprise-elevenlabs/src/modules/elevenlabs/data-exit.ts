import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Enterprise `elevenlabs` module.
 *
 * Standard table-json export, with these exceptions:
 * - `elevenlabs:eleven_labs_webhook_route_key` is excluded: post-call webhook route keys are
 *   HMAC-derived URL credentials shared by every tenant of one ElevenLabs workspace.
 * - `elevenlabs:eleven_labs_agent_binding.route_key` is denied: the per-binding tool-route URL key.
 *
 * GDPR tenant return (default-deny projection) omits:
 * - `tenant_id` on every entity (scope root) and every `route_key`.
 * - `eleven_labs_agent_binding.config_snapshot`, `provisioned_tools`, `pending_tool_removals`,
 *   `provisioning_started_at`: an encrypted mirror of the remote agent configuration and remote
 *   tool ids, operational state with no tenant-authored content.
 * - `eleven_labs_conversation.context`, `invitee_ref`, `last_error`, `subject_note_claimed_at`: encrypted call
 *   context, the invitee access reference (link-token hash, user or API key id), unredacted runtime error
 *   text and the operational claim of the customer-note writer.
 * - `eleven_labs_webhook_receipt.tenant_id`: the idempotency ledger of provider deliveries returns only
 *   its delivery identifiers, status and timestamps.
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'elevenlabs:eleven_labs_webhook_route_key': {
      reason: 'Post-call webhook route keys are HMAC-derived URL credentials, excluded from tenant exports.',
    },
  },
  denyFields: {
    'elevenlabs:eleven_labs_agent_binding': ['route_key'],
  },
  gdprReturn: {
    entities: {
      'elevenlabs:eleven_labs_agent_binding': {
        allowFields: [
          'id',
          'organization_id',
          'key',
          'name',
          'ao_agent_id',
          'remote_agent_id',
          'remote_branch_id',
          'channels',
          'allowed_tools',
          'max_duration_seconds',
          'ring_timeout_seconds',
          'write_subject_note',
          'snapshot_version_id',
          'snapshot_fetched_at',
          'remote_updated_at',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'elevenlabs:eleven_labs_conversation': {
        allowFields: [
          'id',
          'organization_id',
          'binding_id',
          'agent_run_id',
          'phone_call_id',
          'remote_conversation_id',
          'channel',
          'status',
          'subject_entity_type',
          'subject_id',
          'invitee_kind',
          'deadline_at',
          'outcome',
          'requested_at',
          'answered_at',
          'ended_at',
          'subject_note_id',
          'created_at',
          'updated_at',
        ],
      },
      'elevenlabs:eleven_labs_webhook_receipt': {
        allowFields: [
          'id',
          'organization_id',
          'remote_conversation_id',
          'event_type',
          'received_at',
          'processed_at',
          'status',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
