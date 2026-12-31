import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['channel_expo'],
}

/**
 * TC-CHANNEL-WRITE-ORG-SCOPE-002 — Tenant-wide push channel write and delete
 * require unrestricted access to all organizations (#14666).
 *
 * Covers:
 * 1. An unrestricted all-org admin connects a tenant-wide Expo push channel
 *    (`organizationId = null`) with dummy credentials (network-free, no push sent).
 * 2. An admin limited to a single organization (O2) cannot replace the tenant push
 *    channel via `POST /api/communication_channels/channels/connect/tenant-credentials`
 *    (403) or delete it via `DELETE /api/communication_channels/admin/channels/:id`
 *    (403), both under their allowed org and with a forged `om_selected_org=__all__`.
 * 3. The same org-limited admin cannot mutate the org-less channel via `poll-now`,
 *    `test-send`, `import-history`, `push/register`, or `PUT inbound-sources` (403),
 *    and still receives 400 when selecting the forbidden org O1.
 * 4. A split-role admin (all-org read role + O2-limited admin role) also receives
 *    403 on tenant-wide connect and delete.
 * 5. The tenant push channel keeps its original display name for an O1 admin, while
 *    the unrestricted admin selecting O2 can still rotate/replace (201, same channel
 *    id) and delete (204) it.
 * 6. When test channel seeding is enabled, the O2-limited admin can still delete a
 *    shared channel scoped to O2 (204).
 */
