import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
import { deleteUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'calendar_sync', 'communication_channels'],
}

const RETRY_PATH = '/api/calendar_sync/setups/retry'

function getSetCookieHeaders(response: Awaited<ReturnType<APIRequestContext['fetch']>>): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function orgCookie(orgId: string): Record<string, string> {
  return { Cookie: `om_selected_org=${encodeURIComponent(orgId)}` }
}

/**
 * TC-CALSYNC-007: Verify authorized organization scope enforcement on
 * POST /api/calendar_sync/setups/retry:
 * 1. Authorized non-home selected organization succeeds for an in-scope channel
 *    and masks an out-of-scope home-organization channel with 404.
 * 2. An org-less channel whose connection is pinned to Org A is masked with 404
 *    under Org B without consuming the rate-limit bucket, then succeeds (200)
 *    under Org A.
 * 3. Retrying an org-less `organization_required` connection succeeds (202)
 *    under a valid authorized selected organization.
 * 4. Stale/unavailable or unauthorized selected organization returns 422
 *    `organization_selection_invalid` without clearing `om_selected_org` on POST.
 * 5. Explicitly empty organization scope (`organizations: []`) returns 403.
 * 6. Feature-scope-restricted actor (`calendar_sync.connect` only in Org B,
 *    unrelated feature in Org A) fails closed with 403 in Org A and succeeds in Org B.
 * 7. Superadmin under `__all__` scope succeeds for an owned channel in Org B.
 */
