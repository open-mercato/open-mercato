import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEventBus } from '@open-mercato/events/bus'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { setScopedEventBusResolver } from '@open-mercato/shared/modules/events'
import type { GatewayTransaction } from '../../data/entities'
import handleStatusPoll from '../../workers/status-poller'
import { deliverPaymentStatusEvents, stagePaymentStatusEvents } from '../status-events'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

it('recovers a terminal payment from its lease and hands a failed persistent subscriber to the events worker', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'payment-status-events-'))
  jest.replaceProperty(process, 'env', {
    ...process.env, QUEUE_BASE_DIR: directory, QUEUE_STRATEGY: 'local', OM_EVENTS_SINGLE_DELIVERY: 'false',
  })
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const target = { ...scope, id: randomUUID() }
  const transaction = { ...target, providerKey: 'test', paymentId: randomUUID(), unifiedStatus: 'captured' } as GatewayTransaction
  const em = {
    fork: jest.fn().mockReturnThis(),
    transactional: jest.fn(async (work: (manager: unknown) => Promise<unknown>): Promise<unknown> => work(em)),
    flush: jest.fn(),
  }
  jest.mocked(findOneWithDecryption).mockResolvedValue(transaction)
  const resolve = jest.fn(() => em)
  const bus = createEventBus({ resolve: resolve as never, queueStrategy: 'local' })
  const handler = jest.fn().mockRejectedValueOnce(new Error('subscriber offline')).mockResolvedValue(undefined)
  const event = 'payment_gateways.payment.captured'
  bus.on(event, handler, { persistent: true, id: 'checkout-test' })
  setScopedEventBusResolver(() => bus)
  const readJobs = (queue: string) => JSON.parse(readFileSync(join(directory, queue, 'queue.json'), 'utf8'))
  try {
    const staged = await stagePaymentStatusEvents(transaction, 'captured', 'authorized')
    if (!staged?.leasedUntil) throw new Error('[internal] Expected a staged payment lease')
    const [recovery] = readJobs('payment-gateways-status-poller')
    expect(recovery).toMatchObject({ id: staged.deliveryId, payload: { statusDelivery: target } })
    expect(Date.parse(recovery.availableAt)).toBeGreaterThanOrEqual(staged.leasedUntil)
    await deliverPaymentStatusEvents(em as never, transaction)
    expect(handler).not.toHaveBeenCalled()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(staged.leasedUntil + 1)
    await handleStatusPoll(recovery, { resolve } as never)
    clock.mockRestore()
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em, expect.anything(), { ...target, deletedAt: null }, expect.anything(), scope,
    )
    expect(handler).toHaveBeenCalledTimes(1)
    const [queued] = readJobs('events')
    expect(queued).toMatchObject({
      id: staged.deliveryId,
      payload: {
        event, options: scope, persistentDeliveredInline: false,
        payload: { deliveryId: staged.deliveryId, transactionId: target.id, previousStatus: 'authorized' },
      },
    })
    expect(transaction.gatewayMetadata?.pendingStatusEvents).toBeUndefined()
    await handleStatusPoll(recovery, { resolve } as never)
    expect(readJobs('events')).toHaveLength(1)
    const job = queued.payload
    await expect(bus.dispatchQueued?.(job.event, job.payload, job.options)).resolves.toEqual([
      { subscriberId: 'checkout-test', ok: true },
    ])
    expect(handler).toHaveBeenCalledTimes(2)
  } finally {
    setScopedEventBusResolver(null)
    jest.restoreAllMocks()
    rmSync(directory, { recursive: true, force: true })
  }
})
