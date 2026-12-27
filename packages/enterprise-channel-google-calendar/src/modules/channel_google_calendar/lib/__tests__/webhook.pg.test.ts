import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { CalendarConnection } from '@open-mercato/calendar-sync/modules/calendar_sync/data/entities'
import { handleCalendarWebhookRequest, sha256Hex } from '@open-mercato/calendar-sync/modules/calendar_sync/lib/webhook-handler'
import { createGoogleCalendarProviderAdapter } from '../calendar-adapter'

const clientUrl = process.env.OM_CALENDAR_SYNC_PG_URL
const testPostgres = clientUrl ? it : it.skip

testPostgres('only queues notifications authenticated by the stored watch token', async () => {
  const schema = 'watch_' + randomUUID().replaceAll('-', '')
  const orm = await MikroORM.init({
    clientUrl, schema, pool: { max: 1 }, entities: [CommunicationChannel, CalendarConnection, User],
  })
  try {
    await orm.em.execute('set search_path to "' + schema + '"')
    await orm.schema.create()
    const adapter = createGoogleCalendarProviderAdapter()
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID(), userId: randomUUID(), providerKey: adapter.providerKey }
    const token = randomUUID()
    const channelId = randomUUID()
    const owner = em.create(User, {
      id: scope.userId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      email: 'owner@example.test',
      isConfirmed: true,
    })
    const channel = em.create(CommunicationChannel, {
      ...scope, id: channelId, channelType: 'calendar', displayName: 'Calendar',
      channelState: { pushTokenHash: sha256Hex(token) },
    })
    const connection = em.create(CalendarConnection, {
      ...scope, channelId, externalCalendarId: 'primary', status: 'active',
    })
    await em.persist([owner, channel, connection]).flush()
    const enqueueInbound = jest.fn()
    for (const candidate of [randomUUID(), token]) {
      const request = new Request('https://example.test/api/calendar_sync/webhook/google_calendar', {
        method: 'POST',
        headers: {
          'x-goog-channel-id': channelId + '.watch',
          'x-goog-resource-state': 'exists',
          'x-goog-channel-token': candidate,
        },
      })
      const response = await handleCalendarWebhookRequest(request, adapter.providerKey, {
        em, getAdapter: () => adapter, enqueueInbound,
      })
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ accepted: true })
      expect(enqueueInbound).toHaveBeenCalledTimes(candidate === token ? 1 : 0)
    }
    expect(enqueueInbound).toHaveBeenCalledWith({ tenantId: scope.tenantId, connectionId: connection.id })

    owner.isConfirmed = false
    await em.flush()
    const deactivatedResponse = await handleCalendarWebhookRequest(
      new Request('https://example.test/api/calendar_sync/webhook/google_calendar', {
        method: 'POST',
        headers: {
          'x-goog-channel-id': channelId + '.watch',
          'x-goog-resource-state': 'exists',
          'x-goog-channel-token': token,
        },
      }),
      adapter.providerKey,
      { em: orm.em.fork(), getAdapter: () => adapter, enqueueInbound },
    )
    expect(deactivatedResponse.status).toBe(202)
    expect(await deactivatedResponse.json()).toEqual({ accepted: true })
    expect(enqueueInbound).toHaveBeenCalledTimes(1)
  } finally {
    try {
      await orm.em.execute('drop schema if exists "' + schema + '" cascade')
    } finally {
      await orm.close(true)
    }
  }
})
