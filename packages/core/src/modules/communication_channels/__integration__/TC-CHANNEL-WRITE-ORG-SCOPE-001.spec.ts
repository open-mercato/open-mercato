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
  purgeSeededInboundMessage,
  seedConnectedChannel,
  seedInboundMessage,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CHANNEL-WRITE-ORG-SCOPE-001 — Fail-closed selected-organization scoping
 * for communication_channels mutating/action routes (#5077).
 *
 * Covers:
 * 1. Malformed `om_selected_org` cookie rejected with 400 across all 15 routes.
 * 2. Real wrong-organization isolation: channels and a mapped thread created in
 *    organization B cannot be mutated/deleted/read by a multi-org admin whose
 *    selected org is A (all return 404, leaving org B records intact).
 * 3. Denied-organization, feature-denied & localized error boundaries: a
 *    principal lacking access to organization B gets localized 400
 *    (`Nieprawidłowy zakres organizacji`) from `resolveChannelRequestOrgScope`
 *    on `om_selected_org=B` (both admin delete and connect routes) and 404
 *    (`Nie znaleziono kanału`) on default org A; a principal allowed in org B
 *    without route features (`admin`, `assign`, `share_own_channel`) gets 403;
 *    malformed `om_selected_org` with `locale=pl` also returns localized 400
 *    (`Nieprawidłowy zakres organizacji`).
 * 4. Allowed cross-organization write: the multi-org admin (home org A, ACL
 *    [A, B]) selecting `om_selected_org=B` can reassign the org B thread (200)
 *    and delete the org B shared channel (204), proving selection overrides
 *    stale `auth.orgId` without bypassing scoping.
 */
test.describe('TC-CHANNEL-WRITE-ORG-SCOPE-001: channel write routes enforce selected org scope', () => {
  const UNKNOWN_CHANNEL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const UNKNOWN_THREAD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const MALFORMED_ORG_COOKIE = 'om_selected_org=not-a-valid-uuid'

  const CHANNEL_FEATURES = [
    'communication_channels.view',
    'communication_channels.manage',
    'communication_channels.admin',
    'communication_channels.assign',
    'communication_channels.connect_user_channel',
    'communication_channels.share_own_channel',
    'communication_channels.connect_tenant_channel',
    'communication_channels.channel.import_history',
    'communication_channels.channel.push.manage',
    'communication_channels.channel.inbound_sources.manage',
  ]

  const routes: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [
    { method: 'DELETE', path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}` },
    { method: 'DELETE', path: `/api/communication_channels/admin/channels/${UNKNOWN_CHANNEL_ID}` },
    { method: 'POST', path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/set-primary` },
    { method: 'POST', path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/poll-now` },
    {
      method: 'POST',
      path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/test-send`,
      body: { to: 'qa@example.com' },
    },
    {
      method: 'POST',
      path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/import-history`,
      body: { sinceDays: 1, maxMessages: 1 },
    },
    { method: 'POST', path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/disconnect` },
    { method: 'POST', path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/push/register` },
    {
      method: 'POST',
      path: '/api/communication_channels/channels/connect/credentials',
      body: { providerKey: 'imap', displayName: 'Test', credentials: {} },
    },
    {
      method: 'POST',
      path: '/api/communication_channels/channels/connect/tenant-credentials',
      body: { providerKey: 'fcm', displayName: 'Test', credentials: {} },
    },
    {
      method: 'PUT',
      path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/visibility`,
      body: { visibility: 'shared' },
    },
    {
      method: 'GET',
      path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/inbound-sources`,
    },
    {
      method: 'PUT',
      path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/inbound-sources`,
      body: { inboundSources: ['INBOX'] },
    },
    {
      method: 'PUT',
      path: `/api/communication_channels/threads/${UNKNOWN_THREAD_ID}/assign`,
      body: { assignedUserId: null },
    },
    {
      method: 'POST',
      path: '/api/communication_channels/send-as-user',
      body: {
        userChannelId: UNKNOWN_CHANNEL_ID,
        to: ['qa@example.com'],
        subject: 'Scope check',
        body: { plain: 'Scope check' },
      },
    },
  ]

  for (const route of routes) {
    test(`${route.method} ${route.path} rejects malformed om_selected_org with 400`, async ({ request }) => {
      const token = await getAuthToken(request)
      const response = await request.fetch(route.path, {
        method: route.method,
        headers: {
          Authorization: `Bearer ${token}`,
          Cookie: MALFORMED_ORG_COOKIE,
          ...(route.body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(route.body ? { data: route.body } : {}),
      })
      expect(response.status()).toBe(400)
    })
  }

  test('enforces wrong-org, denied-org, localized errors, and allowed cross-org writes on real fixtures', async ({
    request,
  }) => {
    test.slow()
    const stamp = Date.now()
    let superadminToken: string | null = null
    let otherOrgId: string | null = null
    let otherOrgRoleId: string | null = null
    let homeOnlyRoleId: string | null = null
    let multiOrgRoleId: string | null = null
    let viewOnlyRoleId: string | null = null
    let otherOrgUserId: string | null = null
    let homeOnlyUserId: string | null = null
    let multiOrgUserId: string | null = null
    let viewOnlyUserId: string | null = null
    let otherOrgToken: string | null = null
    let homeOnlyToken: string | null = null
    let multiOrgToken: string | null = null
    let viewOnlyToken: string | null = null
    let otherPersonalChannelId: string | null = null
    let otherSharedChannelId: string | null = null
    let otherSharedToDeleteId: string | null = null
    let otherInbound: { channelLinkId: string; messageId: string; conversationId: string } | null = null

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      const seedingAvailable = await isChannelSeedingAvailable(request, superadminToken)
      test.skip(
        !seedingAvailable,
        'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; cannot seed channels.',
      )

      const adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId: homeOrgId } = getTokenContext(adminToken)

      otherOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Channel Scope Org B ${stamp}`,
        tenantId,
      })

      otherOrgRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_ch_scope_b_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: otherOrgRoleId,
        features: CHANNEL_FEATURES,
        organizations: [otherOrgId],
      })

      homeOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_ch_scope_a_only_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: homeOnlyRoleId,
        features: CHANNEL_FEATURES,
        organizations: [homeOrgId],
      })

      multiOrgRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_ch_scope_multi_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: multiOrgRoleId,
        features: CHANNEL_FEATURES,
        organizations: [homeOrgId, otherOrgId],
      })

      viewOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_ch_scope_view_only_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: viewOnlyRoleId,
        features: ['communication_channels.view'],
        organizations: [otherOrgId],
      })

      const password = `QaPass!${stamp}`
      const otherEmail = `qa-ch-scope-b-${stamp}@acme.com`
      const homeOnlyEmail = `qa-ch-scope-a-only-${stamp}@acme.com`
      const multiEmail = `qa-ch-scope-multi-${stamp}@acme.com`
      const viewOnlyEmail = `qa-ch-scope-view-${stamp}@acme.com`

      otherOrgUserId = await createUserFixture(request, superadminToken, {
        email: otherEmail,
        password,
        organizationId: otherOrgId,
        roles: [otherOrgRoleId],
        name: 'QA Channel Scope Org B User',
      })
      homeOnlyUserId = await createUserFixture(request, superadminToken, {
        email: homeOnlyEmail,
        password,
        organizationId: homeOrgId,
        roles: [homeOnlyRoleId],
        name: 'QA Channel Scope Home Only User',
      })
      multiOrgUserId = await createUserFixture(request, superadminToken, {
        email: multiEmail,
        password,
        organizationId: homeOrgId,
        roles: [multiOrgRoleId],
        name: 'QA Channel Scope Multi Org User',
      })
      viewOnlyUserId = await createUserFixture(request, superadminToken, {
        email: viewOnlyEmail,
        password,
        organizationId: otherOrgId,
        roles: [viewOnlyRoleId],
        name: 'QA Channel Scope View Only User',
      })

      otherOrgToken = await getAuthToken(request, otherEmail, password)
      homeOnlyToken = await getAuthToken(request, homeOnlyEmail, password)
      multiOrgToken = await getAuthToken(request, multiEmail, password)
      viewOnlyToken = await getAuthToken(request, viewOnlyEmail, password)

      // Seed real channels and a mapped thread inside organization B.
      otherPersonalChannelId = await seedConnectedChannel(request, otherOrgToken, {
        displayName: `Scope B personal ${stamp}`,
      })
      otherSharedChannelId = await seedConnectedChannel(request, otherOrgToken, {
        displayName: `Scope B shared ${stamp}`,
        shared: true,
      })
      otherSharedToDeleteId = await seedConnectedChannel(request, otherOrgToken, {
        displayName: `Scope B shared delete ${stamp}`,
        shared: true,
      })
      otherInbound = await seedInboundMessage(request, otherOrgToken, {
        channelId: otherSharedChannelId,
        from: `sender-${stamp}@example.test`,
        subject: `Scope B thread ${stamp}`,
        bodyText: 'Org scope isolation probe',
        createThreadMapping: true,
      })
      const otherThreadId = otherInbound.messageId

      // 1. Wrong-org boundary: multi-org admin selecting org A cannot see/mutate org B records.
      const orgAHeaders = { Cookie: `om_selected_org=${homeOrgId}` }
      const wrongOrgChecks: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [
        { method: 'DELETE', path: `/api/communication_channels/admin/channels/${otherSharedChannelId}` },
        { method: 'DELETE', path: `/api/communication_channels/channels/${otherSharedChannelId}` },
        { method: 'DELETE', path: `/api/communication_channels/channels/${otherPersonalChannelId}` },
        { method: 'POST', path: `/api/communication_channels/channels/${otherSharedChannelId}/set-primary` },
        { method: 'POST', path: `/api/communication_channels/channels/${otherSharedChannelId}/poll-now` },
        {
          method: 'POST',
          path: `/api/communication_channels/channels/${otherSharedChannelId}/test-send`,
          body: { to: 'qa@example.com' },
        },
        {
          method: 'POST',
          path: `/api/communication_channels/channels/${otherSharedChannelId}/import-history`,
          body: { sinceDays: 1, maxMessages: 1 },
        },
        { method: 'POST', path: `/api/communication_channels/channels/${otherSharedChannelId}/disconnect` },
        { method: 'POST', path: `/api/communication_channels/channels/${otherSharedChannelId}/push/register` },
        {
          method: 'PUT',
          path: `/api/communication_channels/channels/${otherSharedChannelId}/visibility`,
          body: { visibility: 'shared' },
        },
        { method: 'GET', path: `/api/communication_channels/channels/${otherSharedChannelId}/inbound-sources` },
        {
          method: 'PUT',
          path: `/api/communication_channels/channels/${otherSharedChannelId}/inbound-sources`,
          body: { inboundSources: ['INBOX'] },
        },
        {
          method: 'PUT',
          path: `/api/communication_channels/threads/${otherThreadId}/assign`,
          body: { assignedUserId: null },
        },
        {
          method: 'POST',
          path: '/api/communication_channels/send-as-user',
          body: {
            userChannelId: otherPersonalChannelId,
            to: ['qa@example.com'],
            subject: 'Cross-org probe',
            body: { plain: 'Should be blocked' },
          },
        },
      ]

      for (const check of wrongOrgChecks) {
        const res = await apiRequest(request, check.method, check.path, {
          token: multiOrgToken,
          headers: orgAHeaders,
          data: check.body,
        })
        expect(res.status(), `wrong-org ${check.method} ${check.path} should return 404`).toBe(404)
      }

      // 2. Denied-org boundary: home-only user selecting org B triggers `selectionRejected`
      //    and fails closed with localized 400 from `resolveChannelRequestOrgScope`.
      const deniedHeaders = { Cookie: `locale=pl; om_selected_org=${otherOrgId}` }
      const deniedDelete = await apiRequest(
        request,
        'DELETE',
        `/api/communication_channels/admin/channels/${otherSharedChannelId}`,
        { token: homeOnlyToken, headers: deniedHeaders },
      )
      expect(deniedDelete.status(), 'home-only actor selecting org B should return 400').toBe(400)
      expect(await readJsonSafe<{ error?: string }>(deniedDelete)).toMatchObject({
        error: 'Nieprawidłowy zakres organizacji',
      })

      for (const connectPath of [
        '/api/communication_channels/channels/connect/credentials',
        '/api/communication_channels/channels/connect/tenant-credentials',
      ]) {
        const deniedConnect = await apiRequest(request, 'POST', connectPath, {
          token: homeOnlyToken,
          headers: deniedHeaders,
          data: { providerKey: 'imap', displayName: 'Denied', credentials: {} },
        })
        expect(deniedConnect.status(), `denied connect ${connectPath} should return 400`).toBe(400)
        expect(await readJsonSafe<{ error?: string }>(deniedConnect)).toMatchObject({
          error: 'Nieprawidłowy zakres organizacji',
        })
      }

      // Malformed om_selected_org with locale=pl returns localized 400 from the route helper.
      const localizedBadScope = await apiRequest(
        request,
        'POST',
        '/api/communication_channels/send-as-user',
        {
          token: homeOnlyToken,
          headers: { Cookie: `locale=pl; ${MALFORMED_ORG_COOKIE}` },
          data: {
            userChannelId: otherPersonalChannelId,
            to: ['qa@example.com'],
            subject: 'Localized scope check',
            body: { plain: 'Check' },
          },
        },
      )
      expect(localizedBadScope.status()).toBe(400)
      expect(await readJsonSafe<{ error?: string }>(localizedBadScope)).toMatchObject({
        error: 'Nieprawidłowy zakres organizacji',
      })

      // Home-only user under default org A gets localized 404 for org B channel (both admin delete and send-as-user).
      const homeOnlyNotFound = await apiRequest(
        request,
        'DELETE',
        `/api/communication_channels/admin/channels/${otherSharedChannelId}`,
        { token: homeOnlyToken, headers: { Cookie: 'locale=pl' } },
      )
      expect(homeOnlyNotFound.status()).toBe(404)
      expect(await readJsonSafe<{ error?: string }>(homeOnlyNotFound)).toMatchObject({
        error: 'Nie znaleziono kanału',
      })

      const homeOnlySendNotFound = await apiRequest(
        request,
        'POST',
        '/api/communication_channels/send-as-user',
        {
          token: homeOnlyToken,
          headers: { Cookie: 'locale=pl' },
          data: {
            userChannelId: otherPersonalChannelId,
            to: ['qa@example.com'],
            subject: 'Localized missing channel check',
            body: { plain: 'Check' },
          },
        },
      )
      expect(homeOnlySendNotFound.status()).toBe(404)
      expect(await readJsonSafe<{ error?: string }>(homeOnlySendNotFound)).toMatchObject({
        error: 'Nie znaleziono kanału',
      })

      // 2b. Feature-denied boundary: an actor allowed in org B but lacking route features is refused with 403.
      const orgBHeaders = { Cookie: `om_selected_org=${otherOrgId}` }
      const featureDeniedChecks: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [
        { method: 'DELETE', path: `/api/communication_channels/admin/channels/${otherSharedChannelId}` },
        {
          method: 'PUT',
          path: `/api/communication_channels/threads/${otherThreadId}/assign`,
          body: { assignedUserId: otherOrgUserId },
        },
        {
          method: 'PUT',
          path: `/api/communication_channels/channels/${otherSharedChannelId}/visibility`,
          body: { visibility: 'shared' },
        },
      ]
      for (const check of featureDeniedChecks) {
        const res = await apiRequest(request, check.method, check.path, {
          token: viewOnlyToken,
          headers: orgBHeaders,
          data: check.body,
        })
        expect(res.status(), `feature-denied ${check.method} ${check.path} should return 403`).toBe(403)
      }

      // 3. Allowed cross-org boundary: multi-org admin selecting org B can act on org B records.
      const allowedAssign = await apiRequest(
        request,
        'PUT',
        `/api/communication_channels/threads/${otherThreadId}/assign`,
        {
          token: multiOrgToken,
          headers: orgBHeaders,
          data: { assignedUserId: otherOrgUserId },
        },
      )
      expect(
        allowedAssign.status(),
        'multi-org admin selecting org B should reassign org B thread (200)',
      ).toBe(200)
      expect(await readJsonSafe<{ assignedUserId?: string | null }>(allowedAssign)).toMatchObject({
        assignedUserId: otherOrgUserId,
      })

      // Prove org B shared channel survived all wrong-org/denied attempts above, then delete it via org B selection.
      const allowedDelete = await apiRequest(
        request,
        'DELETE',
        `/api/communication_channels/admin/channels/${otherSharedToDeleteId}`,
        { token: multiOrgToken, headers: orgBHeaders },
      )
      expect(
        allowedDelete.status(),
        'multi-org admin selecting org B should delete org B shared channel (204)',
      ).toBe(204)
      const repeatDelete = await apiRequest(
        request,
        'DELETE',
        `/api/communication_channels/admin/channels/${otherSharedToDeleteId}`,
        { token: multiOrgToken, headers: orgBHeaders },
      )
      expect(repeatDelete.status(), 'deleted org B channel should now return 404').toBe(404)
      otherSharedToDeleteId = null
    } finally {
      await purgeSeededInboundMessage(request, otherOrgToken, otherSharedChannelId, otherInbound)
      await deleteChannelIfExists(request, otherOrgToken, otherSharedToDeleteId, { shared: true })
      await deleteChannelIfExists(request, otherOrgToken, otherSharedChannelId, { shared: true })
      await deleteChannelIfExists(request, otherOrgToken, otherPersonalChannelId)
      await deleteUserIfExists(request, superadminToken, otherOrgUserId)
      await deleteUserIfExists(request, superadminToken, homeOnlyUserId)
      await deleteUserIfExists(request, superadminToken, multiOrgUserId)
      await deleteUserIfExists(request, superadminToken, viewOnlyUserId)
      await deleteRoleIfExists(request, superadminToken, otherOrgRoleId)
      await deleteRoleIfExists(request, superadminToken, homeOnlyRoleId)
      await deleteRoleIfExists(request, superadminToken, multiOrgRoleId)
      await deleteRoleIfExists(request, superadminToken, viewOnlyRoleId)
      await deleteOrganizationIfExists(request, superadminToken, otherOrgId)
    }
  })
})
