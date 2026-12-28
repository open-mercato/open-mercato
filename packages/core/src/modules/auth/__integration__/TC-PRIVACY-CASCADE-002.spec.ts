import { createHash, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  retryApiKeyVerification,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteEntityByPathIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'

/**
 * TC-PRIVACY-CASCADE-002: Deleting a staff user through the admin API cascades via
 * persistent `auth.user.deleted` subscribers to remove all per-user in-app rows across
 * notifications, notification_preferences, user_devices, push_notification_deliveries,
 * session api_keys (`session_user_id`), perspectives, dashboard_layouts, and
 * dashboard_user_widgets, while preserving a second user's rows and preserving non-session
 * API keys (`created_by` kept as staff reference).
 *
 * Source: .ai/specs/GDPR/2026-11-16-privacy-coverage.md (Phase 1 / Integration Coverage)
 */

export const integrationMeta = {
  dependsOnModules: [
    'auth',
    'notifications',
    'push_notifications',
    'devices',
    'api_keys',
    'perspectives',
    'dashboards',
    'communication_channels',
  ],
}

const PUSH_STUB_PROVIDER = 'push_stub'

type UserCascadeCounts = {
  notifications: number
  notificationPreferences: number
  userDevices: number
  pushDeliveries: number
  sessionApiKeys: number
  perspectives: number
  dashboardLayouts: number
  dashboardUserWidgets: number
}

async function readUserCascadeCounts(tenantId: string, userId: string): Promise<UserCascadeCounts> {
  return withClient(async (client) => {
    const [
      notifications,
      notificationPreferences,
      userDevices,
      pushDeliveries,
      sessionApiKeys,
      perspectives,
      dashboardLayouts,
      dashboardUserWidgets,
    ] = await Promise.all([
      client.query<{ count: string }>(
        'select count(*)::text as count from notifications where tenant_id = $1 and recipient_user_id = $2',
        [tenantId, userId],
      ),
      client.query<{ count: string }>(
        'select count(*)::text as count from notification_preferences where tenant_id = $1 and user_id = $2',
        [tenantId, userId],
      ),
      client.query<{ count: string }>(
        'select count(*)::text as count from user_devices where tenant_id = $1 and user_id = $2',
        [tenantId, userId],
      ),
      client.query<{ count: string }>(
        'select count(*)::text as count from push_notification_deliveries where tenant_id = $1 and user_id = $2',
        [tenantId, userId],
      ),
      client.query<{ count: string }>(
        'select count(*)::text as count from api_keys where tenant_id = $1 and session_user_id = $2',
        [tenantId, userId],
      ),
      client.query<{ count: string }>(
        'select count(*)::text as count from perspectives where tenant_id = $1 and user_id = $2',
        [tenantId, userId],
      ),
      client.query<{ count: string }>(
        'select count(*)::text as count from dashboard_layouts where tenant_id = $1 and user_id = $2',
        [tenantId, userId],
      ),
      client.query<{ count: string }>(
        'select count(*)::text as count from dashboard_user_widgets where tenant_id = $1 and user_id = $2',
        [tenantId, userId],
      ),
    ])

    return {
      notifications: Number(notifications.rows[0]?.count ?? 0),
      notificationPreferences: Number(notificationPreferences.rows[0]?.count ?? 0),
      userDevices: Number(userDevices.rows[0]?.count ?? 0),
      pushDeliveries: Number(pushDeliveries.rows[0]?.count ?? 0),
      sessionApiKeys: Number(sessionApiKeys.rows[0]?.count ?? 0),
      perspectives: Number(perspectives.rows[0]?.count ?? 0),
      dashboardLayouts: Number(dashboardLayouts.rows[0]?.count ?? 0),
      dashboardUserWidgets: Number(dashboardUserWidgets.rows[0]?.count ?? 0),
    }
  })
}

async function ensurePushStubChannel(tenantId: string): Promise<{ channelId: string; createdByTest: boolean }> {
  return withClient(async (client) => {
    const existing = await client.query<{ id: string }>(
      `select id
         from communication_channels
        where tenant_id = $1
          and provider_key = $2
          and channel_type = 'push'
          and user_id is null
          and deleted_at is null
          and is_active = true
          and status = 'connected'
        limit 1`,
      [tenantId, PUSH_STUB_PROVIDER],
    )
    if (existing.rows[0]?.id) {
      return { channelId: existing.rows[0].id, createdByTest: false }
    }
    const inserted = await client.query<{ id: string }>(
      `insert into communication_channels
         (provider_key, channel_type, display_name, is_active, status, tenant_id, organization_id, created_at, updated_at)
       values ($1, 'push', 'TC-PRIVACY-CASCADE-002 Push Stub', true, 'connected', $2, null, now(), now())
       returning id`,
      [PUSH_STUB_PROVIDER, tenantId],
    )
    return { channelId: inserted.rows[0].id, createdByTest: true }
  })
}

async function readLatestDeliveryStatus(tenantId: string, userDeviceId: string): Promise<string | null> {
  return withClient(async (client) => {
    const res = await client.query<{ status: string }>(
      `select status
         from push_notification_deliveries
        where tenant_id = $1 and user_device_id = $2
        order by created_at desc
        limit 1`,
      [tenantId, userDeviceId],
    )
    return res.rows[0]?.status ?? null
  })
}

async function resolveOptOutableNotificationTypeId(
  request: APIRequestContext,
  adminToken: string,
): Promise<string> {
  const res = await apiRequest(request, 'GET', '/api/notifications/types', { token: adminToken })
  if (res.ok()) {
    const body = await readJsonSafe<{
      items?: Array<{ id?: string; nonOptOut?: boolean; channels?: string[] | null }>
    }>(res)
    const candidate = body?.items?.find(
      (item) =>
        typeof item.id === 'string'
        && item.id.length > 0
        && item.nonOptOut !== true
        && (!Array.isArray(item.channels) || item.channels.includes('in_app')),
    )
    if (candidate?.id) return candidate.id
  }
  return 'qa.privacy.cascade002.preference'
}

type CreatedUserFixtures = {
  userId: string
  token: string
  deviceId: string
  notificationId: string
  sessionKeyId: string
  sessionKeySecret: string
  perspectiveId: string
}

async function seedAllPerUserFixtures(input: {
  request: APIRequestContext
  adminToken: string
  tenantId: string
  organizationId: string
  roleId: string
  userId: string
  userToken: string
  label: string
  stamp: string
  tableId: string
  preferenceTypeId: string
}): Promise<CreatedUserFixtures> {
  const {
    request,
    adminToken,
    tenantId,
    organizationId,
    roleId,
    userId,
    userToken,
    label,
    stamp,
    tableId,
    preferenceTypeId,
  } = input

  // 1. Device (POST /api/devices)
  const tokenTail = randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()
  const deviceRes = await apiRequest(request, 'POST', '/api/devices', {
    token: userToken,
    data: {
      deviceId: `qa-cascade002-${label}-${stamp}`,
      platform: 'android',
      pushToken: `qa-push-stub-cascade002-${label}-${tokenTail}`,
      pushProvider: PUSH_STUB_PROVIDER,
    },
  })
  expect(deviceRes.status(), `POST /api/devices for ${label} should return 201`).toBe(201)
  const deviceId = expectId(
    (await readJsonSafe<{ id?: string }>(deviceRes))?.id,
    `device id for ${label}`,
  )

  // 2. Notification + real push delivery trigger (POST /api/notifications)
  const notifRes = await apiRequest(request, 'POST', '/api/notifications', {
    token: adminToken,
    data: {
      recipientUserId: userId,
      type: 'admin.custom_message',
      title: `TC-PRIVACY-CASCADE-002 ${label} ${stamp}`,
      body: `Cascade test notification for ${label}`,
      data: { probe: `cascade002-${label}-${stamp}` },
    },
  })
  expect(notifRes.status(), `POST /api/notifications for ${label} should return 201`).toBe(201)
  const notificationId = expectId(
    (await readJsonSafe<{ id?: string }>(notifRes))?.id,
    `notification id for ${label}`,
  )

  // 3. Notification preference (PUT /api/notifications/preferences)
  const prefRes = await apiRequest(request, 'PUT', '/api/notifications/preferences', {
    token: userToken,
    data: {
      preferences: [
        {
          notificationTypeId: preferenceTypeId,
          channel: 'in_app',
          enabled: false,
        },
      ],
    },
  })
  expect(prefRes.status(), `PUT /api/notifications/preferences for ${label} should return 200`).toBe(200)
  await expect(prefRes.json()).resolves.toMatchObject({ ok: true })

  // 4. Session API key (POST /api/api_keys/keys + bind session_user_id)
  const keyRes = await apiRequest(request, 'POST', '/api/api_keys/keys', {
    token: adminToken,
    data: {
      name: `Cascade002 Session ${label} ${stamp}`,
      tenantId,
      organizationId,
      roles: [roleId],
    },
  })
  expect(keyRes.status(), `POST /api/api_keys/keys for ${label} should return 201`).toBe(201)
  const keyBody = await readJsonSafe<{ id?: string; secret?: string }>(keyRes)
  const sessionKeyId = expectId(keyBody?.id, `session api key id for ${label}`)
  const sessionKeySecret = expectId(keyBody?.secret, `session api key secret for ${label}`)
  await withClient(async (client) => {
    await client.query(
      `update api_keys
          set created_by = $1,
              session_user_id = $1,
              session_token_hash = $2,
              expires_at = now() + interval '30 minutes'
        where id = $3 and tenant_id = $4 and organization_id = $5`,
      [
        userId,
        createHash('sha256').update(`sess_${randomUUID().replace(/-/g, '')}`).digest('hex'),
        sessionKeyId,
        tenantId,
        organizationId,
      ],
    )
  })

  // 5. Private perspective (POST /api/perspectives/[tableId])
  const perspRes = await apiRequest(
    request,
    'POST',
    `/api/perspectives/${encodeURIComponent(tableId)}`,
    {
      token: userToken,
      data: {
        name: `Cascade002 View ${label} ${stamp}`,
        settings: { pageSize: 25 },
        isDefault: true,
        createOnly: true,
      },
    },
  )
  expect(perspRes.status(), `POST /api/perspectives for ${label} should return 200`).toBe(200)
  const perspBody = await readJsonSafe<{ perspective?: { id?: string } }>(perspRes)
  const perspectiveId = expectId(perspBody?.perspective?.id, `perspective id for ${label}`)

  // 6. Dashboard layout (GET + PUT /api/dashboards/layout)
  const dashGetRes = await apiRequest(request, 'GET', '/api/dashboards/layout', { token: userToken })
  expect(dashGetRes.status(), `GET /api/dashboards/layout for ${label} should return 200`).toBe(200)
  const dashGetBody = await readJsonSafe<{ allowedWidgetIds?: string[] }>(dashGetRes)
  const allowedWidgetIds = Array.isArray(dashGetBody?.allowedWidgetIds) ? dashGetBody.allowedWidgetIds : []
  const layoutItems = allowedWidgetIds.length > 0
    ? [{ id: randomUUID(), widgetId: allowedWidgetIds[0], order: 0, priority: 0, size: 'md' as const }]
    : []

  const dashPutRes = await apiRequest(request, 'PUT', '/api/dashboards/layout', {
    token: userToken,
    data: { items: layoutItems },
  })
  expect(dashPutRes.status(), `PUT /api/dashboards/layout for ${label} should return 200`).toBe(200)
  await expect(dashPutRes.json()).resolves.toMatchObject({ ok: true })

  // 7. Dashboard user widgets override (PUT /api/dashboards/users/widgets)
  const userWidgetsRes = await apiRequest(request, 'PUT', '/api/dashboards/users/widgets', {
    token: adminToken,
    data: {
      userId,
      mode: 'override',
      widgetIds: allowedWidgetIds.slice(0, 1),
    },
  })
  expect(userWidgetsRes.status(), `PUT /api/dashboards/users/widgets for ${label} should return 200`).toBe(200)
  await expect(userWidgetsRes.json()).resolves.toMatchObject({ ok: true, mode: 'override' })

  return {
    userId,
    token: userToken,
    deviceId,
    notificationId,
    sessionKeyId,
    sessionKeySecret,
    perspectiveId,
  }
}

test.describe('TC-PRIVACY-CASCADE-002: staff delete cascades across all per-user in-app stores', () => {
  test('removes notifications, preferences, devices, push deliveries, session API keys, perspectives, and dashboards while isolating control user', async ({
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)

    const stamp = randomUUID().replace(/-/g, '').slice(0, 12)
    const password = `PrivacyCascade002-${stamp}!`
    const targetEmail = `qa-privacy-cascade-002-target-${stamp}@example.test`
    const controlEmail = `qa-privacy-cascade-002-control-${stamp}@example.test`
    const tableId = `qa.privacy.cascade002.${stamp}`

    let createdPushStubChannelId: string | null = null
    let roleId: string | null = null
    let targetUserId: string | null = null
    let controlUserId: string | null = null
    let targetFixtures: CreatedUserFixtures | null = null
    let controlFixtures: CreatedUserFixtures | null = null
    let targetRegularKeyId: string | null = null
    let targetRegularKeySecret: string | null = null

    try {
      const pushChannel = await ensurePushStubChannel(tenantId)
      if (pushChannel.createdByTest) {
        createdPushStubChannelId = pushChannel.channelId
      }

      // 1. Create a shared fixture role with all self-service permissions needed by the two users.
      roleId = await createRoleFixture(request, adminToken, {
        name: `privacy-cascade-002-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: [
          'notifications.view',
          'notifications.manage_preferences',
          'devices.view',
          'devices.manage',
          'perspectives.use',
          'dashboards.view',
          'dashboards.configure',
          'api_keys.view',
        ],
        organizations: [organizationId],
      })

      targetUserId = await createUserFixture(request, adminToken, {
        email: targetEmail,
        password,
        organizationId,
        roles: [roleId],
        name: `Privacy Cascade002 Target ${stamp}`,
      })
      controlUserId = await createUserFixture(request, adminToken, {
        email: controlEmail,
        password,
        organizationId,
        roles: [roleId],
        name: `Privacy Cascade002 Control ${stamp}`,
      })

      const targetToken = await getAuthToken(request, targetEmail, password)
      const controlToken = await getAuthToken(request, controlEmail, password)
      const preferenceTypeId = await resolveOptOutableNotificationTypeId(request, adminToken)

      // 2. Seed all 7 per-user data classes (8 tables) through real APIs for both users.
      targetFixtures = await seedAllPerUserFixtures({
        request,
        adminToken,
        tenantId,
        organizationId,
        roleId,
        userId: targetUserId,
        userToken: targetToken,
        label: 'target',
        stamp,
        tableId,
        preferenceTypeId,
      })
      controlFixtures = await seedAllPerUserFixtures({
        request,
        adminToken,
        tenantId,
        organizationId,
        roleId,
        userId: controlUserId,
        userToken: controlToken,
        label: 'control',
        stamp,
        tableId,
        preferenceTypeId,
      })

      // Also create a regular non-session API key with created_by = targetUserId (session_user_id IS NULL)
      // to verify only session API keys are deleted while created_by stays as a staff reference.
      const regularKeyRes = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: adminToken,
        data: {
          name: `Cascade002 Regular Control ${stamp}`,
          tenantId,
          organizationId,
          roles: [roleId],
        },
      })
      expect(regularKeyRes.status(), 'POST /api/api_keys/keys (regular control) should return 201').toBe(201)
      const regularKeyBody = await readJsonSafe<{ id?: string; secret?: string }>(regularKeyRes)
      targetRegularKeyId = expectId(regularKeyBody?.id, 'regular control api key id')
      targetRegularKeySecret = expectId(regularKeyBody?.secret, 'regular control api key secret')
      await withClient(async (client) => {
        await client.query(
          `update api_keys
              set created_by = $1,
                  session_user_id = null,
                  session_token_hash = null
            where id = $2 and tenant_id = $3`,
          [targetUserId, targetRegularKeyId, tenantId],
        )
      })

      // 3. Drain real queues so notifications:deliver + send-push create and deliver push_notification_deliveries rows.
      await drainIntegrationQueue('events')
      await drainIntegrationQueue('push-deliveries')

      await expect
        .poll(() => readLatestDeliveryStatus(tenantId, targetFixtures!.deviceId), {
          timeout: 30_000,
          message: 'target push delivery should reach sent before user delete',
        })
        .toBe('sent')
      await expect
        .poll(() => readLatestDeliveryStatus(tenantId, controlFixtures!.deviceId), {
          timeout: 30_000,
          message: 'control push delivery should reach sent before user delete',
        })
        .toBe('sent')

      // Verify all three API keys authenticate before deletion.
      await withCredentialIsolatedRequest(async (isolated) => {
        const authCheck = (secret: string) =>
          isolated.post('/api/auth/feature-check', {
            headers: { 'x-api-key': secret },
            data: { features: [] },
          })
        expect(
          (await retryApiKeyVerification(() => authCheck(targetFixtures!.sessionKeySecret))).status(),
          'target session key must authenticate before delete',
        ).toBe(200)
        expect(
          (await retryApiKeyVerification(() => authCheck(controlFixtures!.sessionKeySecret))).status(),
          'control session key must authenticate before delete',
        ).toBe(200)
        expect(
          (await retryApiKeyVerification(() => authCheck(targetRegularKeySecret!))).status(),
          'regular non-session key must authenticate before delete',
        ).toBe(200)
      })

      // Precondition counts verification.
      const targetBefore = await readUserCascadeCounts(tenantId, targetUserId)
      const controlBefore = await readUserCascadeCounts(tenantId, controlUserId)

      expect(targetBefore.notifications, 'target notifications before delete').toBeGreaterThanOrEqual(1)
      expect(targetBefore.notificationPreferences, 'target notification_preferences before delete').toBe(1)
      expect(targetBefore.userDevices, 'target user_devices before delete').toBe(1)
      expect(targetBefore.pushDeliveries, 'target push_notification_deliveries before delete').toBeGreaterThanOrEqual(1)
      expect(targetBefore.sessionApiKeys, 'target session api_keys before delete').toBe(1)
      expect(targetBefore.perspectives, 'target perspectives before delete').toBe(1)
      expect(targetBefore.dashboardLayouts, 'target dashboard_layouts before delete').toBe(1)
      expect(targetBefore.dashboardUserWidgets, 'target dashboard_user_widgets before delete').toBe(1)

      expect(controlBefore.notifications, 'control notifications before delete').toBeGreaterThanOrEqual(1)
      expect(controlBefore.notificationPreferences, 'control notification_preferences before delete').toBe(1)
      expect(controlBefore.userDevices, 'control user_devices before delete').toBe(1)
      expect(controlBefore.pushDeliveries, 'control push_notification_deliveries before delete').toBeGreaterThanOrEqual(1)
      expect(controlBefore.sessionApiKeys, 'control session api_keys before delete').toBe(1)
      expect(controlBefore.perspectives, 'control perspectives before delete').toBe(1)
      expect(controlBefore.dashboardLayouts, 'control dashboard_layouts before delete').toBe(1)
      expect(controlBefore.dashboardUserWidgets, 'control dashboard_user_widgets before delete').toBe(1)

      // 4. Delete target staff user through the admin API and drain the real events queue.
      const deleteRes = await apiRequest(
        request,
        'DELETE',
        `/api/auth/users?id=${encodeURIComponent(targetUserId)}`,
        { token: adminToken },
      )
      expect(deleteRes.status(), 'DELETE /api/auth/users should return 200').toBe(200)
      await expect(deleteRes.json()).resolves.toMatchObject({ ok: true })

      await drainIntegrationQueue('events')

      // 5. Verify every per-user table is empty for the deleted staff user.
      const expectedEmpty: UserCascadeCounts = {
        notifications: 0,
        notificationPreferences: 0,
        userDevices: 0,
        pushDeliveries: 0,
        sessionApiKeys: 0,
        perspectives: 0,
        dashboardLayouts: 0,
        dashboardUserWidgets: 0,
      }
      await expect
        .poll(() => readUserCascadeCounts(tenantId, targetUserId as string), {
          timeout: 15_000,
          message: 'all per-user in-app rows for deleted staff user must be removed by auth.user.deleted subscribers',
        })
        .toEqual(expectedEmpty)

      // Verify deleted user's session key is rejected, while regular non-session key authored by them survives.
      const regularKeyCountAfter = await withClient(async (client) => {
        const res = await client.query<{ count: string }>(
          'select count(*)::text as count from api_keys where id = $1 and tenant_id = $2 and deleted_at is null',
          [targetRegularKeyId, tenantId],
        )
        return Number(res.rows[0]?.count ?? 0)
      })
      expect(regularKeyCountAfter, 'non-session API key with created_by = deleted user must stay intact').toBe(1)

      await withCredentialIsolatedRequest(async (isolated) => {
        const authCheck = (secret: string) =>
          isolated.post('/api/auth/feature-check', {
            headers: { 'x-api-key': secret },
            data: { features: [] },
          })
        expect(
          (await authCheck(targetFixtures!.sessionKeySecret)).status(),
          'deleted user session API key must be rejected',
        ).toBe(401)
        expect(
          (await authCheck(targetRegularKeySecret!)).status(),
          'regular non-session API key created by deleted user must still authenticate',
        ).toBe(200)
        expect(
          (await authCheck(controlFixtures!.sessionKeySecret)).status(),
          'control user session API key must remain valid',
        ).toBe(200)
      })

      // 6. Positive isolation control: second user's rows across all 8 tables remain intact (DB + API).
      const controlAfter = await readUserCascadeCounts(tenantId, controlUserId)
      expect(controlAfter, 'control user row counts must be unchanged after target deletion').toEqual(controlBefore)

      const [
        controlNotifsApi,
        controlPrefsApi,
        controlDevicesApi,
        controlPerspApi,
        controlDashApi,
      ] = await Promise.all([
        apiRequest(request, 'GET', '/api/notifications?pageSize=50', { token: controlToken }),
        apiRequest(request, 'GET', '/api/notifications/preferences', { token: controlToken }),
        apiRequest(request, 'GET', '/api/devices', { token: controlToken }),
        apiRequest(request, 'GET', `/api/perspectives/${encodeURIComponent(tableId)}`, { token: controlToken }),
        apiRequest(request, 'GET', '/api/dashboards/layout', { token: controlToken }),
      ])

      expect(controlNotifsApi.status()).toBe(200)
      const controlNotifsBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(controlNotifsApi)
      expect(controlNotifsBody?.items?.some((item) => item.id === controlFixtures!.notificationId)).toBe(true)

      expect(controlPrefsApi.status()).toBe(200)
      const controlPrefsBody = await readJsonSafe<{
        items?: Array<{ notificationTypeId?: string; channel?: string; enabled?: boolean }>
      }>(controlPrefsApi)
      expect(
        controlPrefsBody?.items?.some(
          (item) =>
            item.notificationTypeId === preferenceTypeId
            && item.channel === 'in_app'
            && item.enabled === false,
        ),
      ).toBe(true)

      expect(controlDevicesApi.status()).toBe(200)
      const controlDevicesBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(controlDevicesApi)
      expect(controlDevicesBody?.items?.some((item) => item.id === controlFixtures!.deviceId)).toBe(true)

      expect(controlPerspApi.status()).toBe(200)
      const controlPerspBody = await readJsonSafe<{ perspectives?: Array<{ id?: string }> }>(controlPerspApi)
      expect(controlPerspBody?.perspectives?.some((item) => item.id === controlFixtures!.perspectiveId)).toBe(true)

      expect(controlDashApi.status()).toBe(200)
    } finally {
      const apiKeyIds = [
        targetFixtures?.sessionKeyId ?? null,
        controlFixtures?.sessionKeyId ?? null,
        targetRegularKeyId,
      ].filter((id): id is string => typeof id === 'string' && id.length > 0)
      for (const keyId of apiKeyIds) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`, {
          token: adminToken,
        }).catch(() => undefined)
      }

      if (controlFixtures) {
        await deleteEntityByPathIfExists(
          request,
          controlFixtures.token,
          `/api/devices/${encodeURIComponent(controlFixtures.deviceId)}`,
        )
        await deleteEntityByPathIfExists(
          request,
          controlFixtures.token,
          `/api/perspectives/${encodeURIComponent(tableId)}/${encodeURIComponent(controlFixtures.perspectiveId)}`,
        )
      }

      const userIds = [targetUserId, controlUserId].filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      )
      await withClient(async (client) => {
        if (userIds.length > 0) {
          await client.query(
            'delete from push_notification_deliveries where tenant_id = $1 and user_id = any($2::uuid[])',
            [tenantId, userIds],
          )
          await client.query(
            'delete from notifications where tenant_id = $1 and recipient_user_id = any($2::uuid[])',
            [tenantId, userIds],
          )
          await client.query(
            'delete from notification_preferences where tenant_id = $1 and user_id = any($2::uuid[])',
            [tenantId, userIds],
          )
          await client.query(
            'delete from user_devices where tenant_id = $1 and user_id = any($2::uuid[])',
            [tenantId, userIds],
          )
          await client.query(
            'delete from perspectives where tenant_id = $1 and user_id = any($2::uuid[])',
            [tenantId, userIds],
          )
          await client.query(
            'delete from dashboard_layouts where tenant_id = $1 and user_id = any($2::uuid[])',
            [tenantId, userIds],
          )
          await client.query(
            'delete from dashboard_user_widgets where tenant_id = $1 and user_id = any($2::uuid[])',
            [tenantId, userIds],
          )
        }
        if (apiKeyIds.length > 0) {
          await client.query('delete from api_keys where tenant_id = $1 and id = any($2::uuid[])', [
            tenantId,
            apiKeyIds,
          ])
        }
        if (createdPushStubChannelId) {
          await client.query('delete from communication_channels where id = $1', [createdPushStubChannelId])
        }
      }).catch(() => undefined)

      await deleteUserIfExists(request, adminToken, targetUserId)
      await deleteUserIfExists(request, adminToken, controlUserId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
