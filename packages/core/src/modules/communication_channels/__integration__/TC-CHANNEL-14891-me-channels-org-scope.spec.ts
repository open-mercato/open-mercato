import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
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
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import {
  pollTickScheduleId,
  stableScheduleUuid,
} from '@open-mercato/core/modules/communication_channels/lib/automatic-sync'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'communication_channels', 'scheduler'],
}

const ME_CHANNELS_PATH = '/api/communication_channels/me/channels'
const CONNECT_CREDENTIALS_PATH = '/api/communication_channels/channels/connect/credentials'
const SCHEDULER_JOBS_PATH = '/api/scheduler/jobs'

type MeChannelsPayload = {
  items?: Array<{ id: string; displayName: string; providerKey: string }>
  total?: number
  automaticSyncEnabled?: boolean
  error?: string
  code?: string
}

function getSetCookieHeaders(response: Awaited<ReturnType<APIRequestContext['fetch']>>): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function expectClearedSelectedOrgCookie(response: Awaited<ReturnType<APIRequestContext['fetch']>>): void {
  const cookies = getSetCookieHeaders(response)
  expect(
    cookies.some((header) => header.startsWith('om_selected_org=;') && header.includes('Max-Age=0')),
    `expected an expired om_selected_org Set-Cookie header, got: ${JSON.stringify(cookies)}`,
  ).toBe(true)
}

async function deleteScheduleIfExists(
  request: APIRequestContext,
  token: string | null,
  scheduleId: string | null,
  selectedOrgId?: string | null,
): Promise<void> {
  if (!token || !scheduleId) return
  if (selectedOrgId) {
    await apiRequestWithSelectedOrg(request, 'DELETE', SCHEDULER_JOBS_PATH, {
      token,
      selectedOrgId,
      data: { id: scheduleId },
    }).catch(() => undefined)
    return
  }
  await apiRequest(request, 'DELETE', SCHEDULER_JOBS_PATH, { token, data: { id: scheduleId } }).catch(() => undefined)
}

