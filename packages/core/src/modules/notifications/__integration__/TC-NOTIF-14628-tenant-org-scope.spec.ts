import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'

const TYPES_PATH = '/api/notifications/types'
const PREFERENCES_PATH = '/api/notifications/preferences'

type NotificationTypeItem = {
  id: string
  nonOptOut: boolean
  channels: string[] | null
  storedChannels: string[] | null
  storedNonOptOut: boolean | null
}
type TypesResponse = { items: NotificationTypeItem[] }
type PreferencesResponse = {
  items: Array<{ notificationTypeId: string; channel: string; enabled: boolean }>
}

function channelPath(typeId: string, channel: string): string {
  return `${TYPES_PATH}/${encodeURIComponent(typeId)}/channels/${encodeURIComponent(channel)}`
}

async function getType(
  request: APIRequestContext,
  token: string,
  typeId: string,
): Promise<NotificationTypeItem> {
  const res = await apiRequest(request, 'GET', TYPES_PATH, { token })
  expect(res.status()).toBe(200)
  const items = (await readJsonSafe<TypesResponse>(res))?.items ?? []
  const found = items.find((item) => item.id === typeId)
  expect(found, `notification type ${typeId} should exist`).toBeTruthy()
  return found!
}

async function restoreOverride(
  request: APIRequestContext,
  token: string,
  original: NotificationTypeItem,
): Promise<void> {
  const res = await apiRequest(request, 'PATCH', TYPES_PATH, {
    token,
    data: {
      id: original.id,
      channels: original.storedChannels,
      nonOptOut: original.storedNonOptOut,
    },
  })
  expect(res.status(), 'restore original notification type override').toBe(200)
}

