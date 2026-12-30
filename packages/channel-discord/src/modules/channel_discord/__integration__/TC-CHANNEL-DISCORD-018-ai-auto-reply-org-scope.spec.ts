import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteUserAclInDb,
  setUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const CHANNEL_DISCORD_FEATURES = ['channel_discord.view', 'channel_discord.configure']

async function insertDiscordChannelInDb(input: {
  id: string
  tenantId: string
  organizationId: string | null
  userId: string | null
  displayName: string
  aiAutoReplyEnabled: boolean
  aiAgentId?: string
}): Promise<void> {
  const channelState = JSON.stringify({
    aiAutoReplyEnabled: input.aiAutoReplyEnabled,
    ...(input.aiAgentId ? { aiAgentId: input.aiAgentId } : {}),
  })
  await withClient(async (client) => {
    const visibility = input.userId == null ? 'shared' : 'private'
    await client.query(
      `insert into communication_channels (
        id, provider_key, channel_type, display_name, is_active,
        user_id, is_primary, visibility, status, channel_state,
        lifecycle_generation, tenant_id, organization_id, created_at, updated_at
      ) values (
        $1, 'discord', 'discord', $2, true,
        $3, false, $4, 'connected', $5::jsonb,
        0, $6, $7, now(), now()
      )`,
      [input.id, input.displayName, input.userId, visibility, channelState, input.tenantId, input.organizationId],
    )
  })
}

async function readChannelStateInDb(
  channelId: string,
  tenantId: string,
): Promise<{ aiAutoReplyEnabled?: boolean; aiAgentId?: string } | null> {
  return withClient(async (client) => {
    const res = await client.query<{ channel_state: { aiAutoReplyEnabled?: boolean; aiAgentId?: string } | null }>(
      'select channel_state from communication_channels where id = $1 and tenant_id = $2',
      [channelId, tenantId],
    )
    return res.rows[0]?.channel_state ?? null
  })
}

async function requestAiAutoReply(
  request: APIRequestContext,
  method: 'GET' | 'PUT',
  channelId: string,
  options: { token: string; selectedOrgId?: string; data?: Record<string, unknown> },
) {
  const path = `/api/channel_discord/channels/${encodeURIComponent(channelId)}/ai-auto-reply`
  if (options.selectedOrgId !== undefined) {
    return apiRequestWithSelectedOrg(request, method, path, {
      token: options.token,
      selectedOrgId: options.selectedOrgId,
      data: options.data,
    })
  }
  return apiRequest(request, method, path, {
    token: options.token,
    data: options.data,
  })
}

/**
 * TC-CHANNEL-DISCORD-018: Discord channel AI auto-reply authorized organization scope
 *
 * Verifies that GET and PUT `/api/channel_discord/channels/[id]/ai-auto-reply`
 * enforce the caller's authorized selected organization scope rather than raw
 * home `auth.orgId`:
 * 1. Authorized non-home selected organization succeeds for an in-scope channel
 *    and masks an out-of-scope home-organization channel with 404.
 * 2. Unauthorized or stale organization selections fail closed with 422
 *    `organization_selection_invalid` (clearing `om_selected_org` on GET only).
 * 3. Feature-scope-restricted actors (`channel_discord.*` only in Org B,
 *    `communication_channels.manage` only in Org A) succeed on Org B's channel,
 *    cannot borrow Org A's `communication_channels.manage` for a shared channel
 *    under Org B, fail closed with 403 when selecting Org A, and never fall back
 *    to home Org A without a cookie.
 * 4. Explicitly empty organization scope (`organizations: []`) returns 403.
 * 5. Unrestricted superadmin can manage tenant-wide and org-scoped channels under
 *    all-organizations scope and fails closed with 422 on a stale org selection.
 */
