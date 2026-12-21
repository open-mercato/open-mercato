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
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'

/**
 * TC-PRIVACY-CASCADE-001: Deleting a staff user through the admin API disconnects
 * their connected communication channel, clears its `credentials_ref`, and hard-deletes
 * all per-user `integration_credentials` rows for that user while leaving a second
 * user's channel and per-user credentials unchanged.
 *
 * Source: .ai/specs/GDPR/2026-11-16-privacy-coverage.md (Phase 1 / Integration Coverage)
 */

export const integrationMeta = {
  dependsOnModules: ['auth', 'communication_channels', 'integrations'],
}

type ChannelRow = {
  id: string
  user_id: string | null
  status: string
  is_active: boolean
  is_primary: boolean
  credentials_ref: string | null
  last_error: string | null
  deleted_at: Date | null
}

type CredentialRow = {
  id: string
  user_id: string | null
  deleted_at: Date | null
}

async function readChannelRow(channelId: string): Promise<ChannelRow | null> {
  return withClient(async (client) => {
    const res = await client.query<ChannelRow>(
      `select id, user_id, status, is_active, is_primary, credentials_ref, last_error, deleted_at
         from communication_channels
        where id = $1`,
      [channelId],
    )
    return res.rows[0] ?? null
  })
}

async function readUserCredentialRows(tenantId: string, userId: string): Promise<CredentialRow[]> {
  return withClient(async (client) => {
    const res = await client.query<CredentialRow>(
      `select id, user_id, deleted_at
         from integration_credentials
        where tenant_id = $1 and user_id = $2`,
      [tenantId, userId],
    )
    return res.rows
  })
}

async function countCredentialById(credentialId: string): Promise<number> {
  return withClient(async (client) => {
    const res = await client.query<{ count: string }>(
      'select count(*)::text as count from integration_credentials where id = $1',
      [credentialId],
    )
    return Number(res.rows[0]?.count ?? 0)
  })
}

async function countUserById(userId: string): Promise<number> {
  return withClient(async (client) => {
    const res = await client.query<{ count: string }>(
      'select count(*)::text as count from users where id = $1',
      [userId],
    )
    return Number(res.rows[0]?.count ?? 0)
  })
}