async function deleteOrganizationSchedules(
  request: APIRequestContext,
  token: string | null,
  organizationId: string,
): Promise<void> {
  if (!token) return
  const response = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${SCHEDULER_JOBS_PATH}?scopeType=organization&pageSize=100`,
    { token, selectedOrgId: organizationId },
  ).catch(() => null)
  if (!response || !response.ok()) return
  const body = await readJsonSafe<{ items?: Array<{ id?: string; organizationId?: string | null }> }>(response)
  for (const item of body?.items ?? []) {
    if (item.id && item.organizationId === organizationId) {
      await deleteScheduleIfExists(request, token, item.id)
    }
  }
}

async function connectTestSeedChannelInOrg(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string,
  label: string,
): Promise<string> {
  const stamp = `${Date.now()}-${randomUUID().slice(0, 6)}`
  const response = await apiRequestWithSelectedOrg(request, 'POST', CONNECT_CREDENTIALS_PATH, {
    token,
    selectedOrgId,
    data: {
      providerKey: '__test_seed__',
      displayName: label,
      credentials: {
        username: `${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${stamp}@test-seed.local`,
        fromAddress: `${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${stamp}@test-seed.local`,
      },
    },
  })
  expect(
    response.status(),
    `POST ${CONNECT_CREDENTIALS_PATH} in org ${selectedOrgId} should return 201`,
  ).toBe(201)
  const body = await readJsonSafe<{ channelId?: string }>(response)
  return expectId(body?.channelId, 'connect/credentials should return channelId')
}

async function deleteChannelInOrg(
  request: APIRequestContext,
  token: string | null,
  channelId: string | null,
  selectedOrgId: string | null,
): Promise<void> {
  if (!token || !channelId || !selectedOrgId) return
  await apiRequestWithSelectedOrg(
    request,
    'DELETE',
    `/api/communication_channels/channels/${encodeURIComponent(channelId)}`,
    { token, selectedOrgId },
  ).catch(() => undefined)
}

/**
 * TC-CHANNEL-14891: Verify GHSA-gc7f-6wj9-chc2 cross-organization scope enforcement on
 * `GET /api/communication_channels/me/channels`:
 * 1. Cross-org channel isolation: a user homed in Org A who selects Org B only sees Org B's
 *    channels (never home Org A's channels), and when their role is narrowed to Org B only,
 *    both selected-Org-B and no-cookie requests stay scoped to Org B without falling back to
 *    raw `auth.orgId`.
 * 2. Rejected / unauthorized / stale `om_selected_org` cookies return 422
 *    (`code: 'organization_selection_invalid'`) and expire the `om_selected_org` cookie.
 * 3. Feature-scope-rejected selections (user has access to Org A for another feature, but
 *    `communication_channels.connect_user_channel` only in Org B) fail closed with 403
 *    without clearing `om_selected_org`.
 * 4. Explicitly empty organization scopes (`organizations: []`) fail closed with 403.
 * 5. When the scheduler module is active, `automaticSyncEnabled` reflects the validated
 *    authorized organization's poll tick rather than raw home `auth.orgId`.
 */
test.describe('TC-CHANNEL-14891: communication_channels me/channels authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces authorized organization scope, 422 selectionRejected, 403 empty/feature-rejected scopes, and per-org sync status', async ({ request }) => {
    const suffix = randomUUID().slice(0, 8)
    const password = `QaValid1!${suffix}`
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(superadminToken)

    let orgAId: string | null = null
    let orgBId: string | null = null
    let orgCId: string | null = null

    let dualOrgRoleId: string | null = null
    let dualOrgUserId: string | null = null
    let dualOrgToken: string | null = null
    let channelInOrgAId: string | null = null
    let channelInOrgBId: string | null = null

    let splitConnectRoleId: string | null = null
    let splitOtherRoleId: string | null = null
    let splitUserId: string | null = null

    let emptyScopeRoleId: string | null = null
    let emptyScopeUserId: string | null = null

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 14891 Org A ${suffix}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 14891 Org B ${suffix}`,
        tenantId,
      })
      orgCId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 14891 Org C ${suffix}`,
        tenantId,
      })

      // Actor 1: Home org = Org A, initially granted connect_user_channel in [Org A, Org B].
      const dualOrgRoleName = `qa_14891_dual_${suffix}`
      dualOrgRoleId = await createRoleFixture(request, superadminToken, { name: dualOrgRoleName, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: dualOrgRoleId,
        features: ['communication_channels.connect_user_channel'],
        organizations: [orgAId, orgBId],
      })
      const dualEmail = `qa-14891-dual-${suffix}@acme.com`
      dualOrgUserId = await createUserFixture(request, superadminToken, {
        email: dualEmail,
        password,
        organizationId: orgAId,
        roles: [dualOrgRoleName],
        name: 'QA 14891 Dual Org User',
      })
      dualOrgToken = await getAuthToken(request, dualEmail, password)

      // Actor 2: Home org = Org A; connect_user_channel ONLY in Org B, unrelated feature in Org A.
      const splitConnectRoleName = `qa_14891_split_ch_${suffix}`
      const splitOtherRoleName = `qa_14891_split_other_${suffix}`
      splitConnectRoleId = await createRoleFixture(request, superadminToken, { name: splitConnectRoleName, tenantId })
      splitOtherRoleId = await createRoleFixture(request, superadminToken, { name: splitOtherRoleName, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: splitConnectRoleId,
        features: ['communication_channels.connect_user_channel'],
        organizations: [orgBId],
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: splitOtherRoleId,
        features: ['communication_channels.view'],
        organizations: [orgAId],
      })
      const splitEmail = `qa-14891-split-${suffix}@acme.com`
      splitUserId = await createUserFixture(request, superadminToken, {
        email: splitEmail,
        password,
        organizationId: orgAId,
        roles: [splitConnectRoleName, splitOtherRoleName],
        name: 'QA 14891 Feature Split User',
      })
      const splitToken = await getAuthToken(request, splitEmail, password)

      // Actor 3: Home org = Org A, explicitly empty organization scope ([]).
      const emptyRoleName = `qa_14891_empty_${suffix}`
      emptyScopeRoleId = await createRoleFixture(request, superadminToken, { name: emptyRoleName, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeRoleId,
        features: ['communication_channels.connect_user_channel'],
        organizations: [],
      })
      const emptyEmail = `qa-14891-empty-${suffix}@acme.com`
      emptyScopeUserId = await createUserFixture(request, superadminToken, {
        email: emptyEmail,
        password,
        organizationId: orgAId,
        roles: [emptyRoleName],
        name: 'QA 14891 Empty Scope User',
      })
      const emptyToken = await getAuthToken(request, emptyEmail, password)

      const seedingAvailable = await isChannelSeedingAvailable(request, dualOrgToken)

      await withCredentialIsolatedRequest(async (isolated) => {
        // 1. Cross-org personal channel isolation (when test-seed adapter is enabled)
        if (seedingAvailable) {
          channelInOrgAId = await connectTestSeedChannelInOrg(isolated, dualOrgToken!, orgAId!, `OrgA-${suffix}`)
          channelInOrgBId = await connectTestSeedChannelInOrg(isolated, dualOrgToken!, orgBId!, `OrgB-${suffix}`)

          // Selecting Org A returns Org A's channel only.
          const orgARes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
            token: dualOrgToken!,
            selectedOrgId: orgAId!,
          })
          expect(orgARes.status(), 'GET me/channels for Org A should return 200').toBe(200)
          const orgABody = await readJsonSafe<MeChannelsPayload>(orgARes)
          const orgAIds = (orgABody?.items ?? []).map((item) => item.id)
          expect(orgAIds).toContain(channelInOrgAId)
          expect(orgAIds).not.toContain(channelInOrgBId)

          // Selecting Org B returns Org B's channel only — never home Org A's channel.
          const orgBRes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
            token: dualOrgToken!,
            selectedOrgId: orgBId!,
          })
          expect(orgBRes.status(), 'GET me/channels for Org B should return 200').toBe(200)
          const orgBBody = await readJsonSafe<MeChannelsPayload>(orgBRes)
          const orgBIds = (orgBBody?.items ?? []).map((item) => item.id)
          expect(orgBIds).toContain(channelInOrgBId)
          expect(orgBIds).not.toContain(channelInOrgAId)

          // Unrestricted user selecting __all__ sees channels across both organizations.
          await setRoleAclFeatures(request, superadminToken, {
            roleId: dualOrgRoleId!,
            features: ['communication_channels.connect_user_channel'],
            organizations: null,
          })
          const allOrgsRes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
            token: dualOrgToken!,
            selectedOrgId: '__all__',
          })
          expect(allOrgsRes.status(), 'GET me/channels for __all__ should return 200').toBe(200)
          const allOrgsBody = await readJsonSafe<MeChannelsPayload>(allOrgsRes)
          const allOrgIds = (allOrgsBody?.items ?? []).map((item) => item.id)
          expect(allOrgIds).toContain(channelInOrgAId)
          expect(allOrgIds).toContain(channelInOrgBId)

          // Multi-org restricted scope [Org B, Org C] excluding home Org A: __all__ returns Org B channel only.
          await setRoleAclFeatures(request, superadminToken, {
            roleId: dualOrgRoleId!,
            features: ['communication_channels.connect_user_channel'],
            organizations: [orgBId!, orgCId!],
          })
          const restrictedMultiOrgRes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
            token: dualOrgToken!,
            selectedOrgId: '__all__',
          })
          expect(restrictedMultiOrgRes.status(), 'multi-org restricted user on __all__ should return 200').toBe(200)
          const restrictedMultiOrgIds = ((await readJsonSafe<MeChannelsPayload>(restrictedMultiOrgRes))?.items ?? []).map((item) => item.id)
          expect(restrictedMultiOrgIds).toEqual([channelInOrgBId])

          // Narrow dualOrgUser's role to Org B only (home org Org A is no longer authorized!).
          await setRoleAclFeatures(request, superadminToken, {
            roleId: dualOrgRoleId!,
            features: ['communication_channels.connect_user_channel'],
            organizations: [orgBId!],
          })

          // Selecting Org B must return ONLY Org B's channel and never leak home Org A's channel.
          const narrowedOrgBRes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
            token: dualOrgToken!,
            selectedOrgId: orgBId!,
          })
          expect(narrowedOrgBRes.status(), 'narrowed user selecting Org B should return 200').toBe(200)
          const narrowedOrgBIds = ((await readJsonSafe<MeChannelsPayload>(narrowedOrgBRes))?.items ?? []).map((item) => item.id)
          expect(narrowedOrgBIds).toEqual([channelInOrgBId])

          // Without a cookie (home Org A is out of scope, sole allowed org is Org B), must stay scoped to Org B.
          const narrowedNoCookieRes = await apiRequest(isolated, 'GET', ME_CHANNELS_PATH, {
            token: dualOrgToken!,
          })
          expect(narrowedNoCookieRes.status(), 'narrowed user with no cookie should return 200 in Org B').toBe(200)
          const narrowedNoCookieIds = ((await readJsonSafe<MeChannelsPayload>(narrowedNoCookieRes))?.items ?? []).map((item) => item.id)
          expect(narrowedNoCookieIds).toEqual([channelInOrgBId])

          // Selecting now-unauthorized home Org A returns 422 organization_selection_invalid and expires cookie.
          const unauthorizedHomeRes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
            token: dualOrgToken!,
            selectedOrgId: orgAId!,
          })
          expect(unauthorizedHomeRes.status(), 'selecting unauthorized home Org A should return 422').toBe(422)
          const unauthorizedHomeBody = await readJsonSafe<MeChannelsPayload>(unauthorizedHomeRes)
          expect(unauthorizedHomeBody?.code).toBe('organization_selection_invalid')
          expectClearedSelectedOrgCookie(unauthorizedHomeRes)
        }

        // 2. Feature-scope-rejected selection: splitUser has directory access to Org A (via communication_channels.view)
        //    but connect_user_channel ONLY in Org B -> selecting Org A must fail closed with 403.
        const featureRejectedRes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
          token: splitToken,
          selectedOrgId: orgAId!,
        })
        expect(featureRejectedRes.status(), 'selecting Org A without connect_user_channel there should return 403').toBe(403)
        expect(getSetCookieHeaders(featureRejectedRes).join('; ')).not.toContain('om_selected_org=;')

        // 3. Stale/nonexistent and unauthorized org cookies return 422 + expire om_selected_org.
        //    Uses dualOrgToken (whose connect_user_channel role covers Org B, so the dispatcher
        //    feature pre-check succeeds and the route handler returns 422 organization_selection_invalid).
        const staleOrgRes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
          token: dualOrgToken!,
          selectedOrgId: randomUUID(),
        })
        expect(staleOrgRes.status(), 'stale org cookie should return 422').toBe(422)
        expect((await readJsonSafe<MeChannelsPayload>(staleOrgRes))?.code).toBe('organization_selection_invalid')
        expectClearedSelectedOrgCookie(staleOrgRes)

        const unauthorizedOrgCRes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
          token: dualOrgToken!,
          selectedOrgId: orgCId!,
        })
        expect(unauthorizedOrgCRes.status(), 'unauthorized Org C cookie should return 422').toBe(422)
        expect((await readJsonSafe<MeChannelsPayload>(unauthorizedOrgCRes))?.code).toBe('organization_selection_invalid')
        expectClearedSelectedOrgCookie(unauthorizedOrgCRes)

        // 4. Explicitly empty organization scope ([]) fails closed with 403.
        const emptyNoCookieRes = await apiRequest(isolated, 'GET', ME_CHANNELS_PATH, {
          token: emptyToken,
        })
        expect(emptyNoCookieRes.status(), 'empty organization scope without cookie should return 403').toBe(403)

        const emptySelectedOrgRes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
          token: emptyToken,
          selectedOrgId: orgAId!,
        })
        expect(emptySelectedOrgRes.status(), 'empty organization scope with org cookie should return 403').toBe(403)

        // 4b. Superadmin under All Organizations (__all__) succeeds cleanly without falling back to a stale org.
        const superadminAllOrgsRes = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
          token: superadminToken,
          selectedOrgId: '__all__',
        })
        expect(superadminAllOrgsRes.status(), 'superadmin with __all__ should return 200').toBe(200)
        const superadminAllOrgsBody = await readJsonSafe<MeChannelsPayload>(superadminAllOrgsRes)
        expect(Array.isArray(superadminAllOrgsBody?.items)).toBe(true)
        expect(typeof superadminAllOrgsBody?.automaticSyncEnabled).toBe('boolean')

        // 5. Per-org automaticSyncEnabled check when scheduler module is available.
        const schedulerProbe = await apiRequest(request, 'GET', `${SCHEDULER_JOBS_PATH}?pageSize=1`, {
          token: superadminToken,
        })
        if (schedulerProbe.ok()) {
          // Wait for both Org A and Org B poll ticks to be registered by onOrganizationCreated.
          await expect
            .poll(async () => {
              const [resA, resB] = await Promise.all([
                apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
                  token: superadminToken,
                  selectedOrgId: orgAId!,
                }),
                apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
                  token: superadminToken,
                  selectedOrgId: orgBId!,
                }),
              ])
              const bodyA = await readJsonSafe<MeChannelsPayload>(resA)
              const bodyB = await readJsonSafe<MeChannelsPayload>(resB)
              return bodyA?.automaticSyncEnabled === true && bodyB?.automaticSyncEnabled === true
            }, {
              message: 'Org A and Org B should receive active poll ticks from onOrganizationCreated',
              timeout: 120_000,
            })
            .toBe(true)

          // Disable home Org A's poll tick while keeping Org B's active.
          const disableOrgA = await apiRequestWithSelectedOrg(request, 'PUT', SCHEDULER_JOBS_PATH, {
            token: superadminToken,
            selectedOrgId: orgAId!,
            data: { id: pollTickScheduleId(orgAId!), isEnabled: false },
          })
          expect(disableOrgA.status(), 'disabling Org A poll tick should return 200').toBe(200)

          // splitUser (homed in Org A, authorized in Org B) selects Org B -> MUST see Org B's true, not Org A's false!
          const syncInOrgBWhenOrgADisabled = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
            token: splitToken,
            selectedOrgId: orgBId!,
          })
          expect(syncInOrgBWhenOrgADisabled.status()).toBe(200)
          expect(
            (await readJsonSafe<MeChannelsPayload>(syncInOrgBWhenOrgADisabled))?.automaticSyncEnabled,
            'automaticSyncEnabled in Org B must reflect Org B (true), not disabled home Org A',
          ).toBe(true)

          // Re-enable Org A's poll tick and disable Org B's poll tick.
          const enableOrgA = await apiRequestWithSelectedOrg(request, 'PUT', SCHEDULER_JOBS_PATH, {
            token: superadminToken,
            selectedOrgId: orgAId!,
            data: { id: pollTickScheduleId(orgAId!), isEnabled: true },
          })
          expect(enableOrgA.status()).toBe(200)
          const disableOrgB = await apiRequestWithSelectedOrg(request, 'PUT', SCHEDULER_JOBS_PATH, {
            token: superadminToken,
            selectedOrgId: orgBId!,
            data: { id: pollTickScheduleId(orgBId!), isEnabled: false },
          })
          expect(disableOrgB.status()).toBe(200)

          // splitUser selects Org B -> MUST see Org B's false, not enabled home Org A's true!
          const syncInOrgBWhenOrgBDisabled = await apiRequestWithSelectedOrg(isolated, 'GET', ME_CHANNELS_PATH, {
            token: splitToken,
            selectedOrgId: orgBId!,
          })
          expect(syncInOrgBWhenOrgBDisabled.status()).toBe(200)
          expect(
            (await readJsonSafe<MeChannelsPayload>(syncInOrgBWhenOrgBDisabled))?.automaticSyncEnabled,
            'automaticSyncEnabled in Org B must reflect disabled Org B (false), not enabled home Org A',
          ).toBe(false)
        }
      })
    } finally {
      // Restore dualOrgRoleId access to [Org A, Org B] so personal channels in both orgs can be deleted by their owner.
      if (dualOrgRoleId && orgAId && orgBId) {
        await setRoleAclFeatures(request, superadminToken, {
          roleId: dualOrgRoleId,
          features: ['communication_channels.connect_user_channel'],
          organizations: [orgAId, orgBId],
        }).catch(() => undefined)
      }
      await deleteChannelInOrg(request, dualOrgToken, channelInOrgAId, orgAId)
      await deleteChannelInOrg(request, dualOrgToken, channelInOrgBId, orgBId)

      for (const orgId of [orgAId, orgBId, orgCId]) {
        if (!orgId) continue
        await deleteOrganizationSchedules(request, superadminToken, orgId)
        await deleteScheduleIfExists(request, superadminToken, pollTickScheduleId(orgId), orgId)
        await deleteScheduleIfExists(
          request,
          superadminToken,
          stableScheduleUuid(`communication_channels:gmail-renew-watch:${orgId}`),
          orgId,
        )
      }

      await deleteUserIfExists(request, superadminToken, dualOrgUserId)
      await deleteUserIfExists(request, superadminToken, splitUserId)
      await deleteUserIfExists(request, superadminToken, emptyScopeUserId)
      await deleteRoleIfExists(request, superadminToken, dualOrgRoleId)
      await deleteRoleIfExists(request, superadminToken, splitConnectRoleId)
      await deleteRoleIfExists(request, superadminToken, splitOtherRoleId)
      await deleteRoleIfExists(request, superadminToken, emptyScopeRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteOrganizationIfExists(request, superadminToken, orgCId)
    }
  })
})
