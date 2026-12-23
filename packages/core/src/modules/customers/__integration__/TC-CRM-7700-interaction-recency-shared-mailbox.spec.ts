import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { withInteractionPrivacyFixture } from '@open-mercato/core/helpers/integration/interactionFixtures'

export const integrationMeta = { dependsOnModules: ['communication_channels'] }

const sharedMailboxEmailAt = '2025-03-02T10:00:00.000Z'
const privateEmailAt = '2025-03-03T10:00:00.000Z'
const mailboxOwnerFeatures = ['communication_channels.connect_user_channel', 'communication_channels.share_own_channel']

test.describe('TC-CRM-7700: last contact respects shared mailboxes', () => {
  test('sharing one mailbox leaves its owner’s newer private mailbox hidden and revocation takes effect on the next read', async ({ request }) => {
    const seedingAvailable = await isChannelSeedingAvailable(request, await getAuthToken(request, 'admin'))
    test.skip(!seedingAvailable, 'OM_ENABLE_TEST_CHANNEL_SEEDING is required to seed personal mailboxes.')

    await withInteractionPrivacyFixture(request, { ownerFeatures: mailboxOwnerFeatures }, async ({ owner, personId, createContact, expectContact }) => {
      const channels: string[] = []
      const seedMailboxEmail = async (occurredAt: string) => {
        const channelId = await seedConnectedChannel(request, owner.token, {
          externalIdentifier: `recency-${randomUUID()}@test-seed.local`,
        })
        channels.push(channelId)
        const interactionId = await createContact('email', occurredAt)
        const linked = await withClient((client) => client.query(
          `update customer_interactions set channel_id = $1
           where id = $2 and entity_id = $3 and tenant_id = $4 and organization_id = $5
             and author_user_id = $6 and interaction_type = 'email' and visibility = 'private'`,
          [channelId, interactionId, personId, owner.tenantId, owner.homeOrgId, owner.userId],
        ))
        expect(linked.rowCount).toBe(1)
        return channelId
      }

      try {
        const sharedChannelId = await seedMailboxEmail(sharedMailboxEmailAt)
        const privateChannelId = await seedMailboxEmail(privateEmailAt)
        expect(privateChannelId).not.toBe(sharedChannelId)
        const setVisibility = async (visibility: 'shared' | 'private') => {
          const response = await apiRequest(request, 'PUT', `/api/communication_channels/channels/${sharedChannelId}/visibility`, {
            token: owner.token, data: { visibility },
          })
          expect(response.status()).toBe(200)
        }

        await expectContact('coworker', null)
        try {
          await setVisibility('shared')
          await Promise.all([
            expectContact('coworker', sharedMailboxEmailAt),
            expectContact('apiKey', null),
            expectContact('owner', privateEmailAt),
          ])
        } finally {
          await setVisibility('private')
        }
        await expectContact('coworker', null)
      } finally {
        for (const channelId of channels) await deleteChannelIfExists(request, owner.token, channelId, { verify: true })
      }
    })
  })
})
