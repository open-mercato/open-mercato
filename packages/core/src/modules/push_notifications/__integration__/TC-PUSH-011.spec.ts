import { expect, test } from '@playwright/test'
import { createQueue } from '@open-mercato/queue'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  connectFakePushChannel,
  deleteChannelIfExists,
  deleteDeliveriesForDevice,
  deleteFakePushDevice,
  DEVICES_PATH,
  isDeviceSoftDeleted,
  makeFakePushToken,
  readLatestDelivery,
  resolveQueueBaseDir,
} from '@open-mercato/core/helpers/integration/pushFake'

test('TC-PUSH-011: a delayed token enables push, then a provider switch invalidates the queued job', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId, userId } = getTokenScope(token)
  const deviceId = `qa-push-011-${Date.now()}`
  let channelId: string | null = null
  let id: string | null = null
  try {
    channelId = await connectFakePushChannel(request, token, 'expo', 'TC-PUSH-011 Expo')
    for (const pushProvider of ['apns', 'expo']) {
      const registration = await apiRequest(request, 'POST', DEVICES_PATH, {
        token, data: {
          deviceId, platform: 'ios', pushProvider,
          ...(pushProvider === 'apns' ? { pushToken: makeFakePushToken('apns').pushToken } : {}),
        },
      })
      expect(registration.status()).toBe(201)
      const registeredId = expectId((await readJsonSafe<{ id: string }>(registration))?.id, 'Expected a device ID')
      if (id) expect(registeredId).toBe(id)
      id = registeredId
    }
    const registeredDeviceId = expectId(id, 'Expected a registered device')
    const beforeToken = await apiRequest(request, 'POST', '/api/push_notifications/custom-send', {
      token, data: { recipientUserId: userId, deviceId: registeredDeviceId, title: 'TC-PUSH-011 awaiting Expo token' },
    })
    expect(beforeToken.status()).toBe(200)
    expect(await readJsonSafe(beforeToken)).toMatchObject({ matched: 0, enqueued: 0, failed: 0, warning: 'no_matching_devices_in_scope' })
    const updated = await apiRequest(request, 'PUT', `${DEVICES_PATH}/${registeredDeviceId}`, {
      token, data: { pushToken: makeFakePushToken('expo').pushToken },
    })
    expect(updated.status()).toBe(200)
    const send = await apiRequest(request, 'POST', '/api/push_notifications/custom-send', {
      token, data: { recipientUserId: userId, deviceId: registeredDeviceId, title: 'TC-PUSH-011' },
    })
    expect(send.status()).toBe(201)
    expect(await readJsonSafe(send)).toMatchObject({ matched: 1, enqueued: 1, failed: 0 })
    await drainIntegrationQueue('push-deliveries')
    await expect.poll(async () => (await readLatestDelivery(tenantId, registeredDeviceId))?.status).toBe('sent')

    const pending = await withClient(async (client) => {
      const { rows } = await client.query<{ id: string; organization_id: string | null }>(
        `insert into push_notification_deliveries
           (tenant_id, organization_id, notification_type_id, user_device_id, user_id, provider, token_snapshot, payload, created_at, updated_at)
         select tenant_id, organization_id, notification_type_id, user_device_id, user_id, provider, token_snapshot, payload, now(), now()
         from push_notification_deliveries
         where tenant_id = $1 and user_device_id = $2 and user_id = $3 and status = 'sent'
         order by created_at desc limit 1
         returning id, organization_id`,
        [tenantId, registeredDeviceId, userId],
      )
      return rows[0]
    })

    const switched = await apiRequest(request, 'PUT', `${DEVICES_PATH}/${registeredDeviceId}`, {
      token, data: { pushProvider: 'apns', pushToken: makeFakePushToken('apns').pushToken },
    })
    expect(switched.status()).toBe(200)
    const queue = createQueue<{ deliveryId: string; tenantId: string; organizationId: string | null }>(
      'push-deliveries', 'local', { baseDir: resolveQueueBaseDir() },
    )
    try {
      await queue.enqueue({ deliveryId: pending.id, tenantId, organizationId: pending.organization_id })
    } finally {
      await queue.close()
    }
    await drainIntegrationQueue('push-deliveries')
    await expect.poll(() => readLatestDelivery(tenantId, registeredDeviceId)).toMatchObject({
      provider: 'expo', status: 'skipped', last_error: 'device_provider_changed',
    })
    expect(await isDeviceSoftDeleted(registeredDeviceId)).toBe(false)
  } finally {
    await deleteDeliveriesForDevice(id)
    await deleteFakePushDevice(request, token, id)
    await deleteChannelIfExists(request, token, channelId)
  }
})
