import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { connect } from 'amqplib'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { queueDriver } from '..'
import type { QueueDriverRuntime, QueuePreparedRoute } from '@open-mercato/queue/driver'
import type { RabbitMQSettings } from '../settings'

const image = 'rabbitmq:4.3.8-management'
const brokerUser = 'om-queue-test'
const brokerPassword = 'om-queue-test-password'
const deploymentEnv = 'OM_QUEUE_RABBITMQ_TEST_URL'
const caFileEnv = 'OM_QUEUE_RABBITMQ_TEST_CA'
const useContainers = process.env.OM_RABBITMQ_CONTAINER_TESTS === '1'
const describeContainer = useContainers ? describe : describe.skip

function deadline(ms = 10_000): AbortSignal {
  return AbortSignal.timeout(ms)
}

async function eventually<T>(
  read: () => T | Promise<T>,
  ready: (value: T) => boolean,
  maxWaitMs = 10_000,
): Promise<T> {
  const interval = deadline(maxWaitMs)
  while (!interval.aborted) {
    const value = await read()
    if (ready(value)) return value
    await wait(50)
  }
  throw new Error('[internal] RabbitMQ test did not observe the expected state')
}

describeContainer('RabbitMQ quorum real broker', () => {
  let broker: StartedTestContainer | undefined
  let tempDir: string
  let route: QueuePreparedRoute<RabbitMQSettings>
  let runtime: QueueDriverRuntime<RabbitMQSettings>
  let previousEnv: string | undefined
  const queueName = 'rabbitmq-qualification'

  async function prepare(secure: boolean): Promise<QueuePreparedRoute<RabbitMQSettings>> {
    if (!broker) throw new Error('[internal] RabbitMQ Testcontainer not started')
    const scheme = secure ? 'amqps' : 'amqp'
    const endpoint = `${scheme}://127.0.0.1:${broker.getMappedPort(secure ? 5671 : 5672)}/%2F`
    const url = new URL(endpoint)
    url.username = brokerUser
    url.password = brokerPassword
    process.env[deploymentEnv] = url.toString()
    const prefix = `om-queue-${randomUUID()}`
    return queueDriver.prepareRoute({
      queueName,
      settings: {
        broker: endpoint,
        source: `${prefix}-work`,
        deadLetter: `${prefix}-dead`,
        urlEnv: deploymentEnv,
        operatorUrlEnv: deploymentEnv,
        caFileEnv: secure ? caFileEnv : undefined,
        deliveryLimit: 2,
      },
    })
  }

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'om-rabbitmq-test-'))
    const key = path.join(tempDir, 'key.pem')
    const cert = path.join(tempDir, 'cert.pem')
    execFileSync('openssl', [
      'req', '-new', '-newkey', 'rsa:2048', '-nodes', '-x509', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
    ], { stdio: 'ignore' })
    process.env[caFileEnv] = cert
    broker = await new GenericContainer(image)
      .withEnvironment({ RABBITMQ_DEFAULT_USER: brokerUser, RABBITMQ_DEFAULT_PASS: brokerPassword })
      .withExposedPorts(5672, 5671)
      .withCopyFilesToContainer([
        { source: key, target: '/etc/rabbitmq/om-key.pem', mode: 0o644 },
        { source: cert, target: '/etc/rabbitmq/om-cert.pem', mode: 0o644 },
      ])
      .withCopyContentToContainer([{
        content: '[{rabbit,[{dead_letter_worker_publisher_confirm_timeout,500}]}].\n',
        target: '/etc/rabbitmq/advanced.config',
        mode: 0o644,
      }, {
        content: [
          'listeners.tcp.default = 5672',
          'listeners.ssl.default = 5671',
          'ssl_options.certfile = /etc/rabbitmq/om-cert.pem',
          'ssl_options.keyfile = /etc/rabbitmq/om-key.pem',
          'ssl_options.verify = verify_none',
        ].join('\n') + '\n',
        target: '/etc/rabbitmq/conf.d/30-open-mercato-test.conf',
        mode: 0o644,
      }])
      .withWaitStrategy(Wait.forAll([Wait.forListeningPorts(), Wait.forLogMessage(/Server startup complete/)]))
      .withStartupTimeout(60_000)
      .start()
  }, 90_000)

  beforeEach(async () => {
    previousEnv = process.env.OM_ENABLE_ENTERPRISE_MODULES
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    route = await prepare(false)
    runtime = await queueDriver.createDriver({
      routes: new Map([[queueName, route]]), signal: deadline(), timeoutMs: 5000,
    })
  })

  afterEach(async () => {
    await runtime?.close({ signal: deadline() })
    if (previousEnv === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    else process.env.OM_ENABLE_ENTERPRISE_MODULES = previousEnv
    delete process.env[deploymentEnv]
  })

  afterAll(async () => {
    delete process.env[caFileEnv]
    await broker?.stop({ remove: true, removeVolumes: true })
    if (tempDir) await rm(tempDir, { force: true, recursive: true })
  })

  it('confirms durable publishing and then acknowledges plaintext loopback and TLS deliveries', async () => {
    for (const secure of [false, true]) {
      const selected = await prepare(secure)
      const deliver = jest.fn(async () => 'ack' as const)
      await runtime.publish(selected, 'proof', { signal: deadline(), delayMs: 0 })
      const consumer = await runtime.startConsumer(selected, { signal: deadline(), concurrency: 1, deliver })
      await eventually(() => deliver.mock.calls.length, (calls) => calls === 1)
      expect(deliver).toHaveBeenCalledWith('proof', 1)
      const status = await runtime.status?.(selected, { signal: deadline() })
      expect(status).toMatchObject({ ready: 0, deadLetterReady: 0, consumers: 1 })
      await consumer.close({ signal: deadline() })
    }
  })

  it('reports mandatory returns as failed publishes', async () => {
    await runtime.status?.(route, { signal: deadline() })
    const connection = await connect(process.env[deploymentEnv]!)
    try {
      const channel = await connection.createChannel()
      await channel.deleteQueue(route.settings.source)
      await expect(runtime.publish(route, 'unroutable', { signal: deadline(), delayMs: 0 }))
        .rejects.toMatchObject({ code: 'unavailable' })
    } finally {
      await connection.close()
    }
  })

  it('limits concurrency and redelivers a job whose first consumer closes before settlement', async () => {
    const firstDelivery = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    await runtime.publish(route, 'redeliver', { signal: deadline(), delayMs: 0 })
    await runtime.publish(route, 'second', { signal: deadline(), delayMs: 0 })
    const stalled = await runtime.startConsumer(route, {
      signal: deadline(),
      concurrency: 1,
      async deliver() {
        firstDelivery.resolve()
        await release.promise
        return 'ack'
      },
    })
    try {
      await firstDelivery.promise
      await expect(runtime.status?.(route, { signal: deadline() })).resolves.toMatchObject({ ready: 1 })
      const secondJob = jest.fn(async () => 'ack' as const)
      await expect(stalled.close({ signal: deadline(30) })).rejects.toMatchObject({ code: 'timeout' })
      const consumer = await runtime.startConsumer(route, { signal: deadline(), concurrency: 1, deliver: secondJob })
      await eventually(() => secondJob.mock.calls.length, (calls) => calls === 2)
      expect(secondJob).toHaveBeenCalledWith('redeliver', 2)
      expect(secondJob).toHaveBeenCalledWith('second', 1)
      await consumer.close({ signal: deadline() })
    } finally {
      release.resolve()
    }
  })

  it('dead-letters failed and malformed messages, processes healthy work, and selectively redrives with confirmation', async () => {
    let acceptPoison = false
    const deliver = jest.fn(async (encoded: string) => {
      if (encoded === 'poison' && !acceptPoison) return 'retry'
      if (encoded === 'malformed') return 'quarantine'
      return 'ack'
    })
    const consumer = await runtime.startConsumer(route, { signal: deadline(), concurrency: 1, deliver })
    for (const payload of ['malformed', 'poison', 'healthy']) {
      await runtime.publish(route, payload, { signal: deadline(), delayMs: 0 })
    }
    await eventually(() => runtime.status?.(route, { signal: deadline() }), (status) => status?.deadLetterReady === 2)
    expect(deliver).toHaveBeenCalledWith('healthy', 1)
    const poisonAttempts = deliver.mock.calls.filter(([encoded]) => encoded === 'poison').length
    expect(poisonAttempts).toBeGreaterThanOrEqual(2)

    acceptPoison = true
    await expect(runtime.redrive?.(route, {
      signal: deadline(), limit: 1, isRecoverable: (encoded) => encoded === 'poison',
    })).resolves.toBe(1)
    await eventually(() => deliver.mock.calls.filter(([encoded]) => encoded === 'poison').length,
      (attempts) => attempts === poisonAttempts + 1)
    await eventually(() => runtime.status?.(route, { signal: deadline() }), (status) => status?.deadLetterReady === 1)
    await consumer.close({ signal: deadline() })
  })

  it('retains a quarantined delivery while the dead-letter target is absent', async () => {
    if (!broker) throw new Error('[internal] RabbitMQ Testcontainer not started')
    const deliver = jest.fn(async () => 'quarantine' as const)
    const consumer = await runtime.startConsumer(route, { signal: deadline(), concurrency: 1, deliver })
    await runtime.status?.(route, { signal: deadline() })
    const connection = await connect(process.env[deploymentEnv]!)
    const logs = await broker.logs({ since: Math.floor(Date.now() / 1000) })
    let unavailable = false
    let logTail = ''
    logs.on('data', (chunk: Buffer | string) => {
      logTail = (logTail + chunk.toString()).slice(-8000)
      unavailable ||= logTail.includes('Cannot forward any dead-letter messages') && logTail.includes(route.settings.source)
    })
    try {
      const channel = await connection.createChannel()
      await channel.deleteQueue(route.settings.deadLetter)
      await runtime.publish(route, 'retained', { signal: deadline(), delayMs: 0 })
      await eventually(() => unavailable, Boolean)
      await channel.assertQueue(route.settings.deadLetter, {
        durable: true,
        arguments: { 'x-queue-type': 'quorum', 'x-delivery-limit': -1 },
        messageTtl: route.settings.deadLetterRetentionMs,
      })
      await eventually(() => runtime.status?.(route, { signal: deadline() }), (status) => status?.deadLetterReady === 1)
      expect(deliver).toHaveBeenCalledTimes(1)
    } finally {
      logs.destroy()
      await connection.close()
      await consumer.close({ signal: deadline() })
    }
  })

  it('rejects a TLS broker whose certificate is untrusted', async () => {
    const selected = await prepare(true)
    const untrusted = { ...selected, settings: { ...selected.settings, caFileEnv: undefined } }
    try {
      await runtime.publish(untrusted, 'untrusted', { signal: deadline(), delayMs: 0 })
      throw new Error('[internal] An untrusted broker certificate was accepted')
    } catch (error) {
      expect(error).toMatchObject({ code: 'unavailable' })
      expect(String(error)).not.toContain(brokerPassword)
    }
  })

  it('preserves queued jobs and reconnects after the broker restarts', async () => {
    if (!broker) throw new Error('[internal] RabbitMQ Testcontainer not started')
    await runtime.publish(route, 'before-restart', { signal: deadline(), delayMs: 0 })
    await eventually(() => runtime.status?.(route, { signal: deadline() }), (status) => status?.ready === 1)
    expect((await broker.exec(['rabbitmqctl', 'stop_app'])).exitCode).toBe(0)
    expect((await broker.exec(['rabbitmqctl', 'start_app'])).exitCode).toBe(0)
    await eventually(() => runtime.status?.(route, { signal: deadline(2000) }).catch(() => undefined),
      (status) => status?.ready === 1, 30_000)
    await runtime.publish(route, 'after-restart', { signal: deadline(), delayMs: 0 })
    const deliver = jest.fn(async () => 'ack' as const)
    const consumer = await runtime.startConsumer(route, { signal: deadline(), concurrency: 1, deliver })
    await eventually(() => deliver.mock.calls.length, (calls) => calls === 2)
    expect(deliver).toHaveBeenCalledWith('before-restart', 1)
    expect(deliver).toHaveBeenCalledWith('after-restart', 1)
    await consumer.close({ signal: deadline() })
  }, 60_000)

  it('refuses delays and oversized payloads before opening a broker session', async () => {
    delete process.env[deploymentEnv]
    await expect(runtime.publish(route, 'later', { signal: deadline(), delayMs: 5 }))
      .rejects.toMatchObject({ code: 'unsupported_delay' })
    await expect(runtime.publish(route, 'x'.repeat(1024 * 1024 + 1), { signal: deadline(), delayMs: 0 }))
      .rejects.toMatchObject({ code: 'payload_too_large' })
  })
})
