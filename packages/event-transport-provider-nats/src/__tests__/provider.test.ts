import fs from 'node:fs/promises'
import type { ConnectionOptions, Msg, NatsConnection, Status, Subscription } from '@nats-io/transport-node'
import { verifyEventTransportConformance } from '@open-mercato/events/transport'
import pkg from '../../package.json'
import {
  NATS_EVENT_TRANSPORT_ID,
  NATS_EVENT_TRANSPORT_PACKAGE_NAME,
  createNatsEventTransport,
  eventTransport,
  parseNatsEventTransportSettings,
  resolveNatsEventTransportSettingsFromEnv,
  type NatsConnectorLike,
} from '../index'

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private ended = false

  push(item: T): void {
    if (this.ended) return
    const waiter = this.waiters.shift()
    if (waiter) waiter({ value: item, done: false })
    else this.items.push(item)
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter({ value: undefined as unknown as T, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false })
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined as unknown as T, done: true })
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve)
        })
      },
    }
  }
}

function createFakeNatsBroker() {
  const subscribers = new Map<string, Set<AsyncQueue<Msg>>>()
  const onUnsubscribe = jest.fn()
  const subscribeCalls: Array<{ subject: string; opts: unknown }> = []
  const publishedFrames: Array<{ subject: string; payload: string }> = []
  let failFlush: (() => Promise<void>) | null = null
  let failConnect = false
  let outboundLength = 0
  const statusQueues: Array<AsyncQueue<Status>> = []
  const connections: NatsConnection[] = []
  const connectOptionsLog: ConnectionOptions[] = []

  const connector: NatsConnectorLike = {
    async connect(opts: ConnectionOptions): Promise<NatsConnection> {
      connectOptionsLog.push(opts)
      if (failConnect) {
        throw new Error('ECONNREFUSED nats://secret-host:4222')
      }
      const statusQueue = new AsyncQueue<Status>()
      statusQueues.push(statusQueue)
      let isClosedFlag = false
      const closedResolvers = Promise.withResolvers<void | Error>()

      const nc = {
        protocol: {
          outbound: {
            get length() {
              return outboundLength
            },
          },
        },
        publish(subject: string, data?: Uint8Array) {
          const payload = data ? new TextDecoder().decode(data) : ''
          publishedFrames.push({ subject, payload })
          const subs = subscribers.get(subject)
          if (subs) {
            for (const q of subs) {
              q.push({
                subject,
                data: data ?? new Uint8Array(),
                sid: 1,
                respond: () => false,
                string: () => payload,
                json: () => JSON.parse(payload),
              } as unknown as Msg)
            }
          }
        },
        subscribe(subject: string, subOpts?: unknown): Subscription {
          subscribeCalls.push({ subject, opts: subOpts })
          const queue = new AsyncQueue<Msg>()
          let set = subscribers.get(subject)
          if (!set) {
            set = new Set()
            subscribers.set(subject, set)
          }
          set.add(queue)
          let subClosed = false
          return {
            [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
            unsubscribe() {
              onUnsubscribe()
              subClosed = true
              subscribers.get(subject)?.delete(queue)
              queue.end()
            },
            isClosed: () => subClosed,
          } as unknown as Subscription
        },
        async flush() {
          if (failFlush) return await failFlush()
        },
        status: () => statusQueue,
        isClosed: () => isClosedFlag,
        isDraining: () => false,
        closed: () => closedResolvers.promise,
        async close() {
          if (isClosedFlag) return
          isClosedFlag = true
          statusQueue.end()
          closedResolvers.resolve()
        },
      } as unknown as NatsConnection

      connections.push(nc)
      return nc
    },
  }

  return {
    connector,
    onUnsubscribe,
    subscribeCalls,
    publishedFrames,
    connectOptionsLog,
    connections,
    setFailConnect(value: boolean) {
      failConnect = value
    },
    setFailFlush(fn: (() => Promise<void>) | null) {
      failFlush = fn
    },
    setOutboundLength(bytes: number) {
      outboundLength = bytes
    },
    emitStatus(status: Status) {
      for (const q of statusQueues) q.push(status)
    },
  }
}

describe('@open-mercato/event-transport-provider-nats', () => {
  it('exposes contract v1 metadata matching package.json', () => {
    expect(eventTransport.id).toBe(NATS_EVENT_TRANSPORT_ID)
    expect(eventTransport.packageName).toBe(NATS_EVENT_TRANSPORT_PACKAGE_NAME)
    expect(eventTransport.contractVersion).toBe(1)
    expect(eventTransport.packageVersion).toBe(pkg.version)
    expect(eventTransport.edition).toBe('oss')
    expect(pkg.openMercato.eventTransport).toEqual({
      contractVersion: 1,
      id: NATS_EVENT_TRANSPORT_ID,
      edition: 'oss',
    })
  })

  it('validates namespace, exact subject mapping, TLS policy, and credentials strictly without leaking secrets', () => {
    const local = parseNatsEventTransportSettings({
      servers: 'nats://127.0.0.1:4222',
      namespace: 'staging_1',
    })
    expect(local.subject).toBe('om.events.browser.staging_1')
    expect(local.tls.enabled).toBe(false)

    const remote = parseNatsEventTransportSettings({
      servers: ['tls://nats.internal:4222'],
      namespace: 'prod',
      subjectPrefix: 'acme.events.live',
      token: 'super-secret-token',
    })
    expect(remote.subject).toBe('acme.events.live.prod')
    expect(remote.tls.enabled).toBe(true)

    // Wildcards or dots in namespace rejected
    for (const badNs of ['', 'prod.*', 'prod.>', 'prod.eu', 'prod eu']) {
      expect(() =>
        parseNatsEventTransportSettings({ servers: 'nats://127.0.0.1:4222', namespace: badNs }),
      ).toThrow(/Invalid Core NATS event transport settings/)
    }

    // Inline credentials rejected without leaking secret
    let inlineErr: unknown
    try {
      parseNatsEventTransportSettings({
        servers: 'nats://admin:top-secret-password@127.0.0.1:4222',
        namespace: 'prod',
      })
    } catch (error) {
      inlineErr = error
    }
    expect(inlineErr).toMatchObject({ name: 'EventTransportError', code: 'invalid_configuration' })
    expect(String(inlineErr)).not.toContain('top-secret-password')

    // Plaintext non-loopback rejected
    expect(() =>
      parseNatsEventTransportSettings({
        servers: 'nats://nats.internal:4222',
        namespace: 'prod',
        tls: { enabled: false },
      }),
    ).toThrow(/TLS is required for non-loopback/)

    // Partial TLS cert/key or multiple auth modes rejected
    expect(() =>
      parseNatsEventTransportSettings({
        servers: 'tls://nats.internal:4222',
        namespace: 'prod',
        tls: { enabled: true, certFile: '/cert.pem' },
      }),
    ).toThrow(/certFile and keyFile/)

    expect(() =>
      parseNatsEventTransportSettings({
        servers: 'nats://127.0.0.1:4222',
        namespace: 'prod',
        token: 'tok',
        user: 'u',
        pass: 'p',
      }),
    ).toThrow(/at most one Core NATS authentication/)
  })

  it('reads env settings cleanly via resolveNatsEventTransportSettingsFromEnv', () => {
    const resolved = resolveNatsEventTransportSettingsFromEnv({
      OM_NATS_SERVERS: 'tls://nats-1.internal:4222, tls://nats-2.internal:4222',
      OM_EVENT_TRANSPORT_NAMESPACE: 'eu-west',
      OM_NATS_TOKEN: 'secret-tok',
    })
    const parsed = parseNatsEventTransportSettings(resolved)
    expect(parsed.servers).toEqual(['tls://nats-1.internal:4222', 'tls://nats-2.internal:4222'])
    expect(parsed.subject).toBe('om.events.browser.eu-west')
    expect(parsed.tls.enabled).toBe(true)
  })

  it('loads TLS and credentials asynchronously on first publish and after broker closure', async () => {
    const broker = createFakeNatsBroker()
    const files = ['/ca', '/cert', '/key', '/creds']
    const read = jest.spyOn(fs, 'readFile').mockResolvedValue(Buffer.from('fixture'))
    const transport = createNatsEventTransport({
      servers: 'tls://nats.internal:4222',
      namespace: 'prod',
      tls: { enabled: true, caFile: '/ca', certFile: '/cert', keyFile: '/key' },
      credsFile: '/creds',
    }, {}, broker.connector)
    try {
      await transport.publish('first')
      await broker.connections[0].close()
      await transport.publish('second')
      expect(read.mock.calls.map(([path]) => path)).toEqual([...files, ...files])
      expect(broker.connectOptionsLog).toHaveLength(2)
      for (const options of broker.connectOptionsLog) {
        expect(options.authenticator).toEqual(expect.any(Function))
        expect(options.tls).toMatchObject({
          ca: Buffer.from('fixture'), cert: Buffer.from('fixture'), key: Buffer.from('fixture'),
        })
      }
    } finally {
      read.mockRestore()
      await transport.close()
    }
  })

  it('bounds a stalled credentials read and allows a fresh connection attempt', async () => {
    const broker = createFakeNatsBroker()
    const stalled = Promise.withResolvers<Buffer>()
    const read = jest.spyOn(fs, 'readFile').mockReturnValueOnce(stalled.promise).mockResolvedValue(Buffer.from('fixture'))
    const transport = createNatsEventTransport({
      servers: 'tls://nats.internal:4222', namespace: 'prod', credsFile: '/creds', connectTimeoutMs: 250,
    }, {}, broker.connector)
    try {
      await expect(transport.publish('first')).rejects.toMatchObject({ code: 'timeout' })
      stalled.resolve(Buffer.from('late'))
      await transport.publish('second')
      expect(broker.connections).toHaveLength(1)
      expect(broker.publishedFrames.map(({ payload }) => payload)).toEqual(['second'])
    } finally {
      read.mockRestore()
      await transport.close()
    }
  })

  it('releases a ready subscription on abort without waiting for another message', async () => {
    const broker = createFakeNatsBroker()
    const transport = createNatsEventTransport(
      { servers: 'nats://127.0.0.1:4222', namespace: 'quiet' },
      {},
      broker.connector,
    )
    const controller = new AbortController()
    const options = { signal: controller.signal, onMessage: jest.fn(), onStateChange: jest.fn() }
    try {
      const handle = await transport.subscribe(options)
      expect(handle.state).toBe('ready')
      const flush = jest.spyOn(broker.connections[0], 'flush')
      controller.abort()
      expect(handle.state).toBe('unavailable')
      expect(broker.onUnsubscribe).toHaveBeenCalledTimes(1)
      await expect(transport.healthcheck()).resolves.toEqual({ state: 'ready' })
      expect(flush).toHaveBeenCalledTimes(1)

      controller.abort()
      await handle.unsubscribe()
      const canceled = await transport.subscribe(options)
      expect(canceled.state).toBe('unavailable')
      expect(broker.subscribeCalls).toHaveLength(1)
      await canceled.unsubscribe()
    } finally {
      await transport.close()
    }
    expect(broker.onUnsubscribe).toHaveBeenCalledTimes(1)
    expect(options.onMessage).not.toHaveBeenCalled()
  })

  it('subscribes without queue groups, delivers across replicas, and transitions state on disconnect/reconnect', async () => {
    const broker = createFakeNatsBroker()
    const replicaA = createNatsEventTransport(
      { servers: 'nats://127.0.0.1:4222', namespace: 'prod' },
      {},
      broker.connector,
    )
    const replicaB = createNatsEventTransport(
      { servers: 'nats://127.0.0.1:4222', namespace: 'prod' },
      {},
      broker.connector,
    )
    const otherNamespace = createNatsEventTransport(
      { servers: 'nats://127.0.0.1:4222', namespace: 'staging' },
      {},
      broker.connector,
    )

    const receivedA: string[] = []
    const receivedB: string[] = []
    const receivedOther: string[] = []
    const statesA: Array<{ state: string; reason?: string }> = []

    const subA = await replicaA.subscribe({
      onMessage: (msg) => { receivedA.push(msg) },
      onStateChange: (state, reason) => { statesA.push({ state, reason }) },
    })
    const subB = await replicaB.subscribe({
      onMessage: (msg) => { receivedB.push(msg) },
      onStateChange: () => undefined,
    })
    const subOther = await otherNamespace.subscribe({
      onMessage: (msg) => { receivedOther.push(msg) },
      onStateChange: () => undefined,
    })

    expect(subA.state).toBe('ready')
    expect(subB.state).toBe('ready')
    // No queue group option passed on any subscription.
    expect(broker.subscribeCalls.every((call) => call.opts === undefined)).toBe(true)
    expect(broker.subscribeCalls.map((call) => call.subject)).toEqual([
      'om.events.browser.prod',
      'om.events.browser.prod',
      'om.events.browser.staging',
    ])

    await replicaA.publish('{"event":"example.todo.created"}')
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Both prod replicas receive once; staging namespace isolated.
    expect(receivedA).toEqual(['{"event":"example.todo.created"}'])
    expect(receivedB).toEqual(['{"event":"example.todo.created"}'])
    expect(receivedOther).toEqual([])

    // Disconnect -> unavailable; publish rejected immediately without buffering!
    broker.emitStatus({ type: 'disconnect', server: '127.0.0.1:4222' } as Status)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(subA.state).toBe('unavailable')
    expect(statesA[statesA.length - 1]).toEqual({ state: 'unavailable', reason: 'broker_disconnected' })
    await expect(replicaA.publish('{"event":"dropped"}')).rejects.toMatchObject({
      name: 'EventTransportError',
      code: 'unavailable',
    })

    // Reconnect -> flush confirms subscription active -> ready again!
    broker.emitStatus({ type: 'reconnect', server: '127.0.0.1:4222' } as Status)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(subA.state).toBe('ready')
    expect(statesA[statesA.length - 1]).toEqual({ state: 'ready', reason: undefined })

    await subA.unsubscribe()
    await subB.unsubscribe()
    await subOther.unsubscribe()
    await Promise.all([replicaA.close(), replicaB.close(), otherNamespace.close()])
  })

  it('bounds outbound buffering and reports timeout on ambiguous publish without retry', async () => {
    const broker = createFakeNatsBroker()
    const transport = createNatsEventTransport(
      {
        servers: 'nats://127.0.0.1:4222',
        namespace: 'prod',
        maxPendingBytes: 4_096,
        publishTimeoutMs: 250,
      },
      {},
      broker.connector,
    )

    // Backpressure cap hit -> rejects immediately before publishing
    broker.setOutboundLength(4_090)
    await expect(transport.publish('{"event":"big-enough-to-exceed-cap"}')).rejects.toMatchObject({
      name: 'EventTransportError',
      code: 'unavailable',
    })
    expect(broker.publishedFrames).toHaveLength(0)

    // Flush hangs -> bounded timeout, single publish attempt (no hidden retry)
    broker.setOutboundLength(0)
    broker.setFailFlush(() => new Promise(() => undefined))
    await expect(transport.publish('{"event":"ambiguous"}', { timeoutMs: 250 })).rejects.toMatchObject({
      name: 'EventTransportError',
      code: 'timeout',
    })
    expect(broker.publishedFrames).toHaveLength(1)

    await transport.close()
  })

  it('starts unavailable when broker is down and recovers once reachable', async () => {
    const broker = createFakeNatsBroker()
    broker.setFailConnect(true)
    const transport = createNatsEventTransport(
      {
        servers: 'nats://127.0.0.1:4222',
        namespace: 'prod',
        reconnectTimeWaitMs: 100,
      },
      {},
      broker.connector,
    )

    const states: string[] = []
    const handle = await transport.subscribe({
      onMessage: () => undefined,
      onStateChange: (state) => { states.push(state) },
    })

    expect(handle.state).toBe('unavailable')
    await expect(transport.healthcheck()).resolves.toEqual({
      state: 'unavailable',
      reasonCode: 'subscription_unavailable',
    })

    broker.setFailConnect(false)
    const deadline = Date.now() + 2_000
    while (handle.state !== 'ready' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }

    expect(handle.state).toBe('ready')
    expect(states).toContain('ready')
    await expect(transport.healthcheck()).resolves.toEqual({ state: 'ready' })

    await handle.unsubscribe()
    await transport.close()
  })

  it('passes the shared v1 event transport conformance harness', async () => {
    const broker = createFakeNatsBroker()
    const result = await verifyEventTransportConformance({
      definition: {
        ...eventTransport,
        createTransport: ({ settings, env }) => createNatsEventTransport(settings, env, broker.connector),
      },
      expectedId: NATS_EVENT_TRANSPORT_ID,
      expectedPackageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
      expectedEdition: 'oss',
      createSettings: () => ({
        servers: 'nats://127.0.0.1:4222',
        namespace: 'conformance',
      }),
    })

    expect(result).toEqual({
      providerId: NATS_EVENT_TRANSPORT_ID,
      packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
      namespace: 'conformance',
      roundTripVerified: true,
    })
  })
})
