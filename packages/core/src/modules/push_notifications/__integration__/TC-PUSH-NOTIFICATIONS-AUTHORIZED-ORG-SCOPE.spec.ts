import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'devices', 'communication_channels', 'push_notifications'],
}

const ALL_ORGS = '__all__'
const STUB_PROVIDER = 'push_stub'
const CUSTOM_SEND_PATH = '/api/push_notifications/custom-send'
const DELIVERIES_PATH = '/api/push_notifications/deliveries'
const DEVICES_PATH = '/api/devices'

type CleanupState = {
  superadminToken: string | null
  deliveryIds: string[]
  deviceIds: Array<{ id: string; organizationId: string }>
  channelId: string | null
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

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

async function seedPushStubChannel(tenantId: string): Promise<string> {
  return withClient(async (client) => {
    const res = await client.query(
      `insert into communication_channels
         (provider_key, channel_type, display_name, is_active, status, tenant_id, organization_id, created_at, updated_at)
       values ($1, 'push', $2, true, 'connected', $3, null, now(), now())
       returning id`,
      [STUB_PROVIDER, `QA PushScope Stub ${randomUUID().slice(0, 8)}`, tenantId],
    )
    return expectId(res.rows[0]?.id, 'seeded push_stub channel id')
  })
}

async function seedDelivery(input: {
  tenantId: string
  userId: string
  organizationId: string | null
  tokenTail: string
}): Promise<string> {
  return withClient(async (client) => {
    const res = await client.query(
      `insert into push_notification_deliveries
         (tenant_id, organization_id, notification_id, notification_type_id, user_device_id, user_id,
          provider, token_snapshot, status, attempts, payload, provider_response, created_at, updated_at)
       values ($1, $2, gen_random_uuid(), 'admin.custom_message', gen_random_uuid(), $3, $4, $5, 'sent', 1, $6::jsonb, $7::jsonb, now(), now())
       returning id`,
      [
        input.tenantId,
        input.organizationId,
        input.userId,
        STUB_PROVIDER,
        input.tokenTail,
        JSON.stringify({ title: 'Seeded delivery', body: 'Scope test', data: { type: 'admin.custom_message' } }),
        JSON.stringify({ externalMessageId: 'stub-scope', stub: true }),
      ],
    )
    return expectId(res.rows[0]?.id, 'seeded delivery id')
  })
}

async function countDeliveriesForDevice(tenantId: string, userDeviceId: string): Promise<number> {
  return withClient(async (client) => {
    const res = await client.query(
      'select count(*)::int as cnt from push_notification_deliveries where tenant_id = $1 and user_device_id = $2',
      [tenantId, userDeviceId],
    )
    return Number(res.rows[0]?.cnt ?? 0)
  })
}

async function readLatestDeliveryOrgForDevice(tenantId: string, userDeviceId: string): Promise<string | null> {
  return withClient(async (client) => {
    const res = await client.query(
      `select organization_id from push_notification_deliveries
        where tenant_id = $1 and user_device_id = $2
        order by created_at desc limit 1`,
      [tenantId, userDeviceId],
    )
    return (res.rows[0]?.organization_id as string | null | undefined) ?? null
  })
}

async function runCleanup(request: APIRequestContext, cleanup: CleanupState): Promise<void> {
  await withClient(async (client) => {
    for (const device of cleanup.deviceIds) {
      await client.query('delete from push_notification_deliveries where user_device_id = $1', [device.id]).catch(() => undefined)
    }
    for (const deliveryId of cleanup.deliveryIds) {
      await client.query('delete from push_notification_deliveries where id = $1', [deliveryId]).catch(() => undefined)
    }
    if (cleanup.channelId) {
      await client.query('delete from communication_channels where id = $1', [cleanup.channelId]).catch(() => undefined)
    }
  }).catch(() => undefined)

  if (!cleanup.superadminToken) return
  const token = cleanup.superadminToken
  for (const device of [...cleanup.deviceIds].reverse()) {
    await apiRequestWithSelectedOrg(request, 'DELETE', `${DEVICES_PATH}/${device.id}`, {
      token,
      selectedOrgId: device.organizationId,
    }).catch(() => undefined)
  }
  for (const userId of [...cleanup.userIds].reverse()) {
    await deleteUserIfExists(request, token, userId)
  }
  for (const roleId of [...cleanup.roleIds].reverse()) {
    await deleteRoleIfExists(request, token, roleId)
  }
  for (const orgId of [...cleanup.organizationIds].reverse()) {
    await deleteOrganizationIfExists(request, token, orgId)
  }
}

test.describe('TC-PUSH-NOTIFICATIONS-AUTHORIZED-ORG-SCOPE: Authorized organization scope on push_notifications API routes', () => {
  test('enforces cross-org isolation, 422 stale selection, 400 __all__ write rejection, empty-scope fail-closed, and valid Org B success', async ({
    request,
  }) => {
    test.setTimeout(180_000)
    const cleanup: CleanupState = {
      superadminToken: null,
      deliveryIds: [],
      deviceIds: [],
      channelId: null,
      userIds: [],
      roleIds: [],
      organizationIds: [],
    }

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const { tenantId, userId: superadminUserId } = getTokenScope(superadminToken)
      expectId(tenantId, 'superadmin tenantId')
      expectId(superadminUserId, 'superadmin userId')

      const stamp = randomUUID().slice(0, 8)
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA PushScope OrgA ${stamp}`,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA PushScope OrgB ${stamp}`,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA PushScope OrgC ${stamp}`,
      })
      cleanup.organizationIds.push(orgC)

      // Seed active push_stub channel and one device in Org A + one device in Org B for the same recipient user.
      cleanup.channelId = await seedPushStubChannel(tenantId)

      const registerDeviceA = await apiRequestWithSelectedOrg(request, 'POST', DEVICES_PATH, {
        token: superadminToken,
        selectedOrgId: orgA,
        data: {
          deviceId: `qa-push-scope-a-${stamp}`,
          platform: 'android',
          pushToken: `qa-push-stub-token-A-${stamp}`,
          pushProvider: STUB_PROVIDER,
        },
      })
      expect(registerDeviceA.status(), 'register device in orgA').toBe(201)
      const deviceA = expectId((await readJsonSafe<{ id?: string }>(registerDeviceA))?.id, 'deviceA id')
      cleanup.deviceIds.push({ id: deviceA, organizationId: orgA })

      const registerDeviceB = await apiRequestWithSelectedOrg(request, 'POST', DEVICES_PATH, {
        token: superadminToken,
        selectedOrgId: orgB,
        data: {
          deviceId: `qa-push-scope-b-${stamp}`,
          platform: 'android',
          pushToken: `qa-push-stub-token-B-${stamp}`,
          pushProvider: STUB_PROVIDER,
        },
      })
      expect(registerDeviceB.status(), 'register device in orgB').toBe(201)
      const deviceB = expectId((await readJsonSafe<{ id?: string }>(registerDeviceB))?.id, 'deviceB id')
      cleanup.deviceIds.push({ id: deviceB, organizationId: orgB })

      // Seed delivery log rows in Org A, Org B, and tenant-level (NULL org).
      const deliveryA = await seedDelivery({ tenantId, userId: superadminUserId, organizationId: orgA, tokenTail: 'ORGA1111' })
      cleanup.deliveryIds.push(deliveryA)
      const deliveryB = await seedDelivery({ tenantId, userId: superadminUserId, organizationId: orgB, tokenTail: 'ORGB2222' })
      cleanup.deliveryIds.push(deliveryB)
      const deliveryNull = await seedDelivery({ tenantId, userId: superadminUserId, organizationId: null, tokenTail: 'NULL3333' })
      cleanup.deliveryIds.push(deliveryNull)

      const pushFeatures = ['push_notifications.send_custom', 'push_notifications.view_deliveries']

      const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
        const roleId = await createRoleFixture(request, superadminToken, {
          tenantId,
          name: `qa-push-scope-${label}-${stamp}`,
        })
        cleanup.roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
        return roleId
      }

      const createScopedUser = async (label: string, homeOrgId: string, roleIds: string[]) => {
        const email = `qa-push-scope-${label}-${stamp}@example.com`
        const password = `Aa1!${randomBytes(12).toString('hex')}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
          name: `QA PushScope ${label}`,
        })
        cleanup.userIds.push(userId)
        const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
        return { userId, token }
      }

      // Role giving a non-push feature in home orgA + push features strictly in orgB.
      const roleHomeNonPush = await createScopedRole('home-nonpush', ['directory.organizations.view'], [orgA])
      const rolePushOrgB = await createScopedRole('push-orgb', pushFeatures, [orgB])
      const roleEmptyScope = await createScopedRole('push-empty', pushFeatures, [])

      const userOrgBWithHomeRole = await createScopedUser('orgb-with-home', orgA, [roleHomeNonPush, rolePushOrgB])
      const userOrgBNoHomeRole = await createScopedUser('orgb-no-home', orgA, [rolePushOrgB])
      const userEmptyScope = await createScopedUser('empty-scope', orgA, [roleEmptyScope])

      // 1. Authorized Org B works: custom-send fans out strictly to Org B (never Org A),
      //    detail reads Org B (200), list reads Org B (never Org A).
      const sendOrgB = await apiRequestWithSelectedOrg(request, 'POST', CUSTOM_SEND_PATH, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
        data: {
          recipientUserId: superadminUserId,
          title: `Authorized Org B push ${stamp}`,
          body: 'Should reach only Org B',
        },
      })
      expect(sendOrgB.status(), 'authorized custom-send in orgB should return 201').toBe(201)
      expect(await readJsonSafe(sendOrgB)).toMatchObject({ matched: 1, enqueued: 1, failed: 0 })
      expect(await countDeliveriesForDevice(tenantId, deviceB)).toBe(1)
      expect(await readLatestDeliveryOrgForDevice(tenantId, deviceB)).toBe(orgB)
      expect(await countDeliveriesForDevice(tenantId, deviceA)).toBe(0)

      const detailOrgB = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryB}`, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
      })
      expect(detailOrgB.status(), 'authorized detail GET in orgB should return 200').toBe(200)
      expect((await readJsonSafe<{ item?: { id?: string; organization_id?: string | null } }>(detailOrgB))?.item).toMatchObject({
        id: deliveryB,
        organization_id: orgB,
      })

      const listOrgB = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}?pageSize=100`, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
      })
      expect(listOrgB.status(), 'authorized list GET in orgB should return 200').toBe(200)
      const listOrgBItems = (await readJsonSafe<{ items?: Array<{ id?: string; organization_id?: string | null }> }>(listOrgB))?.items ?? []
      expect(listOrgBItems.some((item) => item.id === deliveryA || item.organization_id === orgA)).toBe(false)

      // 2. Cross-org isolation: feature-in-org-B user cannot target Org A device or read Org A / NULL-org deliveries.
      const crossOrgDeviceSend = await apiRequestWithSelectedOrg(request, 'POST', CUSTOM_SEND_PATH, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
        data: {
          recipientUserId: superadminUserId,
          deviceId: deviceA,
          title: `Cross-org device attempt ${stamp}`,
        },
      })
      expect(crossOrgDeviceSend.status(), 'targeting Org A device while scoped to Org B must match nothing').toBe(200)
      expect(await readJsonSafe(crossOrgDeviceSend)).toMatchObject({
        matched: 0,
        enqueued: 0,
        failed: 0,
        warning: 'no_matching_devices_in_scope',
      })
      expect(await countDeliveriesForDevice(tenantId, deviceA)).toBe(0)

      const missingDeliveryId = randomUUID()
      const missingDetail = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${missingDeliveryId}`, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
      })
      expect(missingDetail.status(), 'non-existent delivery must return 404').toBe(404)
      const missingDetailBody = await readJsonSafe(missingDetail)

      const crossOrgDetailA = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryA}`, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
      })
      expect(crossOrgDetailA.status(), 'orgB-scoped user reading orgA delivery must return 404 (no existence oracle)').toBe(404)
      expect(await readJsonSafe(crossOrgDetailA)).toEqual(missingDetailBody)

      const crossOrgDetailNull = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryNull}`, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
      })
      expect(crossOrgDetailNull.status(), 'orgB-scoped user reading NULL-org delivery must return 404 (no existence oracle)').toBe(404)
      expect(await readJsonSafe(crossOrgDetailNull)).toEqual(missingDetailBody)

      // Selecting unauthorized home orgA or unrelated orgC fails closed (403/422) on all 3 routes.
      for (const forbiddenOrgId of [orgA, orgC]) {
        const sendForbidden = await apiRequestWithSelectedOrg(request, 'POST', CUSTOM_SEND_PATH, {
          token: userOrgBWithHomeRole.token,
          selectedOrgId: forbiddenOrgId,
          data: { recipientUserId: superadminUserId, title: 'Forbidden org send' },
        })
        expect([403, 422]).toContain(sendForbidden.status())

        const detailForbidden = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryA}`, {
          token: userOrgBWithHomeRole.token,
          selectedOrgId: forbiddenOrgId,
        })
        expect([403, 422]).toContain(detailForbidden.status())

        const listForbidden = await apiRequestWithSelectedOrg(request, 'GET', DELIVERIES_PATH, {
          token: userOrgBWithHomeRole.token,
          selectedOrgId: forbiddenOrgId,
        })
        expect([403, 422]).toContain(listForbidden.status())
      }
      expect(await countDeliveriesForDevice(tenantId, deviceA)).toBe(0)

      // Superadmin explicitly narrowed to orgB cannot read orgA or NULL-org delivery via detail route (404).
      const superadminDetailB = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryB}`, {
        token: superadminToken,
        selectedOrgId: orgB,
      })
      expect(superadminDetailB.status()).toBe(200)
      const superadminDetailAWhenOrgB = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryA}`, {
        token: superadminToken,
        selectedOrgId: orgB,
      })
      expect(superadminDetailAWhenOrgB.status()).toBe(404)
      const superadminDetailNullWhenOrgB = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryNull}`, {
        token: superadminToken,
        selectedOrgId: orgB,
      })
      expect(superadminDetailNullWhenOrgB.status()).toBe(404)

      // 3. Stale/non-existent selected organization returns 422 organization_selection_invalid
      //    and clears om_selected_org cookie on GET only (never on writes).
      const staleOrgId = randomUUID()

      const staleDetail = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryA}`, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
      })
      expect(staleDetail.status(), 'stale org GET detail must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleDetail))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleDetail), 'stale GET detail must clear om_selected_org cookie').toBe(true)

      const staleList = await apiRequestWithSelectedOrg(request, 'GET', DELIVERIES_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
      })
      expect(staleList.status(), 'stale org GET list must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleList))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleList), 'stale GET list must clear om_selected_org cookie').toBe(true)

      const staleSend = await apiRequestWithSelectedOrg(request, 'POST', CUSTOM_SEND_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: { recipientUserId: superadminUserId, title: 'Stale send' },
      })
      expect(staleSend.status(), 'stale org POST custom-send must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleSend))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleSend), 'stale POST custom-send must NOT clear om_selected_org cookie').toBe(false)

      // 4. All-organizations (__all__) returns 400 organization_scope_required on custom-send,
      //    and scopes reads strictly to authorized orgs.
      const allOrgsSendSuperadmin = await apiRequestWithSelectedOrg(request, 'POST', CUSTOM_SEND_PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
        data: { recipientUserId: superadminUserId, title: 'All orgs send' },
      })
      expect(allOrgsSendSuperadmin.status(), '__all__ POST custom-send (superadmin) must return 400').toBe(400)
      expect((await readJsonSafe<{ code?: string }>(allOrgsSendSuperadmin))?.code).toBe('organization_scope_required')

      const allOrgsSendOrgBUser = await apiRequestWithSelectedOrg(request, 'POST', CUSTOM_SEND_PATH, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
        data: { recipientUserId: superadminUserId, title: 'All orgs send restricted' },
      })
      expect(allOrgsSendOrgBUser.status(), '__all__ POST custom-send (restricted) must return 400').toBe(400)
      expect((await readJsonSafe<{ code?: string }>(allOrgsSendOrgBUser))?.code).toBe('organization_scope_required')

      // userOrgBWithHomeRole has non-push role on home orgA: __all__ fails closed (403) before reading orgA.
      const allOrgsDetailSplitUser = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryA}`, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsDetailSplitUser.status()).toBe(403)

      // userOrgBNoHomeRole has push access only in orgB: __all__ reads orgB (200), hides orgA (404) and NULL-org (404).
      const allOrgsDetailOrgBForUserB = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryB}`, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsDetailOrgBForUserB.status()).toBe(200)

      const allOrgsDetailOrgAForUserB = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryA}`, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsDetailOrgAForUserB.status()).toBe(404)

      const allOrgsDetailNullForUserB = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${deliveryNull}`, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsDetailNullForUserB.status()).toBe(404)

      const allOrgsListForUserB = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}?pageSize=100`, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsListForUserB.status()).toBe(200)
      const allOrgsListItems = (await readJsonSafe<{ items?: Array<{ id?: string; organization_id?: string | null }> }>(allOrgsListForUserB))?.items ?? []
      expect(allOrgsListItems.some((item) => item.id === deliveryA || item.organization_id === orgA)).toBe(false)

      // Superadmin with __all__ can read Org A, Org B, and NULL-org deliveries.
      for (const id of [deliveryA, deliveryB, deliveryNull]) {
        const res = await apiRequestWithSelectedOrg(request, 'GET', `${DELIVERIES_PATH}/${id}`, {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
        })
        expect(res.status(), `superadmin __all__ GET detail ${id} should return 200`).toBe(200)
      }

      // 5. Empty organization scope fails closed (403/404) without falling back to home orgA.
      const emptySend = await apiRequest(request, 'POST', CUSTOM_SEND_PATH, {
        token: userEmptyScope.token,
        data: { recipientUserId: superadminUserId, title: 'Empty scope send' },
      })
      expect([403, 404]).toContain(emptySend.status())

      const emptyDetail = await apiRequest(request, 'GET', `${DELIVERIES_PATH}/${deliveryA}`, {
        token: userEmptyScope.token,
      })
      expect([403, 404]).toContain(emptyDetail.status())

      const emptyList = await apiRequest(request, 'GET', DELIVERIES_PATH, {
        token: userEmptyScope.token,
      })
      expect([200, 403, 404]).toContain(emptyList.status())
      if (emptyList.status() === 200) {
        expect(await readJsonSafe<{ items?: unknown[]; total?: number }>(emptyList)).toMatchObject({
          items: [],
          total: 0,
        })
      }

      // Final check: Org A device never received any push delivery throughout all negative tests.
      expect(await countDeliveriesForDevice(tenantId, deviceA)).toBe(0)
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