test.describe('TC-PRIVACY-CASCADE-001: staff delete disconnects channels and deletes per-user credentials', () => {
  test('disconnects deleted staff user channel and hard-deletes per-user credentials while preserving control user', async ({
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)

    test.skip(
      !(await isChannelSeedingAvailable(request, adminToken)),
      'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in the target app',
    )

    const stamp = randomUUID().replace(/-/g, '').slice(0, 12)
    const password = `PrivacyCascade001-${stamp}!`
    const targetEmail = `qa-privacy-cascade-001-target-${stamp}@example.test`
    const controlEmail = `qa-privacy-cascade-001-control-${stamp}@example.test`

    let roleId: string | null = null
    let targetUserId: string | null = null
    let controlUserId: string | null = null
    let targetToken: string | null = null
    let controlToken: string | null = null
    let targetChannelId: string | null = null
    let controlChannelId: string | null = null

    try {
      // 1. Create a shared fixture role with per-user channel permissions and two staff users.
      roleId = await createRoleFixture(request, adminToken, {
        name: `privacy-cascade-001-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: [
          'communication_channels.view',
          'communication_channels.connect_user_channel',
        ],
        organizations: [organizationId],
      })

      targetUserId = await createUserFixture(request, adminToken, {
        email: targetEmail,
        password,
        organizationId,
        roles: [roleId],
        name: `Privacy Cascade Target ${stamp}`,
      })
      controlUserId = await createUserFixture(request, adminToken, {
        email: controlEmail,
        password,
        organizationId,
        roles: [roleId],
        name: `Privacy Cascade Control ${stamp}`,
      })

      targetToken = await getAuthToken(request, targetEmail, password)
      controlToken = await getAuthToken(request, controlEmail, password)

      // 2. Connect a per-user channel (writing a per-user integration_credentials row) for each user.
      targetChannelId = await seedConnectedChannel(request, targetToken, {
        displayName: `TC-PRIVACY-CASCADE-001 Target ${stamp}`,
        externalIdentifier: `cascade-001-target-${stamp}@test-seed.local`,
      })
      controlChannelId = await seedConnectedChannel(request, controlToken, {
        displayName: `TC-PRIVACY-CASCADE-001 Control ${stamp}`,
        externalIdentifier: `cascade-001-control-${stamp}@test-seed.local`,
      })

      // Precondition verification (API + DB).
      const targetChannelApiBefore = await apiRequest(
        request,
        'GET',
        `/api/communication_channels/channels/${encodeURIComponent(targetChannelId)}`,
        { token: targetToken },
      )
      expect(targetChannelApiBefore.status(), 'target user should read own connected channel').toBe(200)

      const controlChannelApiBefore = await apiRequest(
        request,
        'GET',
        `/api/communication_channels/channels/${encodeURIComponent(controlChannelId)}`,
        { token: controlToken },
      )
      expect(controlChannelApiBefore.status(), 'control user should read own connected channel').toBe(200)

      const targetChannelBefore = await readChannelRow(targetChannelId)
      const controlChannelBefore = await readChannelRow(controlChannelId)
      expect(targetChannelBefore, 'target channel row must exist before delete').not.toBeNull()
      expect(controlChannelBefore, 'control channel row must exist before delete').not.toBeNull()
      expect(targetChannelBefore!.user_id).toBe(targetUserId)
      expect(targetChannelBefore!.status).toBe('connected')
      expect(targetChannelBefore!.is_active).toBe(true)
      expect(targetChannelBefore!.credentials_ref, 'target channel must persist credentials_ref').toBeTruthy()
      expect(controlChannelBefore!.user_id).toBe(controlUserId)
      expect(controlChannelBefore!.status).toBe('connected')
      expect(controlChannelBefore!.is_active).toBe(true)
      expect(controlChannelBefore!.credentials_ref, 'control channel must persist credentials_ref').toBeTruthy()

      const targetCredsBefore = await readUserCredentialRows(tenantId, targetUserId)
      const controlCredsBefore = await readUserCredentialRows(tenantId, controlUserId)
      expect(targetCredsBefore.length, 'target user should have at least one per-user credential row').toBeGreaterThanOrEqual(1)
      expect(
        targetCredsBefore.some((row) => row.id === targetChannelBefore!.credentials_ref && row.deleted_at === null),
        'target channel credentials_ref must point to an active per-user integration_credentials row',
      ).toBe(true)
      expect(controlCredsBefore.length, 'control user should have at least one per-user credential row').toBeGreaterThanOrEqual(1)
      expect(
        controlCredsBefore.some((row) => row.id === controlChannelBefore!.credentials_ref && row.deleted_at === null),
        'control channel credentials_ref must point to an active per-user integration_credentials row',
      ).toBe(true)

      // 3. Delete the target staff user through the real admin API and drain the events queue.
      const deleteRes = await apiRequest(
        request,
        'DELETE',
        `/api/auth/users?id=${encodeURIComponent(targetUserId)}`,
        { token: adminToken },
      )
      expect(deleteRes.status(), 'DELETE /api/auth/users should return 200').toBe(200)
      await expect(deleteRes.json()).resolves.toMatchObject({ ok: true })

      await drainIntegrationQueue('events')

      // 4. Verify target user is gone, target channel is disconnected, and no per-user credential remains.
      expect(await countUserById(targetUserId), 'deleted staff user row must be removed').toBe(0)

      await expect
        .poll(async () => (await readChannelRow(targetChannelId as string))?.status ?? null, {
          timeout: 15_000,
          message: 'target communication_channel should reach disconnected status via auth.user.deleted subscriber',
        })
        .toBe('disconnected')

      const targetChannelAfter = await readChannelRow(targetChannelId)
      expect(targetChannelAfter).not.toBeNull()
      expect(targetChannelAfter!.status).toBe('disconnected')
      expect(targetChannelAfter!.is_active).toBe(false)
      expect(targetChannelAfter!.is_primary).toBe(false)
      expect(targetChannelAfter!.credentials_ref).toBeNull()
      expect(targetChannelAfter!.last_error).toBe('user-deleted')

      const targetCredsAfter = await readUserCredentialRows(tenantId, targetUserId)
      expect(
        targetCredsAfter,
        'no integration_credentials rows (active or soft-deleted) may remain for the deleted staff user',
      ).toEqual([])
      expect(
        await countCredentialById(targetChannelBefore!.credentials_ref as string),
        'target channel credential row must be hard-deleted',
      ).toBe(0)

      // 5. Positive isolation control: second user's channel and per-user credential remain unchanged.
      const controlChannelApiAfter = await apiRequest(
        request,
        'GET',
        `/api/communication_channels/channels/${encodeURIComponent(controlChannelId)}`,
        { token: controlToken },
      )
      expect(controlChannelApiAfter.status(), 'control user channel API should remain accessible').toBe(200)
      const controlApiBody = await readJsonSafe<{ isActive?: boolean; credentialsRef?: string | null }>(
        controlChannelApiAfter,
      )
      expect(controlApiBody?.isActive).toBe(true)
      expect(controlApiBody?.credentialsRef).toBe(controlChannelBefore!.credentials_ref)

      const controlChannelAfter = await readChannelRow(controlChannelId)
      expect(controlChannelAfter).not.toBeNull()
      expect(controlChannelAfter!.status).toBe('connected')
      expect(controlChannelAfter!.is_active).toBe(true)
      expect(controlChannelAfter!.credentials_ref).toBe(controlChannelBefore!.credentials_ref)
      expect(controlChannelAfter!.last_error).toBe(controlChannelBefore!.last_error)

      const controlCredsAfter = await readUserCredentialRows(tenantId, controlUserId)
      expect(controlCredsAfter.length).toBe(controlCredsBefore.length)
      expect(
        controlCredsAfter.some((row) => row.id === controlChannelBefore!.credentials_ref && row.deleted_at === null),
        'control user per-user credential row must remain active and intact',
      ).toBe(true)
    } finally {
      await deleteChannelIfExists(request, controlToken, controlChannelId)
      await deleteChannelIfExists(request, adminToken, targetChannelId)

      const channelIds = [targetChannelId, controlChannelId].filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      )
      const userIds = [targetUserId, controlUserId].filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      )
      if (channelIds.length > 0 || userIds.length > 0) {
        await withClient(async (client) => {
          if (channelIds.length > 0) {
            await client.query('delete from communication_channels where id = any($1::uuid[])', [channelIds])
          }
          if (userIds.length > 0) {
            await client.query(
              'delete from integration_credentials where tenant_id = $1 and user_id = any($2::uuid[])',
              [tenantId, userIds],
            )
          }
        }).catch(() => undefined)
      }

      await deleteUserIfExists(request, adminToken, targetUserId)
      await deleteUserIfExists(request, adminToken, controlUserId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
