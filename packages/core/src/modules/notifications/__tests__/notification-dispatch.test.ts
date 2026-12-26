import { createEventBus } from '@open-mercato/events/index'
import type { Notification } from '../data/entities'
import { emitNotificationCreated } from '../lib/notificationFactory'
import { NOTIFICATION_EVENTS } from '../lib/events'

const enqueue = jest.fn()
jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual('@open-mercato/queue'),
  createQueue: () => ({ enqueue }),
}))

it('queues creation for a persistent subscriber and exposes handoff failures to the events worker', async () => {
  const tenantId = '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e'
  const organizationId = '05676ba5-0730-420a-b035-1855bd4484bc'
  const notification = {
    id: 'notification-1', recipientUserId: 'recipient-1', type: 'system', title: 'Update', tenantId, organizationId,
  } as Notification
  const bus = createEventBus({ queueStrategy: 'local', resolve: jest.fn() })
  const fail = jest.fn().mockRejectedValue(new Error('Transport unavailable'))
  bus.on(NOTIFICATION_EVENTS.CREATED, fail, { persistent: true, id: 'notifications:deliver' })
  await emitNotificationCreated(bus, notification, { tenantId, organizationId })

  expect(enqueue).toHaveBeenCalledTimes(1)
  const [job] = enqueue.mock.calls[0]
  expect(job.persistentDeliveredInline).toBe(false)
  expect(job.options).toMatchObject({ tenantId, organizationId })
  const results = await bus.dispatchQueued?.(job.event, job.payload, job.options)
  expect(results).toEqual([expect.objectContaining({ subscriberId: 'notifications:deliver', ok: false })])
})
