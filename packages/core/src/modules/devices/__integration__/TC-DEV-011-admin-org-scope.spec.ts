import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createOrganizationInDb,
  deleteOrganizationInDb,
  deleteUserAclInDb,
  setUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'devices'],
}

const ADMIN_PATH = '/api/devices/admin/devices'

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  )
}

type DeviceRow = {
  id: string
  user_id: string
  device_id: string
  organization_id: string | null
  client_app_version: string | null
  push_token: string | null
  push_token_updated_at: string | null
  deleted_at: string | null
}

async function readDevicesForUsers(userIds: string[]): Promise<DeviceRow[]> {
  if (!userIds.length) return []
  return withClient(async (client) => {
    const result = await client.query<DeviceRow>(
      `select id::text, user_id::text, device_id, organization_id::text, client_app_version, push_token, push_token_updated_at::text, deleted_at::text
         from user_devices
        where user_id = any($1::uuid[])
        order by id`,
      [userIds],
    )
    return result.rows
  })
}

function devicePayload(userId: string, label: string) {
  return {
    userId,
    deviceId: `tc-dev-011-${label}-${randomUUID()}`,
    platform: 'ios',
    pushProvider: 'apns',
    pushToken: `tc-dev-011-token-${randomUUID()}`,
  }
}

/**
 * TC-DEV-011: Verify authorized organization scope enforcement across admin device routes:
 * - Authorized multi-org admin operating in a non-home selected org succeeds on POST/GET/PUT/DELETE
 *   and stores the device under the selected org (not home org), while still refusing superadmin targets.
 * - Unrestricted admin with `om_selected_org=__all__` preserves the existing organization key and updates
 *   the push token in place when re-registering an existing org-scoped device, derives the target user's
 *   verified organization on fresh registration (never leaking raw home org), and returns 400
 *   `organization_scope_required` when re-registering an ambiguous multi-org device.
 * - Stale/nonexistent or out-of-scope `om_selected_org` returns 422 `organization_selection_invalid`
 *   (expiring `om_selected_org` on GET only, preserving cookie on POST/PUT/DELETE without mutating state).
 * - Explicitly empty organization scope (`organizations: []`) returns 403 on GET/POST/PUT/DELETE
 *   (even alongside an invalid `om_selected_org` cookie) without clearing the cookie or mutating state.
 * - Feature-scope-restricted admin (`devices.admin` in orgA only, another feature in orgB) succeeds in
 *   orgA and fails closed 403 in orgB on GET/POST/PUT/DELETE without mutating state.
 */
