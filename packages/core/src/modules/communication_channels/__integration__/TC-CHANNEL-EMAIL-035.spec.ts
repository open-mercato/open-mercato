import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'

/**
 * TC-CHANNEL-EMAIL-035 — each mailbox channel has its own credentials row (#11702).
 *
 * Two mailboxes of one provider connected by one user must not share a
 * `credentialsRef`, and reconnecting one must leave the other's reference alone.
 */
async function readCredentialsRef(request: APIRequestContext, token: string, channelId: string): Promise<string> {
  const response = await apiRequest(request, 'GET', `/api/communication_channels/channels/${channelId}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ credentialsRef?: string | null }>(response)
  expect(body?.credentialsRef, 'a connected mailbox links a credentials row').toBeTruthy()
  return body?.credentialsRef as string
}

test.describe('TC-CHANNEL-EMAIL-035: per-mailbox credentials', () => {
  test('a second mailbox gets its own credentials row and a reconnect keeps both', async ({ request }) => {
    let token: string | null = null
    const channelIds: string[] = []
    try {
      token = await getAuthToken(request, 'admin')
      test.skip(
        !(await isChannelSeedingAvailable(request, token)),
        'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; cannot seed a connected channel.',
      )
      const stamp = Date.now()
      const firstMailbox = `first-${stamp}@test-seed.local`

      const firstId = await seedConnectedChannel(request, token, { externalIdentifier: firstMailbox })
      channelIds.push(firstId)
      const firstRef = await readCredentialsRef(request, token, firstId)

      const secondId = await seedConnectedChannel(request, token, {
        externalIdentifier: `second-${stamp}@test-seed.local`,
      })
      channelIds.push(secondId)
      const secondRef = await readCredentialsRef(request, token, secondId)

      expect(secondRef).not.toBe(firstRef)
      expect(await readCredentialsRef(request, token, firstId)).toBe(firstRef)

      const reconnectedId = await seedConnectedChannel(request, token, { externalIdentifier: firstMailbox })
      expect(reconnectedId).toBe(firstId)
      expect(await readCredentialsRef(request, token, firstId)).toBe(firstRef)
      expect(await readCredentialsRef(request, token, secondId)).toBe(secondRef)
    } finally {
      for (const channelId of channelIds) await deleteChannelIfExists(request, token, channelId)
    }
  })
})