test.describe('TC-CHANNEL-WRITE-ORG-SCOPE-002: tenant-wide push channel writes require all-org access (#14666)', () => {
  const CHANNEL_ADMIN_FEATURES = [
    'communication_channels.view',
    'communication_channels.manage',
    'communication_channels.admin',
    'communication_channels.connect_user_channel',
    'communication_channels.connect_tenant_channel',
    'communication_channels.channel.import_history',
    'communication_channels.channel.push.manage',
    'communication_channels.channel.inbound_sources.manage',
  ]

  test('blocks org-limited and split-role admins from replacing or deleting tenant push channel while keeping all-org admin and org-scoped shared delete working', async ({
    request,
  }) => {
    test.slow()
    const stamp = `${Date.now()}-${randomInt(100_000)}`
    let superadminToken: string | null = null
    let orgBId: string | null = null
    let allOrgsRoleId: string | null = null
    let orgBOnlyRoleId: string | null = null
    let allOrgsViewRoleId: string | null = null
    let allOrgsUserId: string | null = null
    let orgBOnlyUserId: string | null = null
    let splitRoleUserId: string | null = null
    let allOrgsToken: string | null = null
    let orgBOnlyToken: string | null = null
    let splitRoleToken: string | null = null
    let expoChannelId: string | null = null
    let orgBSharedChannelId: string | null = null

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      const adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId: orgAId } = getTokenContext(adminToken)

      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Push Scope Org B ${stamp}`,
        tenantId,
      })

      allOrgsRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_push_all_orgs_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: allOrgsRoleId,
        features: CHANNEL_ADMIN_FEATURES,
        organizations: null,
      })

      orgBOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_push_orgb_only_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBOnlyRoleId,
        features: CHANNEL_ADMIN_FEATURES,
        organizations: [orgBId],
      })

      allOrgsViewRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_push_all_view_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: allOrgsViewRoleId,
        features: ['communication_channels.view'],
        organizations: null,
      })

      const password = `QaPass!${stamp}`
      const allOrgsEmail = `qa-push-all-${stamp}@acme.com`
      const orgBOnlyEmail = `qa-push-orgb-${stamp}@acme.com`
      const splitRoleEmail = `qa-push-split-${stamp}@acme.com`

      allOrgsUserId = await createUserFixture(request, superadminToken, {
        email: allOrgsEmail,
        password,
        organizationId: orgAId,
        roles: [allOrgsRoleId],
        name: 'QA Push All Orgs Admin',
      })
      orgBOnlyUserId = await createUserFixture(request, superadminToken, {
        email: orgBOnlyEmail,
        password,
        organizationId: orgBId,
        roles: [orgBOnlyRoleId],
        name: 'QA Push Org B Admin',
      })
      splitRoleUserId = await createUserFixture(request, superadminToken, {
        email: splitRoleEmail,
        password,
        organizationId: orgBId,
        roles: [allOrgsViewRoleId, orgBOnlyRoleId],
        name: 'QA Push Split Role Admin',
      })

      allOrgsToken = await getAuthToken(request, allOrgsEmail, password)
      orgBOnlyToken = await getAuthToken(request, orgBOnlyEmail, password)
      splitRoleToken = await getAuthToken(request, splitRoleEmail, password)

      // 1. Unrestricted admin connects tenant-wide Expo push channel (organizationId = null).
      const originalName = `QA Tenant Expo ${stamp}`
      const connectRes = await apiRequest(
        request,
        'POST',
        '/api/communication_channels/channels/connect/tenant-credentials',
        {
          token: allOrgsToken,
          data: {
            providerKey: 'expo',
            displayName: originalName,
            credentials: { accessToken: `dummy-expo-token-a-${stamp}` },
          },
        },
      )
      expect(connectRes.status(), 'all-org admin connecting Expo push channel should return 201').toBe(201)
      const connectBody = await readJsonSafe<{ channelId?: string }>(connectRes)
      expect(typeof connectBody?.channelId).toBe('string')
      expoChannelId = connectBody!.channelId!

      // 2. Org-limited admin (O2 only) cannot replace or delete the tenant push channel,
      //    nor mutate it via sibling channel-action routes (default org or forged __all__).
      for (const headers of [{ Cookie: `om_selected_org=${orgBId}` }, { Cookie: 'om_selected_org=__all__' }]) {
        const label = headers.Cookie

        const replaceRes = await apiRequest(
          request,
          'POST',
          '/api/communication_channels/channels/connect/tenant-credentials',
          {
            token: orgBOnlyToken,
            headers,
            data: {
              providerKey: 'expo',
              displayName: `Hijacked Expo ${stamp}`,
              credentials: { accessToken: `dummy-expo-token-b-${stamp}` },
            },
          },
        )
        expect(replaceRes.status(), `org-limited admin replace (${label}) must return 403`).toBe(403)

        const deleteRes = await apiRequest(
          request,
          'DELETE',
          `/api/communication_channels/admin/channels/${expoChannelId}`,
          { token: orgBOnlyToken, headers },
        )
        expect(deleteRes.status(), `org-limited admin delete (${label}) must return 403`).toBe(403)

        const pollRes = await apiRequest(
          request,
          'POST',
          `/api/communication_channels/channels/${expoChannelId}/poll-now`,
          { token: orgBOnlyToken, headers },
        )
        expect(pollRes.status(), `org-limited admin poll-now (${label}) must return 403`).toBe(403)

        const testSendRes = await apiRequest(
          request,
          'POST',
          `/api/communication_channels/channels/${expoChannelId}/test-send`,
          { token: orgBOnlyToken, headers, data: { to: 'ExponentPushToken[dummy]' } },
        )
        expect(testSendRes.status(), `org-limited admin test-send (${label}) must return 403`).toBe(403)

        const importRes = await apiRequest(
          request,
          'POST',
          `/api/communication_channels/channels/${expoChannelId}/import-history`,
          { token: orgBOnlyToken, headers, data: { sinceDays: 1, maxMessages: 1 } },
        )
        expect(importRes.status(), `org-limited admin import-history (${label}) must return 403`).toBe(403)

        const pushRegRes = await apiRequest(
          request,
          'POST',
          `/api/communication_channels/channels/${expoChannelId}/push/register`,
          { token: orgBOnlyToken, headers },
        )
        expect(pushRegRes.status(), `org-limited admin push/register (${label}) must return 403`).toBe(403)

        const inboundRes = await apiRequest(
          request,
          'PUT',
          `/api/communication_channels/channels/${expoChannelId}/inbound-sources`,
          { token: orgBOnlyToken, headers, data: { inboundSources: ['INBOX'] } },
        )
        expect(inboundRes.status(), `org-limited admin PUT inbound-sources (${label}) must return 403`).toBe(403)
      }

      // Control: selecting forbidden org O1 still fails closed with 400.
      const forbiddenOrgRes = await apiRequest(
        request,
        'POST',
        '/api/communication_channels/channels/connect/tenant-credentials',
        {
          token: orgBOnlyToken,
          headers: { Cookie: `om_selected_org=${orgAId}` },
          data: {
            providerKey: 'expo',
            displayName: `Forbidden Org Expo ${stamp}`,
            credentials: { accessToken: `dummy-expo-token-forbidden-${stamp}` },
          },
        },
      )
      expect(forbiddenOrgRes.status(), 'org-limited admin selecting forbidden org O1 should return 400').toBe(400)

      // 3. Split-role admin (all-org view + O2-limited admin) is also denied with 403.
      const splitConnectRes = await apiRequest(
        request,
        'POST',
        '/api/communication_channels/channels/connect/tenant-credentials',
        {
          token: splitRoleToken,
          headers: { Cookie: `om_selected_org=${orgBId}` },
          data: {
            providerKey: 'expo',
            displayName: `Split Hijack Expo ${stamp}`,
            credentials: { accessToken: `dummy-expo-token-split-${stamp}` },
          },
        },
      )
      expect(splitConnectRes.status(), 'split-role admin tenant connect must return 403').toBe(403)

      const splitDeleteRes = await apiRequest(
        request,
        'DELETE',
        `/api/communication_channels/admin/channels/${expoChannelId}`,
        { token: splitRoleToken, headers: { Cookie: `om_selected_org=${orgBId}` } },
      )
      expect(splitDeleteRes.status(), 'split-role admin tenant delete must return 403').toBe(403)

      const splitInboundRes = await apiRequest(
        request,
        'PUT',
        `/api/communication_channels/channels/${expoChannelId}/inbound-sources`,
        {
          token: splitRoleToken,
          headers: { Cookie: `om_selected_org=${orgBId}` },
          data: { inboundSources: ['INBOX'] },
        },
      )
      expect(
        splitInboundRes.status(),
        'split-role admin PUT inbound-sources (no metadata requireFeatures) must return 403',
      ).toBe(403)

      // 4. Verify the tenant push channel is untouched when listed from O1.
      const listAfterDenied = await apiRequest(request, 'GET', '/api/communication_channels/channels', {
        token: allOrgsToken,
        headers: { Cookie: `om_selected_org=${orgAId}` },
      })
      expect(listAfterDenied.status()).toBe(200)
      const listBody = await readJsonSafe<{ items?: Array<{ id: string; displayName: string }> }>(listAfterDenied)
      const listedChannel = (listBody?.items ?? []).find((item) => item.id === expoChannelId)
      expect(listedChannel, 'tenant push channel should remain intact after limited-admin attempts').toBeTruthy()
      expect(listedChannel?.displayName).toBe(originalName)

      // 5. Unrestricted admin selecting a single org (O2) keeps key rotation and delete access.
      const rotatedName = `QA Tenant Expo Rotated ${stamp}`
      const rotateRes = await apiRequest(
        request,
        'POST',
        '/api/communication_channels/channels/connect/tenant-credentials',
        {
          token: allOrgsToken,
          headers: { Cookie: `om_selected_org=${orgBId}` },
          data: {
            providerKey: 'expo',
            displayName: rotatedName,
            credentials: { accessToken: `dummy-expo-token-rotated-${stamp}` },
          },
        },
      )
      expect(rotateRes.status(), 'all-org admin rotating Expo from selected org O2 should return 201').toBe(201)
      const rotateBody = await readJsonSafe<{ channelId?: string }>(rotateRes)
      expect(rotateBody?.channelId).toBe(expoChannelId)

      const deleteOkRes = await apiRequest(
        request,
        'DELETE',
        `/api/communication_channels/admin/channels/${expoChannelId}`,
        { token: allOrgsToken, headers: { Cookie: `om_selected_org=${orgBId}` } },
      )
      expect(deleteOkRes.status(), 'all-org admin deleting Expo from selected org O2 should return 204').toBe(204)
      expoChannelId = null

      // 6. Org-limited admin still deletes a shared channel owned by their allowed organization O2.
      if (await isChannelSeedingAvailable(request, superadminToken)) {
        orgBSharedChannelId = await seedConnectedChannel(request, orgBOnlyToken, {
          displayName: `QA Org B Shared ${stamp}`,
          shared: true,
        })
        const deleteOrgSharedRes = await apiRequest(
          request,
          'DELETE',
          `/api/communication_channels/admin/channels/${orgBSharedChannelId}`,
          { token: orgBOnlyToken, headers: { Cookie: `om_selected_org=${orgBId}` } },
        )
        expect(
          deleteOrgSharedRes.status(),
          'org-limited admin should still delete an org-scoped shared channel in their allowed org (204)',
        ).toBe(204)
        orgBSharedChannelId = null
      }
    } finally {
      await deleteChannelIfExists(request, allOrgsToken ?? superadminToken, expoChannelId, { shared: true })
      await deleteChannelIfExists(request, orgBOnlyToken ?? superadminToken, orgBSharedChannelId, { shared: true })
      await deleteUserIfExists(request, superadminToken, splitRoleUserId)
      await deleteUserIfExists(request, superadminToken, orgBOnlyUserId)
      await deleteUserIfExists(request, superadminToken, allOrgsUserId)
      await deleteRoleIfExists(request, superadminToken, allOrgsViewRoleId)
      await deleteRoleIfExists(request, superadminToken, orgBOnlyRoleId)
      await deleteRoleIfExists(request, superadminToken, allOrgsRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
    }
  })
})
