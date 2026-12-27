import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  deleteChannelIfExists,
  ingestInboundChatMessage,
  isChannelSeedingAvailable,
  purgeSeededInboundMessage,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

export const integrationMeta = {
  dependsOnModules: ['communication_channels', 'messages'],
}

test('TC-CHANNEL-REACTION-READ-001: reactions require canonical message read access and enrich readable public threads', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  test.skip(!(await isChannelSeedingAvailable(request, adminToken)), 'Channel seeding is not enabled')
  const { tenantId, userId: adminUserId } = getTokenScope(adminToken)
  const stamp = randomUUID()
  let actor: ScopedActor | null = null
  let channelId: string | null = null
  let messageId: string | null = null
  let seeded: { channelLinkId: string; messageId: string; conversationId: string } | null = null
  try {
    actor = await createMultiOrgAdmin(request, {
      label: 'reaction-reader',
      features: ['messages.view', 'communication_channels.view', 'communication_channels.react'],
    })
    const { token, selectedOrgHeaders } = actor
    channelId = await seedConnectedChannel(request, adminToken, {
      displayName: `Reaction read ${stamp}`, providerFlavor: 'chat',
    })
    const ingested = await ingestInboundChatMessage(request, adminToken, {
      channelId,
      senderIdentifier: `sender-${stamp}`,
      senderDisplayName: 'Reaction test sender',
      body: 'A shared channel message',
      externalMessageId: `message-${stamp}`,
      externalConversationId: `inbound-seed:${stamp}`,
    })
    messageId = expectId(ingested.messageId, 'Inbound message must be created')
    seeded = {
      messageId,
      channelLinkId: expectId(ingested.channelLinkId, 'Inbound channel link must be created'),
      conversationId: expectId(ingested.conversationId, 'Inbound conversation must be created'),
    }
    await withClient(async (client) => {
      await client.query('update communication_channels set user_id = null where id = $1 and tenant_id = $2', [channelId, tenantId])
      await client.query('update channel_thread_mappings set assigned_user_id = null where channel_id = $1 and tenant_id = $2', [channelId, tenantId])
      await client.query('update external_conversations set assigned_user_id = null where channel_id = $1 and tenant_id = $2', [channelId, tenantId])
    })

    const reactionPath = `/api/communication_channels/messages/${messageId}/reactions`
    const unknownAdd = await apiRequest(request, 'POST', `/api/communication_channels/messages/${randomUUID()}/reactions`, {
      token, data: { emoji: '👎' },
    })
    const unknownRemove = await apiRequest(request, 'DELETE', `/api/communication_channels/messages/${randomUUID()}/reactions/${randomUUID()}`, {
      token,
    })
    expect(unknownAdd.status()).toBe(404)
    expect(unknownRemove.status()).toBe(404)
    const unknownAddBody = await readJsonSafe(unknownAdd)
    const unknownRemoveBody = await readJsonSafe(unknownRemove)

    // Authorized non-participant reader can read and react, and sees _reactions (#10388).
    const readable = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, { token })
    expect(readable.status()).toBe(200)
    const added = await apiRequest(request, 'POST', reactionPath, { token, data: { emoji: '👍' } })
    expect(added.status()).toBe(201)
    const reactionId = expectId((await readJsonSafe<{ id?: string }>(added))?.id, 'Reaction must be created')

    const otherOrgAdd = await apiRequest(request, 'POST', reactionPath, {
      token, headers: selectedOrgHeaders, data: { emoji: '👎' },
    })
    expect(otherOrgAdd.status()).toBe(404)
    expect(await readJsonSafe(otherOrgAdd)).toEqual(unknownAddBody)
    const otherOrgRemove = await apiRequest(request, 'DELETE', `${reactionPath}/${reactionId}`, {
      token, headers: selectedOrgHeaders,
    })
    expect(otherOrgRemove.status()).toBe(404)
    expect(await readJsonSafe(otherOrgRemove)).toEqual(unknownRemoveBody)

    const detailAfterAdd = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, { token })
    expect(detailAfterAdd.status()).toBe(200)
    const detailBody = await readJsonSafe<{ _reactions?: Array<{ emoji: string; count: number; reactedByMe: boolean; myReactionId: string | null }> }>(detailAfterAdd)
    expect(detailBody?._reactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ emoji: '👍', count: 1, reactedByMe: true, myReactionId: reactionId }),
      ]),
    )

    // Row 7 / #7671: soft-deleted (disconnected) channel revokes canonical read access → masked 404 (not 409) for POST and DELETE.
    await withClient(async (client) => {
      await client.query('update communication_channels set deleted_at = now() where id = $1 and tenant_id = $2', [channelId, tenantId])
    })
    const disconnectedDetail = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, { token })
    expect(disconnectedDetail.status()).toBe(403)
    const disconnectedAdd = await apiRequest(request, 'POST', reactionPath, { token, data: { emoji: '👎' } })
    expect(disconnectedAdd.status()).toBe(404)
    expect(await readJsonSafe(disconnectedAdd)).toEqual(unknownAddBody)
    const disconnectedRemove = await apiRequest(request, 'DELETE', `${reactionPath}/${reactionId}`, { token })
    expect(disconnectedRemove.status()).toBe(404)
    expect(await readJsonSafe(disconnectedRemove)).toEqual(unknownRemoveBody)

    // Restore channel, remove thread mapping → canonical read access denied → masked 404 (not 409) for POST and DELETE.
    let savedMappings: Array<{
      id: string
      message_thread_id: string
      external_conversation_id: string
      channel_id: string
      provider_key: string
      external_thread_ref: string
      assigned_user_id: string | null
      tenant_id: string
      organization_id: string | null
      created_at: Date
      updated_at: Date
    }> = []
    await withClient(async (client) => {
      await client.query('update communication_channels set deleted_at = null where id = $1 and tenant_id = $2', [channelId, tenantId])
      const existingMappings = await client.query<{
        id: string
        message_thread_id: string
        external_conversation_id: string
        channel_id: string
        provider_key: string
        external_thread_ref: string
        assigned_user_id: string | null
        tenant_id: string
        organization_id: string | null
        created_at: Date
        updated_at: Date
      }>(
        'select id, message_thread_id, external_conversation_id, channel_id, provider_key, external_thread_ref, assigned_user_id, tenant_id, organization_id, created_at, updated_at from channel_thread_mappings where channel_id = $1 and tenant_id = $2',
        [channelId, tenantId],
      )
      savedMappings = existingMappings.rows
      await client.query('delete from channel_thread_mappings where channel_id = $1 and tenant_id = $2', [channelId, tenantId])
    })
    try {
      const unmappedDetail = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, { token })
      expect(unmappedDetail.status()).toBe(403)
      const unmappedAdd = await apiRequest(request, 'POST', reactionPath, { token, data: { emoji: '👎' } })
      expect(unmappedAdd.status()).toBe(404)
      expect(await readJsonSafe(unmappedAdd)).toEqual(unknownAddBody)
      const unmappedRemove = await apiRequest(request, 'DELETE', `${reactionPath}/${reactionId}`, { token })
      expect(unmappedRemove.status()).toBe(404)
      expect(await readJsonSafe(unmappedRemove)).toEqual(unknownRemoveBody)
    } finally {
      await withClient(async (client) => {
        for (const row of savedMappings) {
          await client.query(
            'insert into channel_thread_mappings (id, message_thread_id, external_conversation_id, channel_id, provider_key, external_thread_ref, assigned_user_id, tenant_id, organization_id, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) on conflict (id) do nothing',
            [
              row.id,
              row.message_thread_id,
              row.external_conversation_id,
              row.channel_id,
              row.provider_key,
              row.external_thread_ref,
              row.assigned_user_id,
              row.tenant_id,
              row.organization_id,
              row.created_at,
              row.updated_at,
            ],
          )
        }
      })
    }

    // Internal message → masked 404 for POST and DELETE.
    await withClient(async (client) => {
      await client.query('update messages set visibility = $1 where id = $2 and tenant_id = $3', ['internal', messageId, tenantId])
    })
    const unreadable = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, { token })
    expect(unreadable.status()).toBe(403)
    const deniedAdd = await apiRequest(request, 'POST', reactionPath, { token, data: { emoji: '👎' } })
    expect(deniedAdd.status()).toBe(404)
    expect(await readJsonSafe(deniedAdd)).toEqual(unknownAddBody)
    const deniedRemove = await apiRequest(request, 'DELETE', `${reactionPath}/${reactionId}`, { token })
    expect(deniedRemove.status()).toBe(404)
    expect(await readJsonSafe(deniedRemove)).toEqual(unknownRemoveBody)
    await withClient(async (client) => {
      const reactions = await client.query<{ id: string }>('select id from message_reactions where message_id = $1', [messageId])
      expect(reactions.rows.map((row) => row.id)).toEqual([reactionId])
      await client.query('update messages set visibility = $1 where id = $2 and tenant_id = $3', ['public', messageId, tenantId])
    })
    const removed = await apiRequest(request, 'DELETE', `${reactionPath}/${reactionId}`, { token })
    expect(removed.status()).toBe(204)
  } finally {
    if (channelId) {
      await withClient(async (client) => {
        await client.query('update communication_channels set deleted_at = null, user_id = $1 where id = $2 and tenant_id = $3', [adminUserId, channelId, tenantId])
        if (messageId) await client.query('delete from message_reactions where message_id = $1', [messageId])
      })
    }
    await purgeSeededInboundMessage(request, adminToken, channelId, seeded)
    await deleteChannelIfExists(request, adminToken, channelId)
    await actor?.cleanup()
  }
})
