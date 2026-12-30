import { asFunction, asValue, createContainer, type AwilixContainer } from 'awilix'
import { createHash } from 'node:crypto'
import { PushNotificationDelivery } from '../../data/entities'
import { enqueuePushDelivery } from '../queue'
import { emitPushNotificationsEvent } from '../../events'
import { processPushDeliveryJob, softDeleteUnregisteredDevice } from '../push-delivery'
import { CommandBus, commandRegistry, registerCommand, clearMemoryCommandOperationStore, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { SafeCommandPreconditionError } from '@open-mercato/shared/lib/commands/safe-recovery-contract'
import sendPushWorker from '../../workers/send-push.worker'

jest.mock('../queue', () => ({
  enqueuePushDelivery: jest.fn(async () => 'job-id'),
  PUSH_DELIVERIES_QUEUE: 'push-deliveries',
}))

jest.mock('../../events', () => ({
  emitPushNotificationsEvent: jest.fn(async () => undefined),
}))

const enqueueMock = enqueuePushDelivery as jest.MockedFunction<typeof enqueuePushDelivery>
const emitMock = emitPushNotificationsEvent as jest.MockedFunction<typeof emitPushNotificationsEvent>

const TENANT = '00000000-0000-0000-0000-000000000001'
const deviceRef = { __entity: 'UserDevice' }
const channelRef = { __entity: 'CommunicationChannel' }

type SendResult = {
  externalMessageId: string
  status: 'sent' | 'queued' | 'failed'
  error?: string
  metadata?: Record<string, unknown>
}

function makeDelivery(overrides: Partial<PushNotificationDelivery> = {}): PushNotificationDelivery {
  return {
    id: 'del-1',
    tenantId: TENANT,
    organizationId: null,
    notificationId: 'notif-1',
    notificationTypeId: 'orders.shipped',
    userDeviceId: 'dev-1',
    userId: 'user-1',
    provider: 'push_stub',
    tokenSnapshot: '23456789',
    status: 'pending',
    attempts: 0,
    lastError: null,
    payload: { title: 'Hi', body: 'There', data: {} },
    providerResponse: null,
    createdAt: new Date(),
    sentAt: null,
    nextRetryAt: null,
    updatedAt: new Date(),
    ...overrides,
  } as PushNotificationDelivery
}

function makeDevice(overrides: Record<string, unknown> = {}) {
  return {
    id: 'dev-1',
    tenantId: TENANT,
    userId: 'user-1',
    organizationId: null,
    pushToken: 'tok-123456789',
    pushProvider: 'push_stub',
    platform: 'ios',
    deletedAt: null,
    ...overrides,
  }
}

const ownedContainers: AwilixContainer[] = []

afterEach(async () => {
  for (const container of ownedContainers.splice(0)) await container.dispose()
})

function makeHarness(opts: {
  delivery: PushNotificationDelivery | null
  device?: ReturnType<typeof makeDevice> | null
  channel?: Record<string, unknown> | null
  sendResult?: SendResult
  adapterPresent?: boolean
  receiptCapable?: boolean
}) {
  const channel = opts.channel === undefined
    ? { providerKey: 'push_stub', credentialsRef: 'cred-1', userId: null }
    : opts.channel
  const device = opts.device === undefined ? makeDevice() : opts.device

  const sendMessage = jest.fn(async (): Promise<SendResult> => opts.sendResult ?? { externalMessageId: 'm1', status: 'sent', metadata: { stub: true } })
  const convertOutbound = jest.fn(async ({ body }: { body: string }) => ({ content: { text: body, bodyFormat: 'text' as const } }))
  const adapter = {
    providerKey: 'push_stub',
    channelType: 'push',
    sendMessage,
    convertOutbound,
    checkReceipts: opts.receiptCapable ? jest.fn(async () => []) : undefined,
  }
  const registry = { get: jest.fn(() => (opts.adapterPresent === false ? undefined : adapter)) }
  const credentialsService = { resolve: jest.fn(async () => ({})) }
  const commandBus = { execute: jest.fn(async () => ({})) }

  const em = {
    // Simulate the atomic claim + every fenced write-back: report 1 row (and mutate) only when BOTH the
    // status guard AND the `attempts` lease-token guard match. The claim increments `attempts` via a
    // `raw('"attempts" + 1')` fragment (any non-undefined `data.attempts` here is that fragment), which
    // this mock models as +1; fenced write-backs carry no `attempts` in their data.
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
      if (entity !== PushNotificationDelivery || !opts.delivery) return 0
      const statusMatches = where.status === undefined || opts.delivery.status === where.status
      const attemptsMatches = where.attempts === undefined || opts.delivery.attempts === where.attempts
      if (!statusMatches || !attemptsMatches) return 0
      const { attempts, ...rest } = data
      if (attempts !== undefined) opts.delivery.attempts = (opts.delivery.attempts ?? 0) + 1
      Object.assign(opts.delivery, rest)
      return 1
    }),
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === PushNotificationDelivery) return opts.delivery
      if (entity === deviceRef) return device
      if (entity === channelRef) return channel
      return null
    }),
    flush: jest.fn(async () => undefined),
  }

  const services: Record<string, unknown> = {
    UserDevice: deviceRef,
    CommunicationChannel: channelRef,
    channelAdapterRegistry: registry,
    integrationCredentialsService: credentialsService,
    commandBus,
  }
  const container = createContainer()
  ownedContainers.push(container)
  container.register(Object.fromEntries(Object.entries(services).map(([name, value]) => [name, asValue(value)])))
  const resolve = container.resolve.bind(container)

  return { em, resolve, container, sendMessage, registry, commandBus, credentialsService }
}