test.describe('TC-DEV-011: devices admin authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces authorized selected org, 422 invalid selection, 403 empty/feature scope, and superadmin protection', async ({ request }) => {
    const rootToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(rootToken)
    const stamp = randomUUID()
    const password = `Aa1!${randomBytes(16).toString('hex')}`

    const createdOrgIds: string[] = []
    const createdRoleIds: string[] = []
    const createdUserIds: string[] = []

    async function createRole(label: string, acl: { features: string[]; organizations: string[] | null; isSuperAdmin?: boolean }): Promise<string> {
      const roleId = await createRoleFixture(request, rootToken, { name: `TC-DEV-011 ${label} ${stamp}`, tenantId })
      createdRoleIds.push(roleId)
      const res = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: rootToken,
        data: {
          roleId,
          features: acl.features,
          organizations: acl.organizations,
          isSuperAdmin: acl.isSuperAdmin === true,
        },
      })
      expect(res.status(), `role ACL save for ${label} should succeed`).toBe(200)
      return roleId
    }

    async function createUserOnly(label: string, organizationId: string, roles: string[]): Promise<{ id: string; email: string }> {
      const email = `tc-dev-011-${label}-${stamp}@example.com`
      const id = await createUserFixture(request, rootToken, { email, password, organizationId, roles })
      createdUserIds.push(id)
      return { id, email }
    }

    async function createUser(label: string, organizationId: string, roles: string[]): Promise<{ id: string; token: string }> {
      const { id, email } = await createUserOnly(label, organizationId, roles)
      const token = await getAuthToken(request, email, password)
      return { id, token }
    }

    try {
      const orgA = await createOrganizationInDb({ name: `TC-DEV-011 Org A ${stamp}`, tenantId })
      createdOrgIds.push(orgA)
      const orgB = await createOrganizationInDb({ name: `TC-DEV-011 Org B ${stamp}`, tenantId })
      createdOrgIds.push(orgB)
      const orgC = await createOrganizationInDb({ name: `TC-DEV-011 Org C ${stamp}`, tenantId })
      createdOrgIds.push(orgC)

      const multiOrgAdminRoleId = await createRole('multi-org-admin', {
        features: ['devices.admin', 'auth.users.list'],
        organizations: [orgA, orgB],
      })
      const unrestrictedAdminRoleId = await createRole('unrestricted-admin', {
        features: ['devices.admin', 'auth.users.list'],
        organizations: null,
      })
      const featureOrgARoleId = await createRole('feature-orgA', {
        features: ['devices.admin', 'auth.users.list'],
        organizations: [orgA],
      })
      const featureOrgBRoleId = await createRole('feature-orgB', {
        features: ['devices.view'],
        organizations: [orgB],
      })
      const ordinaryRoleId = await createRole('ordinary', {
        features: ['devices.view'],
        organizations: null,
      })
      const superRoleId = await createRole('superadmin', {
        features: ['*'],
        organizations: null,
        isSuperAdmin: true,
      })

      const multiOrgAdmin = await createUser('multi-admin', orgA, [multiOrgAdminRoleId])
      const unrestrictedAdmin = await createUser('unrestricted-admin', orgA, [unrestrictedAdminRoleId])
      const featureScopedAdmin = await createUser('feature-admin', orgA, [featureOrgARoleId, featureOrgBRoleId])
      const emptyScopeAdmin = await createUserOnly('empty-admin', orgA, [multiOrgAdminRoleId])
      await setUserAclInDb({
        userId: emptyScopeAdmin.id,
        tenantId,
        features: ['devices.admin'],
        organizations: [],
      })
      const emptyScopeToken = await getAuthToken(request, emptyScopeAdmin.email, password)

      const targetUserOrgA = await createUserOnly('target-orgA', orgA, [ordinaryRoleId])
      const targetUserOrgB = await createUserOnly('target-orgB', orgB, [ordinaryRoleId])
      const superTargetOrgB = await createUserOnly('super-orgB', orgB, [superRoleId])

      // 1. Authorized non-home selected org (orgB while home org is orgA): POST/GET/PUT/DELETE succeed
      const orgBDevicePayload = devicePayload(targetUserOrgB.id, 'orgB')
      const createOrgBRes = await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
        token: multiOrgAdmin.token,
        selectedOrgId: orgB,
        data: orgBDevicePayload,
      })
      expect(createOrgBRes.status(), 'POST in authorized non-home orgB should return 201').toBe(201)
      const createdOrgBId = expectId((await readJsonSafe<{ id?: string }>(createOrgBRes))?.id, 'device id')

      const rowsAfterCreate = await readDevicesForUsers([targetUserOrgB.id])
      const createdOrgBRow = rowsAfterCreate.find((row) => row.id === createdOrgBId)
      expect(createdOrgBRow?.organization_id).toBe(orgB)
      const initialOrgBPushToken = createdOrgBRow?.push_token ?? null
      expect(initialOrgBPushToken).toBeTruthy()

      const getOrgBRes = await apiRequestWithSelectedOrg(request, 'GET', `${ADMIN_PATH}/${createdOrgBId}`, {
        token: multiOrgAdmin.token,
        selectedOrgId: orgB,
      })
      expect(getOrgBRes.status()).toBe(200)

      const putOrgBRes = await apiRequestWithSelectedOrg(request, 'PUT', `${ADMIN_PATH}/${createdOrgBId}`, {
        token: multiOrgAdmin.token,
        selectedOrgId: orgB,
        data: { clientAppVersion: 'orgB-updated' },
      })
      expect(putOrgBRes.status()).toBe(200)

      // 2. Superadmin target protection still holds in non-home selected orgB
      const superDeviceRes = await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
        token: rootToken,
        selectedOrgId: orgB,
        data: devicePayload(superTargetOrgB.id, 'super-orgB'),
      })
      expect(superDeviceRes.status()).toBe(201)
      const superDeviceId = expectId((await readJsonSafe<{ id?: string }>(superDeviceRes))?.id, 'super device id')
      const superBefore = await readDevicesForUsers([superTargetOrgB.id])

      for (const response of [
        await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
          token: multiOrgAdmin.token,
          selectedOrgId: orgB,
          data: devicePayload(superTargetOrgB.id, 'super-denied'),
        }),
        await apiRequestWithSelectedOrg(request, 'PUT', `${ADMIN_PATH}/${superDeviceId}`, {
          token: multiOrgAdmin.token,
          selectedOrgId: orgB,
          data: { clientAppVersion: 'tampered' },
        }),
        await apiRequestWithSelectedOrg(request, 'DELETE', `${ADMIN_PATH}/${superDeviceId}`, {
          token: multiOrgAdmin.token,
          selectedOrgId: orgB,
        }),
      ]) {
        expect(response.status(), 'non-superadmin targeting superadmin in orgB must be 403').toBe(403)
      }
      expect(await readDevicesForUsers([superTargetOrgB.id])).toEqual(superBefore)

      // 3. Stale/nonexistent and out-of-scope om_selected_org -> 422 organization_selection_invalid
      const staleOrgId = randomUUID()
      const orgBBeforeInvalid = await readDevicesForUsers([targetUserOrgB.id])
      for (const invalidOrgId of [staleOrgId, orgC]) {
        const invalidGet = await apiRequestWithSelectedOrg(request, 'GET', `${ADMIN_PATH}/${createdOrgBId}`, {
          token: multiOrgAdmin.token,
          selectedOrgId: invalidOrgId,
        })
        expect(invalidGet.status(), `GET with invalid org ${invalidOrgId} should return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(invalidGet))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(invalidGet), 'GET 422 should expire stale om_selected_org cookie').toBe(true)

        const invalidPost = await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
          token: multiOrgAdmin.token,
          selectedOrgId: invalidOrgId,
          data: devicePayload(targetUserOrgB.id, 'invalid-post'),
        })
        expect(invalidPost.status(), `POST with invalid org ${invalidOrgId} should return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(invalidPost))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(invalidPost), 'POST 422 must preserve cookie').toBe(false)

        const invalidPut = await apiRequestWithSelectedOrg(request, 'PUT', `${ADMIN_PATH}/${createdOrgBId}`, {
          token: multiOrgAdmin.token,
          selectedOrgId: invalidOrgId,
          data: { clientAppVersion: 'should-not-apply' },
        })
        expect(invalidPut.status(), `PUT with invalid org ${invalidOrgId} should return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(invalidPut))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(invalidPut), 'PUT 422 must preserve cookie').toBe(false)

        const invalidDelete = await apiRequestWithSelectedOrg(request, 'DELETE', `${ADMIN_PATH}/${createdOrgBId}`, {
          token: multiOrgAdmin.token,
          selectedOrgId: invalidOrgId,
        })
        expect(invalidDelete.status(), `DELETE with invalid org ${invalidOrgId} should return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(invalidDelete))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(invalidDelete), 'DELETE 422 must preserve cookie').toBe(false)
      }
      expect(await readDevicesForUsers([targetUserOrgB.id])).toEqual(orgBBeforeInvalid)

      // 4. Explicitly empty organization scope -> 403 without clearing cookie (even with stale cookie)
      for (const response of [
        await apiRequestWithSelectedOrg(request, 'GET', `${ADMIN_PATH}/${createdOrgBId}`, {
          token: emptyScopeToken,
          selectedOrgId: staleOrgId,
        }),
        await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
          token: emptyScopeToken,
          selectedOrgId: staleOrgId,
          data: devicePayload(targetUserOrgB.id, 'empty-scope'),
        }),
        await apiRequestWithSelectedOrg(request, 'PUT', `${ADMIN_PATH}/${createdOrgBId}`, {
          token: emptyScopeToken,
          selectedOrgId: staleOrgId,
          data: { clientAppVersion: 'empty-scope-denied' },
        }),
        await apiRequestWithSelectedOrg(request, 'DELETE', `${ADMIN_PATH}/${createdOrgBId}`, {
          token: emptyScopeToken,
          selectedOrgId: staleOrgId,
        }),
      ]) {
        expect(response.status(), 'empty organization scope must return 403').toBe(403)
        expect(hasExpiredSelectedOrgCookie(response), 'empty-scope 403 must not clear cookie').toBe(false)
      }
      expect(await readDevicesForUsers([targetUserOrgB.id])).toEqual(orgBBeforeInvalid)

      // 5. Feature-scope-restricted admin: devices.admin in orgA only, devices.view in orgB
      const featureCreateOrgA = await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
        token: featureScopedAdmin.token,
        selectedOrgId: orgA,
        data: devicePayload(targetUserOrgA.id, 'feature-orgA'),
      })
      expect(featureCreateOrgA.status(), 'feature-scoped admin should succeed in orgA').toBe(201)
      const featureDeviceOrgAId = expectId((await readJsonSafe<{ id?: string }>(featureCreateOrgA))?.id, 'orgA device id')

      const featureGetOrgA = await apiRequestWithSelectedOrg(request, 'GET', `${ADMIN_PATH}/${featureDeviceOrgAId}`, {
        token: featureScopedAdmin.token,
        selectedOrgId: orgA,
      })
      expect(featureGetOrgA.status()).toBe(200)

      const orgBBeforeFeatureDenied = await readDevicesForUsers([targetUserOrgB.id])
      for (const response of [
        await apiRequestWithSelectedOrg(request, 'GET', `${ADMIN_PATH}/${createdOrgBId}`, {
          token: featureScopedAdmin.token,
          selectedOrgId: orgB,
        }),
        await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
          token: featureScopedAdmin.token,
          selectedOrgId: orgB,
          data: devicePayload(targetUserOrgB.id, 'feature-orgB-denied'),
        }),
        await apiRequestWithSelectedOrg(request, 'PUT', `${ADMIN_PATH}/${createdOrgBId}`, {
          token: featureScopedAdmin.token,
          selectedOrgId: orgB,
          data: { clientAppVersion: 'feature-denied' },
        }),
        await apiRequestWithSelectedOrg(request, 'DELETE', `${ADMIN_PATH}/${createdOrgBId}`, {
          token: featureScopedAdmin.token,
          selectedOrgId: orgB,
        }),
      ]) {
        expect(response.status(), 'feature-scoped admin must get 403 in orgB').toBe(403)
        expect(hasExpiredSelectedOrgCookie(response), 'feature-scope 403 must not clear cookie').toBe(false)
      }
      expect(await readDevicesForUsers([targetUserOrgB.id])).toEqual(orgBBeforeFeatureDenied)

      // 6. Unrestricted admin with __all__:
      //    a) Re-registering an existing orgB device preserves its orgB key and updates the single row & token in place
      const rotatedToken = `tc-dev-011-rotated-token-${randomUUID()}`
      const reRegisterAllOrgs = await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
        token: unrestrictedAdmin.token,
        selectedOrgId: '__all__',
        data: {
          ...orgBDevicePayload,
          pushToken: rotatedToken,
        },
      })
      expect(reRegisterAllOrgs.status(), 're-registering existing orgB device from __all__ should return 201').toBe(201)
      const reRegisterBody = await readJsonSafe<{ id?: string; revived?: boolean }>(reRegisterAllOrgs)
      expect(reRegisterBody?.id).toBe(createdOrgBId)
      expect(reRegisterBody?.revived).toBe(false)

      const rowsAfterReRegister = (await readDevicesForUsers([targetUserOrgB.id])).filter(
        (row) => row.device_id === orgBDevicePayload.deviceId,
      )
      expect(rowsAfterReRegister).toHaveLength(1)
      expect(rowsAfterReRegister[0]?.id).toBe(createdOrgBId)
      expect(rowsAfterReRegister[0]?.organization_id).toBe(orgB)
      expect(rowsAfterReRegister[0]?.push_token).toBeTruthy()
      expect(rowsAfterReRegister[0]?.push_token).not.toBe(initialOrgBPushToken)

      //    b) Fresh registration from __all__ derives targetUserOrgB's verified organization (orgB, never admin home orgA or null)
      const allOrgsCreate = await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
        token: unrestrictedAdmin.token,
        selectedOrgId: '__all__',
        data: devicePayload(targetUserOrgB.id, 'all-orgs'),
      })
      expect(allOrgsCreate.status(), 'unrestricted admin POST with __all__ should return 201').toBe(201)
      const allOrgsDeviceId = expectId((await readJsonSafe<{ id?: string }>(allOrgsCreate))?.id, '__all__ device id')
      const allOrgsRows = await readDevicesForUsers([targetUserOrgB.id])
      expect(allOrgsRows.find((row) => row.id === allOrgsDeviceId)?.organization_id).toBe(orgB)

      const allOrgsGet = await apiRequestWithSelectedOrg(request, 'GET', `${ADMIN_PATH}/${allOrgsDeviceId}`, {
        token: unrestrictedAdmin.token,
        selectedOrgId: '__all__',
      })
      expect(allOrgsGet.status()).toBe(200)

      const allOrgsPut = await apiRequestWithSelectedOrg(request, 'PUT', `${ADMIN_PATH}/${allOrgsDeviceId}`, {
        token: unrestrictedAdmin.token,
        selectedOrgId: '__all__',
        data: { clientAppVersion: 'all-updated' },
      })
      expect(allOrgsPut.status()).toBe(200)

      const allOrgsDelete = await apiRequestWithSelectedOrg(request, 'DELETE', `${ADMIN_PATH}/${allOrgsDeviceId}`, {
        token: unrestrictedAdmin.token,
        selectedOrgId: '__all__',
      })
      expect(allOrgsDelete.status()).toBe(200)

      //    c) Ambiguous re-registration from __all__ (same deviceId registered in both orgA and orgB) -> 400 organization_scope_required
      const ambiguousDevicePayload = devicePayload(targetUserOrgB.id, 'ambiguous')
      const ambigOrgARes = await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
        token: unrestrictedAdmin.token,
        selectedOrgId: orgA,
        data: ambiguousDevicePayload,
      })
      expect(ambigOrgARes.status()).toBe(201)
      const ambigOrgBRes = await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
        token: unrestrictedAdmin.token,
        selectedOrgId: orgB,
        data: ambiguousDevicePayload,
      })
      expect(ambigOrgBRes.status()).toBe(201)
      const ambigBefore = (await readDevicesForUsers([targetUserOrgB.id])).filter(
        (row) => row.device_id === ambiguousDevicePayload.deviceId,
      )
      expect(ambigBefore).toHaveLength(2)

      const ambigAllRes = await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
        token: unrestrictedAdmin.token,
        selectedOrgId: '__all__',
        data: { ...ambiguousDevicePayload, pushToken: `tc-dev-011-ambig-rejected-${randomUUID()}` },
      })
      expect(ambigAllRes.status(), 'ambiguous __all__ re-registration must require a concrete org').toBe(400)
      expect((await readJsonSafe<{ code?: string }>(ambigAllRes))?.code).toBe('organization_scope_required')
      const ambigAfter = (await readDevicesForUsers([targetUserOrgB.id])).filter(
        (row) => row.device_id === ambiguousDevicePayload.deviceId,
      )
      expect(ambigAfter).toEqual(ambigBefore)

      // Clean delete in authorized non-home orgB
      const delOrgBRes = await apiRequestWithSelectedOrg(request, 'DELETE', `${ADMIN_PATH}/${createdOrgBId}`, {
        token: multiOrgAdmin.token,
        selectedOrgId: orgB,
      })
      expect(delOrgBRes.status()).toBe(200)
    } finally {
      if (createdUserIds.length > 0) {
        await withClient(async (client) => {
          await client.query('delete from user_devices where user_id = any($1::uuid[])', [createdUserIds])
        })
      }
      for (const userId of createdUserIds) {
        await deleteUserAclInDb(userId).catch(() => undefined)
        await deleteUserIfExists(request, rootToken, userId)
      }
      for (const roleId of createdRoleIds.reverse()) {
        await deleteRoleIfExists(request, rootToken, roleId)
      }
      for (const orgId of createdOrgIds.reverse()) {
        await deleteOrganizationInDb(orgId).catch(() => undefined)
      }
    }
  })
})
