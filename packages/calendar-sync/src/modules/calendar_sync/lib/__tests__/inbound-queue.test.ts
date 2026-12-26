import { randomUUID } from 'node:crypto'
import { createRoutedQueueProducer } from '@open-mercato/queue'
import { enqueuePromote } from '../queues'

jest.mock('@open-mercato/queue', () => ({ createRoutedQueueProducer: jest.fn() }))

const target = { connectionId: randomUUID(), tenantId: randomUUID() }

it.each(['local', 'async'])('keeps delayed and versioned jobs separate from immediate coalescing on %s', async strategy => {
  const previous = process.env.QUEUE_STRATEGY
  const enqueue = jest.fn()
  let queues!: typeof import('../queues')
  jest.isolateModules(() => {
    jest.doMock('@open-mercato/queue', () => ({ createRoutedQueueProducer }))
    queues = jest.requireActual('../queues')
  })
  jest.mocked(createRoutedQueueProducer).mockClear()
  jest.mocked(createRoutedQueueProducer).mockReturnValue({ enqueue } as never)
  process.env.QUEUE_STRATEGY = strategy
  try {
    await queues.enqueueInboundSync(target)
    await queues.enqueueInboundSync(target, { delayMs: 2000 })
    await queues.enqueueInboundWork({ ...target, kind: 'confirm', linkId: randomUUID() })
    await queues.enqueueInboundWork({ ...target, kind: 'recheck', linkId: randomUUID(), recheckVersion: 4 })
    await queues.enqueueInboundWork({ ...target, kind: 'apply', externalId: 'item' }, { delayMs: 3000 })
    expect(createRoutedQueueProducer).toHaveBeenCalledWith('calendar-sync-inbound-work')
    expect(createRoutedQueueProducer).toHaveBeenCalledTimes(2)
    expect(enqueue.mock.calls.map(([, options]) => options)).toEqual([
      { coalesce: { key: `connection:${target.connectionId}` } }, { delayMs: 2000 }, {}, {}, { delayMs: 3000 },
    ])
  } finally {
    if (previous == null) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = previous
  }
})

it('preserves both person promotions for the same meeting', async () => {
  const enqueue = jest.fn()
  jest.mocked(createRoutedQueueProducer).mockReturnValue({ enqueue } as never)
  const organizationId = randomUUID()
  const people = [randomUUID(), randomUUID()]
  for (const entityId of people) {
    await enqueuePromote({ tenantId: target.tenantId, organizationId, entityId, meetingKey: 'one', trigger: 'person_created' })
  }
  expect(enqueue.mock.calls[0][1].coalesce.key).not.toEqual(enqueue.mock.calls[1][1].coalesce.key)
})