const job = { deliveryId: 'del-1', tenantId: TENANT, organizationId: null }

beforeEach(() => {
  enqueueMock.mockClear()
  emitMock.mockClear()
})

describe('processPushDeliveryJob', () => {
  it('marks delivery sent and records the provider response', async () => {
    const delivery = makeDelivery()
    const h = makeHarness({ delivery })

    const result = await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    expect(result?.status).toBe('sent')
    expect(delivery.status).toBe('sent')
    expect(delivery.sentAt).toBeTruthy()
    expect(delivery.attempts).toBe(1)
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(emitMock).toHaveBeenCalledWith('push_notifications.delivery.sent', expect.any(Object), expect.any(Object))
  })

  it('records the generation actually sent when the device is refreshed during the provider call', async () => {
    const sentAtVersion = new Date('2026-07-01T11:40:00.000Z')
    const delivery = makeDelivery()
    const device = { ...makeDevice(), pushTokenUpdatedAt: sentAtVersion }
    const { em, resolve, sendMessage } = makeHarness({ delivery, device, receiptCapable: true })
    sendMessage.mockImplementationOnce(async () => {
      device.pushTokenUpdatedAt = new Date('2026-07-01T11:40:01.000Z')
      return { externalMessageId: 'ticket-1', status: 'sent', metadata: { stub: true } }
    })

    await processPushDeliveryJob(em as never, job, resolve)

    expect(delivery.providerResponse).toEqual({
      externalMessageId: 'ticket-1',
      stub: true,
      sentTokenGeneration: {
        hash: createHash('sha256').update(device.pushToken).digest('hex'),
        updatedAt: sentAtVersion.toISOString(),
      },
    })
  })

  it('increments and persists attempts in the atomic claim, before the provider send', async () => {
    // MAX_ATTEMPTS must cap real provider sends across crashes: the attempt is counted and persisted
    // in the atomic claim itself (a single `nativeUpdate`), BEFORE sendMessage — so a crash after the
    // send cannot lose the increment and let the reaper re-drive the row past MAX_ATTEMPTS.
    const delivery = makeDelivery({ attempts: 0 })
    const h = makeHarness({ delivery })
    let attemptsAtSend: number | undefined
    let nativeUpdatesBeforeSend = 0
    h.sendMessage.mockImplementationOnce(async () => {
      attemptsAtSend = delivery.attempts
      nativeUpdatesBeforeSend = (h.em.nativeUpdate as jest.Mock).mock.calls.length
      return { externalMessageId: 'm1', status: 'sent', metadata: { stub: true } }
    })

    await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    // The increment was already visible AND already persisted (via the claim update) when the adapter
    // was invoked — the flow no longer relies on a separate `em.flush()`.
    expect(attemptsAtSend).toBe(1)
    expect(nativeUpdatesBeforeSend).toBeGreaterThanOrEqual(1)
  })

  it('packs data, options and the silent flag into the send envelope', async () => {
    const delivery = makeDelivery({
      payload: {
        title: 'Hi',
        body: 'There',
        data: { orderId: 'o-1' },
        options: { sound: 'chime.caf', badge: 2 },
        silent: true,
      },
    })
    const h = makeHarness({ delivery })

    await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    const raw = (h.sendMessage.mock.calls[0][0] as { content: { raw: Record<string, unknown> } }).content.raw
    expect(raw).toMatchObject({
      title: 'Hi',
      body: 'There',
      data: { orderId: 'o-1' },
      options: { sound: 'chime.caf', badge: 2 },
      silent: true,
    })
  })

  it('is idempotent: a non-pending delivery is a no-op', async () => {
    const delivery = makeDelivery({ status: 'sent' })
    const h = makeHarness({ delivery })

    await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    expect(h.sendMessage).not.toHaveBeenCalled()
  })

  it('skips when the device is gone or has no token', async () => {
    const delivery = makeDelivery()
    const h = makeHarness({ delivery, device: null })

    await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    expect(delivery.status).toBe('skipped')
    expect(delivery.lastError).toBe('device_unavailable')
    expect(h.sendMessage).not.toHaveBeenCalled()
  })

  it('fails terminally with no_adapter when the provider package is absent', async () => {
    const delivery = makeDelivery()
    const h = makeHarness({ delivery, adapterPresent: false })

    await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    expect(delivery.status).toBe('failed')
    expect(delivery.lastError).toBe('no_adapter')
  })

  it.each(['apns', null])('skips an Expo job after the provider changed to %s', async (pushProvider) => {
    const delivery = makeDelivery({ provider: 'expo' })
    const device = makeDevice({ pushProvider, pushToken: 'replacement' })
    const harness = makeHarness({ delivery, device, channel: { providerKey: 'expo' } })
    await processPushDeliveryJob(harness.em as never, job, harness.resolve, harness.container)
    expect(delivery).toMatchObject({ status: 'skipped', lastError: 'device_provider_changed' })
    expect(harness.sendMessage).not.toHaveBeenCalled()
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('guards deactivation with the original provider when the provider changes in flight', async () => {
    const delivery = makeDelivery({ provider: 'expo' })
    const device = makeDevice({ pushProvider: 'expo' })
    const harness = makeHarness({ delivery, device, channel: { providerKey: 'expo' } })
    harness.sendMessage.mockImplementationOnce(async () => {
      device.pushProvider = 'apns'
      return { externalMessageId: '', status: 'failed', error: 'device_unregistered' }
    })
    await processPushDeliveryJob(harness.em as never, job, harness.resolve, harness.container)
    expect(harness.commandBus.execute).toHaveBeenCalledWith(
      'devices.user_devices.deactivate',
      expect.objectContaining({
        input: expect.objectContaining({ expectedPushToken: expect.objectContaining({ provider: 'expo' }) }),
      }),
    )
  })

  it('soft-deletes the device through the devices command on unregistered', async () => {
    const delivery = makeDelivery()
    const h = makeHarness({
      delivery,
      sendResult: { externalMessageId: '', status: 'failed', error: 'device_unregistered', metadata: { unregistered: true } },
    })

    await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    expect(delivery.status).toBe('failed')
    expect(delivery.lastError).toBe('device_unregistered')
    expect(h.commandBus.execute).toHaveBeenCalledWith(
      'devices.user_devices.deactivate',
      expect.objectContaining({ input: expect.objectContaining({ id: 'dev-1', tenantId: TENANT }) }),
    )
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('fails terminally with channel_unavailable when the provider channel is missing', async () => {
    const delivery = makeDelivery()
    const h = makeHarness({ delivery, channel: null })

    await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    expect(delivery.status).toBe('failed')
    expect(delivery.lastError).toBe('channel_unavailable')
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('treats an adapter exception as a retryable failure', async () => {
    const delivery = makeDelivery({ attempts: 0 })
    const h = makeHarness({ delivery })
    h.sendMessage.mockRejectedValueOnce(new Error('socket hang up'))

    await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    expect(delivery.status).toBe('pending')
    expect(delivery.attempts).toBe(1)
    expect(delivery.lastError).toBe('socket hang up')
    expect(enqueueMock).toHaveBeenCalledTimes(1)
  })

  it('retries a transient failure with backoff, then expires after max attempts', async () => {
    const retry = makeDelivery({ attempts: 0 })
    const h1 = makeHarness({ delivery: retry, sendResult: { externalMessageId: '', status: 'failed', error: 'boom' } })
    await processPushDeliveryJob(h1.em as never, job, h1.resolve)
    expect(retry.status).toBe('pending')
    expect(retry.attempts).toBe(1)
    expect(retry.nextRetryAt).toBeInstanceOf(Date)
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    // The row is reset to `pending` to release the claim, but the failed event reports the logical
    // outcome of the attempt (`retrying`), not the reset row status, so subscribers keying off
    // `status` aren't misled.
    expect(emitMock).toHaveBeenCalledWith(
      'push_notifications.delivery.failed',
      expect.objectContaining({ status: 'retrying', willRetry: true }),
      expect.any(Object),
    )

    const exhausted = makeDelivery({ attempts: 2 })
    const h2 = makeHarness({ delivery: exhausted, sendResult: { externalMessageId: '', status: 'failed', error: 'boom' } })
    await processPushDeliveryJob(h2.em as never, job, h2.resolve)
    expect(exhausted.status).toBe('expired')
    expect(exhausted.attempts).toBe(3)
    expect(exhausted.lastError).toBe('boom')
    expect(exhausted.nextRetryAt).toBeNull()
  })

  it('abandons a delivery whose lease was stolen mid-send (fenced write-back is a no-op)', async () => {
    // Worker A claims (attempts 0 -> 1, lease token = 1). While A's send is in flight the reaper resets
    // the row and worker B re-claims it (attempts -> 2). A then returns a retryable failure: its fenced
    // write-back must MISS (attempts moved past A's lease), so A neither re-enqueues a duplicate job nor
    // rewinds B's attempt counter. This is the B3 regression guard.
    const delivery = makeDelivery({ attempts: 0 })
    const h = makeHarness({ delivery, sendResult: { externalMessageId: '', status: 'failed', error: 'boom' } })
    h.sendMessage.mockImplementationOnce(async () => {
      // Simulate reaper reset + worker B re-claim: attempts advances beyond A's lease, status stays sending.
      delivery.attempts = 2
      return { externalMessageId: '', status: 'failed', error: 'boom' }
    })

    await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(delivery.attempts).toBe(2)
    expect(delivery.status).toBe('sending')
    expect(delivery.lastError).toBeNull()
  })

  it('times out a hung provider send and treats it as a retryable failure', async () => {
    // A send that outlives OM_PUSH_SEND_TIMEOUT_MS must not block the worker (which would let the reaper
    // steal the lease). It is surfaced as a retryable `send_timeout` and the row is released to pending.
    const prev = process.env.OM_PUSH_SEND_TIMEOUT_MS
    process.env.OM_PUSH_SEND_TIMEOUT_MS = '5000'
    try {
      const delivery = makeDelivery({ attempts: 0 })
      const h = makeHarness({ delivery })
      // Never resolves — the timeout must win.
      h.sendMessage.mockImplementationOnce(() => new Promise<never>(() => {}))

      await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

      expect(delivery.status).toBe('pending')
      expect(delivery.lastError).toBe('send_timeout')
      expect(enqueueMock).toHaveBeenCalledTimes(1)
    } finally {
      if (prev === undefined) delete process.env.OM_PUSH_SEND_TIMEOUT_MS
      else process.env.OM_PUSH_SEND_TIMEOUT_MS = prev
    }
  })

  it('resolves credentials by the channel org context, not the notification org', async () => {
    // A tenant-level (org-less) push channel serving an org-scoped notification: credentials were
    // stored under the channel's org context (tenantId when the channel is org-less), so resolution
    // must use `channel.organizationId ?? tenantId`, NOT the notification's org.
    const delivery = makeDelivery({ organizationId: 'org-1' })
    const h = makeHarness({
      delivery,
      channel: { providerKey: 'push_stub', credentialsRef: 'cred-1', userId: null, organizationId: null },
    })
    const orgJob = { deliveryId: 'del-1', tenantId: TENANT, organizationId: 'org-1' }

    await processPushDeliveryJob(h.em as never, orgJob, h.resolve)

    expect(h.credentialsService.resolve).toHaveBeenCalledWith(
      'channel_push_stub',
      expect.objectContaining({ tenantId: TENANT, organizationId: TENANT }),
    )
  })

  it('resolves credentials under the channel organization when the channel is org-bound', async () => {
    const delivery = makeDelivery({ organizationId: 'org-1' })
    const h = makeHarness({
      delivery,
      channel: { providerKey: 'push_stub', credentialsRef: 'cred-1', userId: null, organizationId: 'org-2' },
    })
    const orgJob = { deliveryId: 'del-1', tenantId: TENANT, organizationId: 'org-1' }

    await processPushDeliveryJob(h.em as never, orgJob, h.resolve)

    expect(h.credentialsService.resolve).toHaveBeenCalledWith(
      'channel_push_stub',
      expect.objectContaining({ organizationId: 'org-2' }),
    )
  })

  it('does not re-send a row it cannot claim (lost the race / already terminal)', async () => {
    const delivery = makeDelivery({ status: 'sending' })
    const h = makeHarness({ delivery })

    const result = await processPushDeliveryJob(h.em as never, job, h.resolve, h.container)

    expect(result?.status).toBe('sending')
    expect(h.sendMessage).not.toHaveBeenCalled()
  })
})


describe('device deactivation through real command admission', () => {
  const commandId = 'devices.user_devices.deactivate'
  const input = {
    id: 'dev-1', tenantId: TENANT, userId: 'user-1', organizationId: null,
    expectedPushToken: { hash: 'token-generation', updatedAt: new Date('2026-07-01T00:00:00.000Z') },
  }
  let previousHandler: ReturnType<typeof commandRegistry.get>

  beforeEach(() => {
    previousHandler = commandRegistry.get(commandId)
    commandRegistry.unregister(commandId)
    clearMemoryCommandOperationStore()
  })

  afterEach(() => {
    commandRegistry.unregister(commandId)
    if (previousHandler) registerCommand(previousHandler)
    clearMemoryCommandOperationStore()
  })

  function fixture(kind: 'absent' | 'unprotected' | 'protected' = 'absent') {
    const container = createContainer()
    ownedContainers.push(container)
    const bus = new CommandBus()
    const execute = jest.spyOn(bus, 'execute')
    const seen: CommandRuntimeContext[] = []
    const effect = jest.fn(async () => undefined)
    const admission = jest.fn(async () => {
      if (kind === 'protected') throw new SafeCommandPreconditionError('migration_required')
    })
    container.register({ commandBus: asValue(bus), em: asValue({ clear: jest.fn() }), dataEngine: asValue({ flushOrmEntityChanges: async () => undefined, drainPendingOrmEntityChanges: () => [] }) })
    if (kind !== 'absent') container.register({ commandOperationLedger: asValue({ protocol: 'command-recovery/v1', assertLegacyWriteAllowed: admission }) })
    registerCommand({
      id: commandId,
      async execute(received: unknown, ctx: CommandRuntimeContext) {
        expect(received).toBe(input)
        seen.push(ctx)
        await effect()
        return {}
      },
    })
    return { container, execute, seen, effect, admission, resolve: container.resolve.bind(container) }
  }

  it('keeps the existing required JavaScript argument counts', () => {
    expect(softDeleteUnregisteredDevice).toHaveLength(2)
    expect(processPushDeliveryJob).toHaveLength(3)
  })

  it.each(['absent', 'unprotected'] as const)('preserves actual container, null-org system scope and token generation with %s ledger', async (kind) => {
    const context = fixture(kind)
    await softDeleteUnregisteredDevice(context.resolve, input, context.container)
    expect(context.effect).toHaveBeenCalledTimes(1)
    expect(context.seen).toHaveLength(1)
    expect(context.seen[0].container).toBe(context.container)
    expect(context.seen[0]).toMatchObject({ auth: null, systemActor: true, tenantId: TENANT, selectedOrganizationId: null, organizationIds: null })
    expect(context.execute).toHaveBeenCalledTimes(1)
    if (kind === 'unprotected') expect(context.admission).toHaveBeenCalledWith({ tenantId: TENANT, organizationId: null }, commandId, 'execute')
    else expect(context.admission).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('refuses protected legacy deactivation before a domain effect', async () => {
    const context = fixture('protected')
    await softDeleteUnregisteredDevice(context.resolve, input, context.container)
    expect(context.execute).toHaveBeenCalledTimes(1)
    const result = context.execute.mock.results[0].value
    await expect(result).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(result).rejects.toMatchObject({ reason: 'migration_required', mutationStarted: false })
    expect(context.admission).toHaveBeenCalledWith({ tenantId: TENANT, organizationId: null }, commandId, 'execute')
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it.each([undefined, 'registered'])('refuses malformed ledger registration %s through real admission', async (membership) => {
    const context = fixture()
    const hasRegistration = context.container.hasRegistration.bind(context.container)
    jest.spyOn(context.container, 'hasRegistration').mockImplementation((name) => name === 'commandOperationLedger' ? membership as never : hasRegistration(name))
    await softDeleteUnregisteredDevice(context.resolve, input, context.container)
    expect(context.execute).toHaveBeenCalledTimes(1)
    const result = context.execute.mock.results[0].value
    await expect(result).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(result).rejects.toMatchObject({ reason: 'unsupported_host', mutationStarted: false })
    expect(context.admission).not.toHaveBeenCalled()
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it.each(['absent', 'unprotected'] as const)('preserves original 2-arg softDeleteUnregisteredDevice call contract with %s ledger', async (kind) => {
    const context = fixture(kind)
    await softDeleteUnregisteredDevice(context.resolve, input)
    expect(context.execute).toHaveBeenCalledTimes(1)
    expect(context.effect).toHaveBeenCalledTimes(1)
    expect(context.seen).toHaveLength(1)
    expect(context.seen[0]).toMatchObject({ auth: null, systemActor: true, tenantId: TENANT, selectedOrganizationId: null, organizationIds: null })
    if (kind === 'unprotected') expect(context.admission).toHaveBeenCalledWith({ tenantId: TENANT, organizationId: null }, commandId, 'execute')
    else expect(context.admission).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('preserves original 2-arg softDeleteUnregisteredDevice with a plain resolver map', async () => {
    const context = fixture('absent')
    const services: Record<string, unknown> = {
      commandBus: context.container.resolve('commandBus'),
      em: context.container.resolve('em'),
      dataEngine: context.container.resolve('dataEngine'),
    }
    const plainResolve = <T = unknown>(name: string): T => services[name] as T
    await softDeleteUnregisteredDevice(plainResolve, input)
    expect(context.execute).toHaveBeenCalledTimes(1)
    expect(context.effect).toHaveBeenCalledTimes(1)
    expect(context.seen).toHaveLength(1)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('refuses protected legacy deactivation through original 2-arg softDeleteUnregisteredDevice', async () => {
    const context = fixture('protected')
    await softDeleteUnregisteredDevice(context.resolve, input)
    expect(context.execute).toHaveBeenCalledTimes(1)
    const result = context.execute.mock.results[0].value
    await expect(result).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(result).rejects.toMatchObject({ reason: 'migration_required', mutationStarted: false })
    expect(context.admission).toHaveBeenCalledWith({ tenantId: TENANT, organizationId: null }, commandId, 'execute')
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
  })

  it('stays fail-closed when original 2-arg resolver throws constructing commandOperationLedger', async () => {
    const context = fixture('absent')
    context.container.register({
      commandOperationLedger: asFunction(() => {
        throw new Error('[internal] ledger factory unavailable')
      }),
    })
    await softDeleteUnregisteredDevice(context.resolve, input)
    expect(context.execute).toHaveBeenCalledTimes(1)
    const result = context.execute.mock.results[0].value
    await expect(result).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(result).rejects.toMatchObject({ reason: 'ledger_unavailable', mutationStarted: false })
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
  })

  it('stays fail-closed when original 2-arg resolver hits an AwilixResolutionError for a missing nested dependency of commandOperationLedger', async () => {
    const context = fixture('absent')
    context.container.register({
      commandOperationLedger: asFunction((cradle: { missingLedgerDependency: unknown }) => ({
        protocol: 'command-recovery/v1',
        dep: cradle.missingLedgerDependency,
      })),
    })
    await softDeleteUnregisteredDevice(context.resolve, input)
    expect(context.execute).toHaveBeenCalledTimes(1)
    const result = context.execute.mock.results[0].value
    await expect(result).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(result).rejects.toMatchObject({ reason: 'ledger_unavailable', mutationStarted: false })
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
  })

  it('stays fail-closed when original 2-arg resolver hits a cyclic AwilixResolutionError for commandOperationLedger', async () => {
    const context = fixture('absent')
    context.container.register({
      commandOperationLedger: asFunction((cradle: { cyclicLedgerHelper: unknown }) => ({
        protocol: 'command-recovery/v1',
        helper: cradle.cyclicLedgerHelper,
      })),
      cyclicLedgerHelper: asFunction((cradle: { commandOperationLedger: unknown }) => ({
        ledger: cradle.commandOperationLedger,
      })),
    })
    await softDeleteUnregisteredDevice(context.resolve, input)
    expect(context.execute).toHaveBeenCalledTimes(1)
    const result = context.execute.mock.results[0].value
    await expect(result).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(result).rejects.toMatchObject({ reason: 'ledger_unavailable', mutationStarted: false })
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
  })

  it('stays fail-closed when original 2-arg resolver hits a lifetime AwilixResolutionError for commandOperationLedger', async () => {
    const context = fixture('absent')
    context.container.register({
      commandOperationLedger: asFunction(() => ({ protocol: 'command-recovery/v1' }), {
        lifetime: 'INVALID_LIFETIME' as never,
      }),
    })
    await softDeleteUnregisteredDevice(context.resolve, input)
    expect(context.execute).toHaveBeenCalledTimes(1)
    const result = context.execute.mock.results[0].value
    await expect(result).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(result).rejects.toMatchObject({ reason: 'ledger_unavailable', mutationStarted: false })
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
  })

  it('preserves original 3-arg processPushDeliveryJob deactivation when container is omitted', async () => {
    const context = fixture('absent')
    const delivery = makeDelivery()
    const harness = makeHarness({ delivery, sendResult: { externalMessageId: '', status: 'failed', error: 'device_unregistered' } })
    harness.container.register({
      commandBus: asValue(context.container.resolve('commandBus')),
      em: asValue({ clear: jest.fn() }),
      dataEngine: asValue({ flushOrmEntityChanges: async () => undefined, drainPendingOrmEntityChanges: () => [] }),
    })
    commandRegistry.unregister(commandId)
    registerCommand({
      id: commandId,
      async execute(received: unknown, ctx: CommandRuntimeContext) {
        expect(received).toMatchObject({ id: 'dev-1', tenantId: TENANT, userId: 'user-1', organizationId: null })
        context.seen.push(ctx)
        await context.effect()
        return {}
      },
    })
    await processPushDeliveryJob(harness.em as never, job, harness.resolve)
    expect(context.effect).toHaveBeenCalledTimes(1)
    expect(context.seen).toHaveLength(1)
    expect(delivery.lastError).toBe('device_unregistered')
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('forwards the worker container to real device command admission', async () => {
    const context = fixture()
    const delivery = makeDelivery()
    const harness = makeHarness({ delivery, sendResult: { externalMessageId: '', status: 'failed', error: 'device_unregistered' } })
    harness.container.register({ commandBus: asValue(context.container.resolve('commandBus')), em: asValue({ fork: () => harness.em }), dataEngine: asValue({ flushOrmEntityChanges: async () => undefined, drainPendingOrmEntityChanges: () => [] }) })
    commandRegistry.unregister(commandId)
    registerCommand({
      id: commandId,
      async execute(received: unknown, ctx: CommandRuntimeContext) {
        expect(received).toMatchObject({ id: 'dev-1', tenantId: TENANT, userId: 'user-1', organizationId: null })
        expect(ctx.container).toBe(harness.container)
        context.seen.push(ctx)
        await context.effect()
        return {}
      },
    })
    await sendPushWorker({ id: 'push-job', createdAt: '2026-07-01T00:00:00.000Z', payload: job }, {
      jobId: 'push-job', attemptNumber: 1, queueName: 'push-deliveries', resolve: harness.resolve, container: harness.container,
    })
    expect(harness.sendMessage).toHaveBeenCalledTimes(1)
    expect(context.effect).toHaveBeenCalledTimes(1)
    expect(context.seen).toHaveLength(1)
    expect(delivery.lastError).toBe('device_unregistered')
    expect(enqueueMock).not.toHaveBeenCalled()
  })
})