test.describe('TC-CALSYNC-007: calendar_sync setups/retry authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces authorized organization scope, 422 invalid selection, 403 empty/feature-rejected scope, and channel org isolation', async ({ request }) => {
    const suffix = randomUUID().slice(0, 8)
    const password = `QaValid1!${suffix}`
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, userId: superadminUserId } = getTokenScope(superadminToken)

    const organizationIds: string[] = []
    const roleIds: string[] = []
    const userIds: string[] = []
    const channelIds: string[] = []
    const connectionIds: string[] = []

    try {
      const orgAId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA CalSync Retry Org A ${suffix}`,
      })
      organizationIds.push(orgAId)
      const orgBId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA CalSync Retry Org B ${suffix}`,
      })
      organizationIds.push(orgBId)
      const orgCId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA CalSync Retry Org C ${suffix}`,
      })
      organizationIds.push(orgCId)

      // Actor 1: Home org = Org A, granted calendar_sync.connect in [Org A, Org B].
      const dualRoleName = `qa_calsync_retry_dual_${suffix}`
      const dualRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: dualRoleName,
      })
      roleIds.push(dualRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: dualRoleId,
        features: ['calendar_sync.connect'],
        organizations: [orgAId, orgBId],
      })
      const dualEmail = `qa-calsync-retry-dual-${suffix}@acme.com`
      const dualUserId = await createUserFixture(request, superadminToken, {
        email: dualEmail,
        password,
        organizationId: orgAId,
        roles: [dualRoleName],
        name: 'QA CalSync Retry Dual User',
      })
      userIds.push(dualUserId)
      const dualToken = await getAuthToken(request, dualEmail, password)

      // Actor 2: Home org = Org A; calendar_sync.connect ONLY in Org B, unrelated feature in Org A.
      const splitConnectRoleName = `qa_calsync_retry_connect_${suffix}`
      const splitOtherRoleName = `qa_calsync_retry_other_${suffix}`
      const splitConnectRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: splitConnectRoleName,
      })
      roleIds.push(splitConnectRoleId)
      const splitOtherRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: splitOtherRoleName,
      })
      roleIds.push(splitOtherRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: splitConnectRoleId,
        features: ['calendar_sync.connect'],
        organizations: [orgBId],
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: splitOtherRoleId,
        features: ['calendar_sync.view'],
        organizations: [orgAId],
      })
      const splitEmail = `qa-calsync-retry-split-${suffix}@acme.com`
      const splitUserId = await createUserFixture(request, superadminToken, {
        email: splitEmail,
        password,
        organizationId: orgAId,
        roles: [splitConnectRoleName, splitOtherRoleName],
        name: 'QA CalSync Retry Split User',
      })
      userIds.push(splitUserId)
      const splitToken = await getAuthToken(request, splitEmail, password)

      // Actor 3: Home org = Org A, explicitly empty organization scope ([]).
      const emptyRoleName = `qa_calsync_retry_empty_${suffix}`
      const emptyRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: emptyRoleName,
      })
      roleIds.push(emptyRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyRoleId,
        features: ['calendar_sync.connect'],
        organizations: [],
      })
      const emptyEmail = `qa-calsync-retry-empty-${suffix}@acme.com`
      const emptyUserId = await createUserFixture(request, superadminToken, {
        email: emptyEmail,
        password,
        organizationId: orgAId,
        roles: [emptyRoleName],
        name: 'QA CalSync Retry Empty User',
      })
      userIds.push(emptyUserId)
      const emptyToken = await getAuthToken(request, emptyEmail, password)

      const channelOrgAId = randomUUID()
      const channelOrgBId = randomUUID()
      const channelOrgLessId = randomUUID()
      const channelOrgLessPinnedAId = randomUUID()
      const splitChannelOrgBId = randomUUID()
      const superadminChannelOrgBId = randomUUID()
      channelIds.push(
        channelOrgAId,
        channelOrgBId,
        channelOrgLessId,
        channelOrgLessPinnedAId,
        splitChannelOrgBId,
        superadminChannelOrgBId,
      )

      const connOrgAId = randomUUID()
      const connOrgBId = randomUUID()
      const connOrgLessId = randomUUID()
      const connOrgLessPinnedAId = randomUUID()
      const splitConnOrgBId = randomUUID()
      const superadminConnOrgBId = randomUUID()
      connectionIds.push(
        connOrgAId,
        connOrgBId,
        connOrgLessId,
        connOrgLessPinnedAId,
        splitConnOrgBId,
        superadminConnOrgBId,
      )

      await withClient(async (client) => {
        const channelRows: Array<[string, string | null, string, string]> = [
          [channelOrgAId, orgAId, dualUserId, `dual-a-${suffix}@example.test`],
          [channelOrgBId, orgBId, dualUserId, `dual-b-${suffix}@example.test`],
          [channelOrgLessId, null, dualUserId, `dual-orgless-${suffix}@example.test`],
          [channelOrgLessPinnedAId, null, dualUserId, `dual-orgless-pinned-a-${suffix}@example.test`],
          [splitChannelOrgBId, orgBId, splitUserId, `split-b-${suffix}@example.test`],
          [superadminChannelOrgBId, orgBId, superadminUserId, `superadmin-b-${suffix}@example.test`],
        ]
        for (const [id, orgId, userId, externalIdentifier] of channelRows) {
          await client.query(
            `insert into communication_channels
              (id, provider_key, channel_type, display_name, external_identifier, is_active, status, tenant_id, organization_id, user_id, created_at, updated_at)
             values ($1, 'fixture', 'calendar', 'QA Calendar', $2, true, 'connected', $3, $4, $5, now(), now())`,
            [id, externalIdentifier, tenantId, orgId, userId],
          )
        }

        const connectionRows: Array<[string, string | null, string, string, string, string | null]> = [
          [connOrgAId, orgAId, dualUserId, channelOrgAId, 'active', null],
          [connOrgBId, orgBId, dualUserId, channelOrgBId, 'active', null],
          [connOrgLessId, null, dualUserId, channelOrgLessId, 'error', 'organization_required'],
          [connOrgLessPinnedAId, orgAId, dualUserId, channelOrgLessPinnedAId, 'active', null],
          [splitConnOrgBId, orgBId, splitUserId, splitChannelOrgBId, 'active', null],
          [superadminConnOrgBId, orgBId, superadminUserId, superadminChannelOrgBId, 'active', null],
        ]
        for (const [id, orgId, userId, chId, status, lastError] of connectionRows) {
          await client.query(
            `insert into calendar_sync_connections
              (id, tenant_id, organization_id, user_id, channel_id, provider_key, external_calendar_id, status, last_error)
             values ($1, $2, $3, $4, $5, 'fixture', 'primary', $6, $7)`,
            [id, tenantId, orgId, userId, chId, status, lastError],
          )
        }
      })

      // 1. Dual-org actor selects non-home Org B:
      //    - In-scope Org B active connection returns 200 { queued: false }
      const inScopeOrgBRes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: dualToken,
        headers: orgCookie(orgBId),
        data: { channelId: channelOrgBId },
      })
      expect(inScopeOrgBRes.status()).toBe(200)
      expect(await readJsonSafe(inScopeOrgBRes)).toEqual({ queued: false })

      //    - Out-of-scope home Org A channel is masked with 404 while Org B is selected
      const outOfScopeOrgARes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: dualToken,
        headers: orgCookie(orgBId),
        data: { channelId: channelOrgAId },
      })
      expect(outOfScopeOrgARes.status()).toBe(404)

      // 2. Org-less channel whose connection is pinned to Org A is masked with 404 under Org B
      //    without burning the rate-limit bucket, and succeeds (200) immediately under Org A
      const pinnedOrgMaskRes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: dualToken,
        headers: orgCookie(orgBId),
        data: { channelId: channelOrgLessPinnedAId },
      })
      expect(pinnedOrgMaskRes.status()).toBe(404)

      const pinnedOrgAllowedRes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: dualToken,
        headers: orgCookie(orgAId),
        data: { channelId: channelOrgLessPinnedAId },
      })
      expect(pinnedOrgAllowedRes.status()).toBe(200)
      expect(await readJsonSafe(pinnedOrgAllowedRes)).toEqual({ queued: false })

      // 3. Dual-org actor selects unavailable / unauthorized Org C -> 422 organization_selection_invalid
      //    and POST does NOT clear om_selected_org cookie or consume rate limit
      const invalidOrgRes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: dualToken,
        headers: orgCookie(orgCId),
        data: { channelId: channelOrgLessId },
      })
      expect(invalidOrgRes.status()).toBe(422)
      expect(getSetCookieHeaders(invalidOrgRes).some((v) => v.includes('om_selected_org='))).toBe(false)
      expect(await readJsonSafe<{ code?: string }>(invalidOrgRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })

      //    - Stale/non-existent UUID org cookie also returns 422 organization_selection_invalid
      const staleOrgRes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: dualToken,
        headers: orgCookie(randomUUID()),
        data: { channelId: channelOrgLessId },
      })
      expect(staleOrgRes.status()).toBe(422)
      expect(await readJsonSafe<{ code?: string }>(staleOrgRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })

      // 4. After rejected 422 calls, org-less connection retry still succeeds (202) under valid Org B
      //    (confirming rejected requests did not consume the per-channel rate limit)
      const orgLessRetryRes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: dualToken,
        headers: orgCookie(orgBId),
        data: { channelId: channelOrgLessId },
      })
      expect(orgLessRetryRes.status()).toBe(202)
      expect(await readJsonSafe(orgLessRetryRes)).toMatchObject({ queued: true })

      // 5. Empty organization scope actor fails closed with 403
      const emptyScopeRes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: emptyToken,
        data: { channelId: channelOrgAId },
      })
      expect(emptyScopeRes.status()).toBe(403)

      // 6. Feature-split actor:
      //    - Selecting Org A (where actor lacks calendar_sync.connect) fails closed with 403
      const featureRejectedRes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: splitToken,
        headers: orgCookie(orgAId),
        data: { channelId: splitChannelOrgBId },
      })
      expect(featureRejectedRes.status()).toBe(403)
      expect(getSetCookieHeaders(featureRejectedRes).some((v) => v.includes('om_selected_org='))).toBe(false)

      //    - Selecting Org B (where actor holds calendar_sync.connect) succeeds (200)
      const featureAuthorizedRes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: splitToken,
        headers: orgCookie(orgBId),
        data: { channelId: splitChannelOrgBId },
      })
      expect(featureAuthorizedRes.status()).toBe(200)
      expect(await readJsonSafe(featureAuthorizedRes)).toEqual({ queued: false })

      // 7. Superadmin under __all__ scope succeeds for an owned channel in Org B
      const superadminAllOrgsRes = await apiRequest(request, 'POST', RETRY_PATH, {
        token: superadminToken,
        headers: orgCookie('__all__'),
        data: { channelId: superadminChannelOrgBId },
      })
      expect(superadminAllOrgsRes.status()).toBe(200)
      expect(await readJsonSafe(superadminAllOrgsRes)).toEqual({ queued: false })
    } finally {
      await withClient(async (client) => {
        if (channelIds.length > 0) {
          await client.query(
            'delete from calendar_sync_channel_setups where channel_id = any($1::uuid[]) and tenant_id = $2',
            [channelIds, tenantId],
          )
        }
        if (connectionIds.length > 0) {
          await client.query(
            'delete from calendar_sync_connections where id = any($1::uuid[]) and tenant_id = $2',
            [connectionIds, tenantId],
          )
        }
        if (channelIds.length > 0) {
          await client.query(
            'delete from communication_channels where id = any($1::uuid[]) and tenant_id = $2',
            [channelIds, tenantId],
          )
        }
      })
      for (const userId of userIds) {
        await deleteUserAclInDb(userId)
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
