import type { EntityManager } from '@mikro-orm/postgresql'
import { emitCommunicationChannelsEvent } from '../events'

export interface MarkChannelRequiresReauthInput {
  channelId: string
  tenantId: string
  organizationId?: string | null
  reason: string
}

export interface MarkChannelRequiresReauthResult {
  matched: boolean
  emitAfterCommit: () => Promise<void>
}

type ReturnedRow = {
  id: string
  provider_key: string
  channel_type: string
  organization_id: string | null
}

/**
 * Conditionally mark a live channel as `requires_reauth` on the caller's
 * transaction-bound EntityManager and bump `lifecycle_generation` in the same
 * SQL UPDATE. A disconnected or deleted channel is never overwritten into
 * `requires_reauth`.
 *
 * Callers MUST invoke `emitAfterCommit()` only after their transaction commits.
 */
export async function markChannelRequiresReauth(
  em: EntityManager,
  input: MarkChannelRequiresReauthInput,
): Promise<MarkChannelRequiresReauthResult> {
  const rows = await em.getConnection().execute<ReturnedRow[]>(
    `update "communication_channels"
        set "status" = 'requires_reauth',
            "last_error" = ?,
            "lifecycle_generation" = "lifecycle_generation" + 1,
            "updated_at" = now()
      where "id" = ?
        and "tenant_id" = ?
        and "deleted_at" is null
        and "is_active" = true
        and "status" in ('connected', 'error')
      returning "id", "provider_key", "channel_type", "organization_id"`,
    [input.reason, input.channelId, input.tenantId],
  )

  const row = rows[0]
  if (!row) {
    return {
      matched: false,
      emitAfterCommit: async () => {},
    }
  }

  return {
    matched: true,
    emitAfterCommit: async () => {
      await emitCommunicationChannelsEvent(
        'communication_channels.channel.requires_reauth',
        {
          channelId: row.id,
          providerKey: row.provider_key,
          channelType: row.channel_type,
          reason: input.reason,
          tenantId: input.tenantId,
          organizationId: row.organization_id ?? input.organizationId ?? null,
        },
        {
          persistent: true,
          tenantId: input.tenantId,
          organizationId: row.organization_id ?? input.organizationId ?? null,
        },
      )
    },
  }
}