test.describe('TC-NOTIF-14628: tenant-wide write access for type overrides & selected-org scoping for preferences', () => {
  test('org-restricted admin is refused (403) on PATCH /types and PUT/DELETE /types/[id]/channels/[channel], while tenant-wide admin succeeds (200)', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId: adminHomeOrgId } = getTokenContext(adminToken)

    // Pick a built-in type with concrete channels including email so both PUT push and DELETE email are valid operations.
    const allTypesRes = await apiRequest(request, 'GET', TYPES_PATH, { token: adminToken })
    expect(allTypesRes.status()).toBe(200)
    const candidates = (await readJsonSafe<TypesResponse>(allTypesRes))?.items ?? []
    const target = candidates.find(
      (item) => Array.isArray(item.channels) && item.channels.includes('email') && item.channels.includes('in_app'),
    )
    expect(target, 'a built-in notification type with in_app and email channels').toBeTruthy()
    const typeId = target!.id
    const baseline = await getType(request, adminToken, typeId)

    // 1) Org-restricted admin granted notifications.manage ONLY in Org B (otherOrgId).
    const restricted = await createMultiOrgAdmin(request, {
      features: ['notifications.view', 'notifications.manage'],
      label: 'notif-type-restricted',
    })
    // 2) Dedicated non-superadmin tenant-wide admin (organizations: null => all organizations).
    const suffix = `${Date.now()}-${randomBytes(4).toString('hex')}`
    let tenantWideRoleId: string | null = null
    let tenantWideUserId: string | null = null

    try {
      const restrictedOrgId = restricted.otherOrgId!
      await setRoleAclFeatures(request, superadminToken, {
        roleId: restricted.roleId,
        features: ['notifications.view', 'notifications.manage'],
        organizations: [restrictedOrgId],
      })
      const orgBHeaders = { Cookie: `${SELECTED_ORGANIZATION_COOKIE}=${restrictedOrgId}` }

      // Selecting Org B passes route-level requireFeatures, but tenant-wide write guard must reject with 403.
      const patchDenied = await apiRequest(request, 'PATCH', TYPES_PATH, {
        token: restricted.token,
        headers: orgBHeaders,
        data: { id: typeId, nonOptOut: !baseline.nonOptOut },
      })
      expect(patchDenied.status(), 'org-restricted admin PATCH /api/notifications/types must return 403').toBe(403)

      const putDenied = await apiRequest(request, 'PUT', channelPath(typeId, 'push'), {
        token: restricted.token,
        headers: orgBHeaders,
      })
      expect(
        putDenied.status(),
        'org-restricted admin PUT /api/notifications/types/[id]/channels/[channel] must return 403',
      ).toBe(403)

      const deleteDenied = await apiRequest(request, 'DELETE', channelPath(typeId, 'email'), {
        token: restricted.token,
        headers: orgBHeaders,
      })
      expect(
        deleteDenied.status(),
        'org-restricted admin DELETE /api/notifications/types/[id]/channels/[channel] must return 403',
      ).toBe(403)

      // Confirm no tenant-wide override changed.
      const afterDenied = await getType(request, adminToken, typeId)
      expect(afterDenied.storedChannels).toEqual(baseline.storedChannels)
      expect(afterDenied.storedNonOptOut).toEqual(baseline.storedNonOptOut)

      // Create a tenant-wide admin (unrestricted across all organizations in the tenant).
      tenantWideRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-notif-tenant-wide-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenantWideRoleId,
        features: ['notifications.view', 'notifications.manage'],
        organizations: null,
      })
      const tenantWideEmail = `qa-notif-tenant-wide-${suffix}@acme.com`
      const tenantWidePassword = `QaPass!${suffix}`
      tenantWideUserId = await createUserFixture(request, superadminToken, {
        email: tenantWideEmail,
        password: tenantWidePassword,
        organizationId: adminHomeOrgId,
        roles: [tenantWideRoleId],
        name: 'QA Tenant-Wide Notification Admin',
      })
      const tenantWideToken = await withCredentialIsolatedRequest((isolatedReq) =>
        getAuthToken(isolatedReq, tenantWideEmail, tenantWidePassword),
      )

      const patchAllowed = await apiRequest(request, 'PATCH', TYPES_PATH, {
        token: tenantWideToken,
        data: { id: typeId, nonOptOut: !baseline.nonOptOut },
      })
      expect(patchAllowed.status(), 'tenant-wide admin PATCH /api/notifications/types must return 200').toBe(200)

      const putAllowed = await apiRequest(request, 'PUT', channelPath(typeId, 'push'), {
        token: tenantWideToken,
      })
      expect(
        putAllowed.status(),
        'tenant-wide admin PUT /api/notifications/types/[id]/channels/[channel] must return 200',
      ).toBe(200)

      const deleteAllowed = await apiRequest(request, 'DELETE', channelPath(typeId, 'push'), {
        token: tenantWideToken,
      })
      expect(
        deleteAllowed.status(),
        'tenant-wide admin DELETE /api/notifications/types/[id]/channels/[channel] must return 200',
      ).toBe(200)
    } finally {
      await restoreOverride(request, adminToken, baseline)
      await deleteUserIfExists(request, superadminToken, tenantWideUserId)
      await deleteRoleIfExists(request, superadminToken, tenantWideRoleId)
      await restricted.cleanup()
    }
  })

  test('GET and PUT /api/notifications/preferences honor authorized selected org and fail closed on unauthorized selection', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const actor = await createMultiOrgAdmin(request, {
      features: ['notifications.manage_preferences'],
      label: 'notif-pref-scope',
    })
    let forbiddenOrgId: string | null = null
    const uniqueTypeId = `qa.notif.pref-scope.${Date.now()}.${randomBytes(3).toString('hex')}`

    try {
      const authorizedSelectedOrgId = actor.otherOrgId!
      // Create a third organization that the actor's role does NOT grant access to.
      forbiddenOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Notif Pref Forbidden ${Date.now()}`,
        tenantId: actor.tenantId,
      })
      // Restrict the actor's role strictly to otherOrgId (distinct from homeOrgId and forbiddenOrgId).
      await setRoleAclFeatures(request, superadminToken, {
        roleId: actor.roleId,
        features: ['notifications.manage_preferences'],
        organizations: [authorizedSelectedOrgId],
      })

      const authorizedHeaders = { Cookie: `${SELECTED_ORGANIZATION_COOKIE}=${authorizedSelectedOrgId}` }
      const forbiddenOrgHeaders = { Cookie: `${SELECTED_ORGANIZATION_COOKIE}=${forbiddenOrgId}` }
      const nonexistentOrgHeaders = { Cookie: `${SELECTED_ORGANIZATION_COOKIE}=${randomUUID()}` }

      // Authorized selected org (Org B, differing from home Org A) succeeds for PUT and GET.
      const putOk = await apiRequest(request, 'PUT', PREFERENCES_PATH, {
        token: actor.token,
        headers: authorizedHeaders,
        data: { preferences: [{ notificationTypeId: uniqueTypeId, channel: 'email', enabled: false }] },
      })
      expect(putOk.status(), 'PUT /preferences with authorized selected org must succeed').toBe(200)

      const getOk = await apiRequest(request, 'GET', PREFERENCES_PATH, {
        token: actor.token,
        headers: authorizedHeaders,
      })
      expect(getOk.status(), 'GET /preferences with authorized selected org must succeed').toBe(200)
      const okItems = (await readJsonSafe<PreferencesResponse>(getOk))?.items ?? []
      expect(okItems).toContainEqual({
        notificationTypeId: uniqueTypeId,
        channel: 'email',
        enabled: false,
      })

      // Unauthorized sibling org must fail closed on both GET and PUT without altering stored state.
      const getForbidden = await apiRequest(request, 'GET', PREFERENCES_PATH, {
        token: actor.token,
        headers: forbiddenOrgHeaders,
      })
      expect([403, 422], 'GET /preferences with unauthorized org selection must fail closed').toContain(
        getForbidden.status(),
      )

      const putForbidden = await apiRequest(request, 'PUT', PREFERENCES_PATH, {
        token: actor.token,
        headers: forbiddenOrgHeaders,
        data: { preferences: [{ notificationTypeId: uniqueTypeId, channel: 'email', enabled: true }] },
      })
      expect([403, 422], 'PUT /preferences with unauthorized org selection must fail closed').toContain(
        putForbidden.status(),
      )

      // Non-existent org selection must also fail closed on both GET and PUT.
      const getNonexistent = await apiRequest(request, 'GET', PREFERENCES_PATH, {
        token: actor.token,
        headers: nonexistentOrgHeaders,
      })
      expect([403, 422], 'GET /preferences with non-existent org selection must fail closed').toContain(
        getNonexistent.status(),
      )

      const putNonexistent = await apiRequest(request, 'PUT', PREFERENCES_PATH, {
        token: actor.token,
        headers: nonexistentOrgHeaders,
        data: { preferences: [{ notificationTypeId: uniqueTypeId, channel: 'email', enabled: true }] },
      })
      expect([403, 422], 'PUT /preferences with non-existent org selection must fail closed').toContain(
        putNonexistent.status(),
      )

      // Verify rejected writes did not mutate the stored preference.
      const verifyRes = await apiRequest(request, 'GET', PREFERENCES_PATH, {
        token: actor.token,
        headers: authorizedHeaders,
      })
      expect(verifyRes.status()).toBe(200)
      const verifiedItems = (await readJsonSafe<PreferencesResponse>(verifyRes))?.items ?? []
      expect(verifiedItems).toContainEqual({
        notificationTypeId: uniqueTypeId,
        channel: 'email',
        enabled: false,
      })
    } finally {
      await deleteOrganizationIfExists(request, superadminToken, forbiddenOrgId)
      await actor.cleanup()
    }
  })
})