test.describe('TC-CHANNEL-DISCORD-018: channel_discord ai-auto-reply authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces authorized organization scope on GET and PUT with 403/404/422 fail-closed boundaries', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const suffix = randomUUID().slice(0, 8)
    const password = `QaValid1!${suffix}`
    const staleOrgId = randomUUID()

    const organizationIds: string[] = []
    const roleIds: string[] = []
    const userIds: string[] = []
    const userAclUserIds: string[] = []
    const channelIds: string[] = []

    try {
      const orgAId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA Discord 018 Org A ${suffix}`,
      })
      organizationIds.push(orgAId)

      const orgBId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA Discord 018 Org B ${suffix}`,
      })
      organizationIds.push(orgBId)

      const orgCId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA Discord 018 Org C ${suffix}`,
      })
      organizationIds.push(orgCId)

      // 1. Dual-org actor: home org = Org A, allowed in [Org A, Org B].
      const dualRoleName = `qa_discord_018_dual_${suffix}`
      const dualRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: dualRoleName,
      })
      roleIds.push(dualRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: dualRoleId,
        features: CHANNEL_DISCORD_FEATURES,
        organizations: [orgAId, orgBId],
      })
      const dualEmail = `qa-discord-018-dual-${suffix}@example.test`
      const dualUserId = await createUserFixture(request, superadminToken, {
        email: dualEmail,
        password,
        organizationId: orgAId,
        roles: [dualRoleName],
        name: `QA Discord 018 Dual ${suffix}`,
      })
      userIds.push(dualUserId)
      const dualToken = await getAuthToken(request, dualEmail, password)

      // 2. Feature-scope-restricted actor: home org = Org A; channel_discord.* ONLY in Org B,
      // communication_channels.manage ONLY in Org A.
      const splitDiscordRoleName = `qa_discord_018_split_discord_${suffix}`
      const splitDiscordRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: splitDiscordRoleName,
      })
      roleIds.push(splitDiscordRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: splitDiscordRoleId,
        features: CHANNEL_DISCORD_FEATURES,
        organizations: [orgBId],
      })

      const splitOtherRoleName = `qa_discord_018_split_other_${suffix}`
      const splitOtherRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: splitOtherRoleName,
      })
      roleIds.push(splitOtherRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: splitOtherRoleId,
        features: ['communication_channels.manage'],
        organizations: [orgAId],
      })

      const splitEmail = `qa-discord-018-split-${suffix}@example.test`
      const splitUserId = await createUserFixture(request, superadminToken, {
        email: splitEmail,
        password,
        organizationId: orgAId,
        roles: [splitDiscordRoleName, splitOtherRoleName],
        name: `QA Discord 018 Split ${suffix}`,
      })
      userIds.push(splitUserId)
      const splitToken = await getAuthToken(request, splitEmail, password)

      // 3. Empty-scope actor: home org = Org A, organizations = [].
      const emptyEmail = `qa-discord-018-empty-${suffix}@example.test`
      const emptyUserId = await createUserFixture(request, superadminToken, {
        email: emptyEmail,
        password,
        organizationId: orgAId,
        roles: [],
        name: `QA Discord 018 Empty ${suffix}`,
      })
      userIds.push(emptyUserId)
      userAclUserIds.push(emptyUserId)
      await setUserAclInDb({
        userId: emptyUserId,
        tenantId,
        features: CHANNEL_DISCORD_FEATURES,
        organizations: [],
      })
      const emptyToken = await getAuthToken(request, emptyEmail, password)

      // 4. All-orgs Discord actor with Org-A-only communication_channels.manage:
      // must NOT borrow Org-A-only manage grant under __all__ for a tenant-wide shared channel.
      const allOrgsDiscordRoleName = `qa_discord_018_allorgs_discord_${suffix}`
      const allOrgsDiscordRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: allOrgsDiscordRoleName,
      })
      roleIds.push(allOrgsDiscordRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: allOrgsDiscordRoleId,
        features: CHANNEL_DISCORD_FEATURES,
        organizations: null,
      })
      const allOrgsEmail = `qa-discord-018-allorgs-${suffix}@example.test`
      const allOrgsUserId = await createUserFixture(request, superadminToken, {
        email: allOrgsEmail,
        password,
        organizationId: orgAId,
        roles: [allOrgsDiscordRoleName, splitOtherRoleName],
        name: `QA Discord 018 AllOrgs ${suffix}`,
      })
      userIds.push(allOrgsUserId)
      const allOrgsToken = await getAuthToken(request, allOrgsEmail, password)

      // Seed Discord channels in Org A (home), Org B (non-home), and tenant-wide shared (organization_id = NULL).
      const dualOrgAChannelId = randomUUID()
      const dualOrgBChannelId = randomUUID()
      const splitOrgAChannelId = randomUUID()
      const splitOrgBChannelId = randomUUID()
      const sharedTenantChannelId = randomUUID()
      const emptyOrgAChannelId = randomUUID()
      channelIds.push(
        dualOrgAChannelId,
        dualOrgBChannelId,
        splitOrgAChannelId,
        splitOrgBChannelId,
        sharedTenantChannelId,
        emptyOrgAChannelId,
      )

      await insertDiscordChannelInDb({
        id: dualOrgAChannelId,
        tenantId,
        organizationId: orgAId,
        userId: dualUserId,
        displayName: `Dual Org A Bot ${suffix}`,
        aiAutoReplyEnabled: true,
        aiAgentId: 'channel_discord.auto_reply',
      })
      await insertDiscordChannelInDb({
        id: dualOrgBChannelId,
        tenantId,
        organizationId: orgBId,
        userId: dualUserId,
        displayName: `Dual Org B Bot ${suffix}`,
        aiAutoReplyEnabled: true,
        aiAgentId: 'channel_discord.auto_reply',
      })
      await insertDiscordChannelInDb({
        id: splitOrgAChannelId,
        tenantId,
        organizationId: orgAId,
        userId: splitUserId,
        displayName: `Split Org A Bot ${suffix}`,
        aiAutoReplyEnabled: true,
        aiAgentId: 'channel_discord.auto_reply',
      })
      await insertDiscordChannelInDb({
        id: splitOrgBChannelId,
        tenantId,
        organizationId: orgBId,
        userId: splitUserId,
        displayName: `Split Org B Bot ${suffix}`,
        aiAutoReplyEnabled: true,
        aiAgentId: 'channel_discord.auto_reply',
      })
      await insertDiscordChannelInDb({
        id: sharedTenantChannelId,
        tenantId,
        organizationId: null,
        userId: null,
        displayName: `Shared Tenant Bot ${suffix}`,
        aiAutoReplyEnabled: true,
        aiAgentId: 'channel_discord.auto_reply',
      })
      await insertDiscordChannelInDb({
        id: emptyOrgAChannelId,
        tenantId,
        organizationId: orgAId,
        userId: emptyUserId,
        displayName: `Empty Org A Bot ${suffix}`,
        aiAutoReplyEnabled: true,
        aiAgentId: 'channel_discord.auto_reply',
      })

      // --- 1. Dual-org actor selecting Org B ---
      const dualGetOrgB = await requestAiAutoReply(request, 'GET', dualOrgBChannelId, {
        token: dualToken,
        selectedOrgId: orgBId,
      })
      expect(dualGetOrgB.status(), 'GET Org B channel under Org B selection should return 200').toBe(200)
      expect(await readJsonSafe<Record<string, unknown>>(dualGetOrgB)).toMatchObject({
        channelId: dualOrgBChannelId,
        aiAutoReplyEnabled: true,
      })

      const dualPutOrgB = await requestAiAutoReply(request, 'PUT', dualOrgBChannelId, {
        token: dualToken,
        selectedOrgId: orgBId,
        data: { aiAutoReplyEnabled: false },
      })
      expect(dualPutOrgB.status(), 'PUT Org B channel under Org B selection should return 200').toBe(200)
      expect(await readJsonSafe<Record<string, unknown>>(dualPutOrgB)).toMatchObject({
        channelId: dualOrgBChannelId,
        aiAutoReplyEnabled: false,
        aiAgentId: null,
      })
      expect(await readChannelStateInDb(dualOrgBChannelId, tenantId)).toMatchObject({
        aiAutoReplyEnabled: false,
      })

      // Out-of-scope home Org A channel must be masked with 404 while Org B is selected.
      const dualGetOrgAUnderOrgB = await requestAiAutoReply(request, 'GET', dualOrgAChannelId, {
        token: dualToken,
        selectedOrgId: orgBId,
      })
      expect(dualGetOrgAUnderOrgB.status(), 'GET home Org A channel while Org B is selected must return 404').toBe(404)

      const dualPutOrgAUnderOrgB = await requestAiAutoReply(request, 'PUT', dualOrgAChannelId, {
        token: dualToken,
        selectedOrgId: orgBId,
        data: { aiAutoReplyEnabled: false },
      })
      expect(dualPutOrgAUnderOrgB.status(), 'PUT home Org A channel while Org B is selected must return 404').toBe(404)
      expect(await readChannelStateInDb(dualOrgAChannelId, tenantId)).toMatchObject({
        aiAutoReplyEnabled: true,
        aiAgentId: 'channel_discord.auto_reply',
      })

      // --- 2. Unauthorized Org C / stale UUID selection -> 422 organization_selection_invalid ---
      const dualGetUnauthorizedOrg = await requestAiAutoReply(request, 'GET', dualOrgAChannelId, {
        token: dualToken,
        selectedOrgId: orgCId,
      })
      expect(dualGetUnauthorizedOrg.status(), 'GET with unauthorized selected org must return 422').toBe(422)
      expect(await readJsonSafe<Record<string, unknown>>(dualGetUnauthorizedOrg)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(dualGetUnauthorizedOrg.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      const dualPutUnauthorizedOrg = await requestAiAutoReply(request, 'PUT', dualOrgAChannelId, {
        token: dualToken,
        selectedOrgId: orgCId,
        data: { aiAutoReplyEnabled: false },
      })
      expect(dualPutUnauthorizedOrg.status(), 'PUT with unauthorized selected org must return 422').toBe(422)
      expect(await readJsonSafe<Record<string, unknown>>(dualPutUnauthorizedOrg)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(dualPutUnauthorizedOrg.headers()['set-cookie']).toBeUndefined()

      const dualPutStaleOrg = await requestAiAutoReply(request, 'PUT', dualOrgAChannelId, {
        token: dualToken,
        selectedOrgId: staleOrgId,
        data: { aiAutoReplyEnabled: false },
      })
      expect(dualPutStaleOrg.status(), 'PUT with stale nonexistent selected org must return 422').toBe(422)
      expect(await readJsonSafe<Record<string, unknown>>(dualPutStaleOrg)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(await readChannelStateInDb(dualOrgAChannelId, tenantId)).toMatchObject({
        aiAutoReplyEnabled: true,
      })

      // --- 3. Feature-scope-restricted actor (channel_discord.* ONLY in Org B, manage ONLY in Org A) ---
      const splitGetOrgB = await requestAiAutoReply(request, 'GET', splitOrgBChannelId, {
        token: splitToken,
        selectedOrgId: orgBId,
      })
      expect(splitGetOrgB.status(), 'Feature-scoped GET in granted Org B should return 200').toBe(200)

      const splitPutOrgB = await requestAiAutoReply(request, 'PUT', splitOrgBChannelId, {
        token: splitToken,
        selectedOrgId: orgBId,
        data: { aiAutoReplyEnabled: false },
      })
      expect(splitPutOrgB.status(), 'Feature-scoped PUT in granted Org B should return 200').toBe(200)
      expect(await readChannelStateInDb(splitOrgBChannelId, tenantId)).toMatchObject({
        aiAutoReplyEnabled: false,
      })

      // Selecting granted Org B must NOT allow reading or mutating home Org A's channel.
      const splitGetOrgAUnderOrgB = await requestAiAutoReply(request, 'GET', splitOrgAChannelId, {
        token: splitToken,
        selectedOrgId: orgBId,
      })
      expect(splitGetOrgAUnderOrgB.status(), 'Feature-scoped GET of home Org A channel under Org B must return 404').toBe(404)

      const splitPutOrgAUnderOrgB = await requestAiAutoReply(request, 'PUT', splitOrgAChannelId, {
        token: splitToken,
        selectedOrgId: orgBId,
        data: { aiAutoReplyEnabled: false },
      })
      expect(splitPutOrgAUnderOrgB.status(), 'Feature-scoped PUT of home Org A channel under Org B must return 404').toBe(404)
      expect(await readChannelStateInDb(splitOrgAChannelId, tenantId)).toMatchObject({
        aiAutoReplyEnabled: true,
      })

      // Selecting Org B must NOT borrow communication_channels.manage from home Org A on a shared channel.
      const splitPutSharedUnderOrgB = await requestAiAutoReply(request, 'PUT', sharedTenantChannelId, {
        token: splitToken,
        selectedOrgId: orgBId,
        data: { aiAutoReplyEnabled: false },
      })
      expect(
        splitPutSharedUnderOrgB.status(),
        'PUT on shared channel under Org B must not borrow communication_channels.manage from home Org A',
      ).toBe(404)
      expect(await readChannelStateInDb(sharedTenantChannelId, tenantId)).toMatchObject({
        aiAutoReplyEnabled: true,
      })

      // Selecting Org A (where actor lacks channel_discord.*) must return 403.
      const splitGetOrgAUnderOrgA = await requestAiAutoReply(request, 'GET', splitOrgAChannelId, {
        token: splitToken,
        selectedOrgId: orgAId,
      })
      expect(splitGetOrgAUnderOrgA.status(), 'Feature-scoped GET under Org A without grant must return 403').toBe(403)

      const splitPutOrgAUnderOrgA = await requestAiAutoReply(request, 'PUT', splitOrgAChannelId, {
        token: splitToken,
        selectedOrgId: orgAId,
        data: { aiAutoReplyEnabled: false },
      })
      expect(splitPutOrgAUnderOrgA.status(), 'Feature-scoped PUT under Org A without grant must return 403').toBe(403)

      // Without an om_selected_org cookie, actor must NOT fall back to home Org A.
      const splitPutOrgANoCookie = await requestAiAutoReply(request, 'PUT', splitOrgAChannelId, {
        token: splitToken,
        data: { aiAutoReplyEnabled: false },
      })
      expect(
        [403, 404],
        'Feature-scoped PUT of home Org A channel with no cookie must fail closed (403/404)',
      ).toContain(splitPutOrgANoCookie.status())
      expect(await readChannelStateInDb(splitOrgAChannelId, tenantId)).toMatchObject({
        aiAutoReplyEnabled: true,
      })

      // --- 4. Empty-scope actor (organizations: []) ---
      const emptyGet = await requestAiAutoReply(request, 'GET', emptyOrgAChannelId, {
        token: emptyToken,
      })
      expect(emptyGet.status(), 'GET with empty organization scope must return 403').toBe(403)

      const emptyPut = await requestAiAutoReply(request, 'PUT', emptyOrgAChannelId, {
        token: emptyToken,
        data: { aiAutoReplyEnabled: false },
      })
      expect(emptyPut.status(), 'PUT with empty organization scope must return 403').toBe(403)
      expect(await readChannelStateInDb(emptyOrgAChannelId, tenantId)).toMatchObject({
        aiAutoReplyEnabled: true,
      })

      // --- 5. All-orgs caller must NOT borrow Org-A-only manage grant under __all__ ---
      const allOrgsPutShared = await requestAiAutoReply(request, 'PUT', sharedTenantChannelId, {
        token: allOrgsToken,
        selectedOrgId: '__all__',
        data: { aiAutoReplyEnabled: false },
      })
      expect(
        allOrgsPutShared.status(),
        'PUT on tenant-wide shared channel under __all__ must not borrow Org-A-only communication_channels.manage',
      ).toBe(404)
      expect(await readChannelStateInDb(sharedTenantChannelId, tenantId)).toMatchObject({
        aiAutoReplyEnabled: true,
      })

      // --- 6. Superadmin unrestricted all-organizations scope & stale org fail-closed ---
      const superadminPutShared = await requestAiAutoReply(request, 'PUT', sharedTenantChannelId, {
        token: superadminToken,
        selectedOrgId: '__all__',
        data: { aiAutoReplyEnabled: false },
      })
      expect(superadminPutShared.status(), 'Superadmin PUT on shared channel under __all__ should return 200').toBe(200)
      expect(await readChannelStateInDb(sharedTenantChannelId, tenantId)).toMatchObject({
        aiAutoReplyEnabled: false,
      })

      const superadminPutStale = await requestAiAutoReply(request, 'PUT', sharedTenantChannelId, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: { aiAutoReplyEnabled: false },
      })
      expect(superadminPutStale.status(), 'Superadmin PUT with stale selected org must return 422').toBe(422)
      expect(await readJsonSafe<Record<string, unknown>>(superadminPutStale)).toMatchObject({
        code: 'organization_selection_invalid',
      })
    } finally {
      await withClient(async (client) => {
        if (channelIds.length > 0) {
          await client.query(
            'delete from communication_channels where id = any($1::uuid[]) and tenant_id = $2',
            [channelIds, tenantId],
          )
        }
      }).catch(() => undefined)

      for (const userId of userAclUserIds) {
        await deleteUserAclInDb(userId).catch(() => undefined)
      }
      for (const userId of userIds) {
        await deleteUserIfExists(request, superadminToken, userId)
      }
      for (const roleId of roleIds) {
        await deleteRoleIfExists(request, superadminToken, roleId)
      }
      for (const orgId of organizationIds) {
        await deleteOrganizationIfExists(request, superadminToken, orgId)
      }
    }
  })
})
