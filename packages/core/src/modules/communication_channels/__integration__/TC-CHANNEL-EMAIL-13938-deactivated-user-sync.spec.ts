import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

export const integrationMeta = { dependsOnModules: ['auth', 'communication_channels'] }

/**
 * TC-CHANNEL-EMAIL-13938 — deactivating a user (`PUT /api/auth/users` with
 * `isConfirmed: false`) pauses their personal communication channels while
 * leaving active colleagues' personal channels and tenant-wide shared channels
 * active and untouched.
 *
 * Source: https://github.com/open-mercato/open-mercato/issues/13938
 */
type ChannelRowState = {
  is_active: boolean
  status: string
  last_error: string | null
}

async function readChannelState(tenantId: string, channelId: string): Promise<ChannelRowState | null> {
  return withClient(async (client) => {
    const res = await client.query<ChannelRowState>(
      'select is_active, status, last_error from communication_channels where tenant_id = $1 and id = $2 and deleted_at is null',
      [tenantId, channelId],
    )
    return res.rows[0] ?? null
  })
}

test.describe('TC-CHANNEL-EMAIL-13938: deactivated user personal channels are paused', () => {
  test('deactivating a user pauses only their personal channel and preserves active and shared channels', async ({
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)

    const seedingAvailable = await isChannelSeedingAvailable(request, adminToken)
    test.skip(
      !seedingAvailable,
      'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; skipping channel deactivation assertions.',
    )

    const stamp = randomUUID().slice(0, 8)
    const password = `${randomUUID()}Aa1!`
    let roleId: string | null = null
    let deactivatedUserId: string | null = null
    let activeUserId: string | null = null
    let deactivatedToken: string | null = null
    let activeToken: string | null = null
    let deactivatedChannelId: string | null = null
    let activeChannelId: string | null = null
    let sharedChannelId: string | null = null

    try {
      roleId = await createRoleFixture(request, adminToken, {
        name: `qa-tc-13938-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: [
          'communication_channels.view',
          'communication_channels.connect_user_channel',
          'communication_channels.manage',
        ],
        organizations: [organizationId],
      })

      const deactivatedEmail = `qa-tc-13938-deact-${stamp}@test.invalid`
      const activeEmail = `qa-tc-13938-active-${stamp}@test.invalid`
      deactivatedUserId = await createUserFixture(request, adminToken, {
        email: deactivatedEmail,
        password,
        organizationId,
        roles: [roleId],
        name: 'QA 13938 Deactivated',
      })
      activeUserId = await createUserFixture(request, adminToken, {
        email: activeEmail,
        password,
        organizationId,
        roles: [roleId],
        name: 'QA 13938 Active',
      })

      deactivatedToken = await getAuthToken(request, deactivatedEmail, password)
      activeToken = await getAuthToken(request, activeEmail, password)

      deactivatedChannelId = await seedConnectedChannel(request, deactivatedToken, {
        displayName: `TC-13938 deactivated personal ${stamp}`,
        externalIdentifier: `tc-13938-deact-${stamp}@test.invalid`,
      })
      activeChannelId = await seedConnectedChannel(request, activeToken, {
        displayName: `TC-13938 active personal ${stamp}`,
        externalIdentifier: `tc-13938-active-${stamp}@test.invalid`,
      })
      sharedChannelId = await seedConnectedChannel(request, adminToken, {
        displayName: `TC-13938 shared ${stamp}`,
        externalIdentifier: `tc-13938-shared-${stamp}@test.invalid`,
        shared: true,
      })

      // Sanity check: all three channels start active and connected
      expect(await readChannelState(tenantId, deactivatedChannelId)).toMatchObject({
        is_active: true,
        status: 'connected',
      })
      expect(await readChannelState(tenantId, activeChannelId)).toMatchObject({
        is_active: true,
        status: 'connected',
      })
      expect(await readChannelState(tenantId, sharedChannelId)).toMatchObject({
        is_active: true,
        status: 'connected',
      })

      // Deactivate the user via PUT /api/auth/users
      const deactivateRes = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: adminToken,
        data: { id: deactivatedUserId, isConfirmed: false },
      })
      expect(deactivateRes.status(), 'PUT /api/auth/users (deactivate) should succeed').toBe(200)

      if (parseBooleanToken(process.env.AUTO_SPAWN_WORKERS ?? 'true') === false) {
        await drainIntegrationQueue('events')
      }

      // The deactivated user's personal channel must be paused by the subscriber
      await expect
        .poll(
          async () => readChannelState(tenantId, deactivatedChannelId!),
          { timeout: 15_000, message: 'deactivated user personal channel should be paused' },
        )
        .toMatchObject({
          is_active: false,
          last_error: 'user-deactivated',
        })

      // Active user's personal channel and shared channel must stay active
      expect(await readChannelState(tenantId, activeChannelId)).toMatchObject({
        is_active: true,
        status: 'connected',
      })
      expect(await readChannelState(tenantId, sharedChannelId)).toMatchObject({
        is_active: true,
        status: 'connected',
      })
    } finally {
      if (deactivatedChannelId) {
        await withClient(async (client) => {
          await client.query(
            'delete from communication_channels where tenant_id = $1 and id = $2',
            [tenantId, deactivatedChannelId],
          )
        }).catch(() => {})
      }
      await deleteChannelIfExists(request, activeToken, activeChannelId, { verify: true }).catch(() => {})
      if (sharedChannelId) {
        await withClient(async (client) => {
          await client.query(
            'delete from communication_channels where tenant_id = $1 and id = $2',
            [tenantId, sharedChannelId],
          )
        }).catch(() => {})
      }
      await deleteUserIfExists(request, adminToken, deactivatedUserId)
      await deleteUserIfExists(request, adminToken, activeUserId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
