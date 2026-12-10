import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { PubSub, type Subscription } from '@google-cloud/pubsub'
import { queueDriver } from '../index'

const packageDir = path.resolve(__dirname, '../..')

const settings = {
  projectId: 'mercato-test', topic: 'test-work', subscription: 'test-work-subscription',
  deadLetterTopic: 'test-dead-letter', deadLetterSubscription: 'test-dead-letter-inspection',
}

let priorEnterprise: string | undefined
let priorEmulatorHost: string | undefined
beforeEach(() => {
  priorEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES
  priorEmulatorHost = process.env.PUBSUB_EMULATOR_HOST
  process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
  delete process.env.PUBSUB_EMULATOR_HOST
})
afterEach(() => {
  jest.restoreAllMocks()
  if (priorEnterprise === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
  else process.env.OM_ENABLE_ENTERPRISE_MODULES = priorEnterprise
  if (priorEmulatorHost === undefined) delete process.env.PUBSUB_EMULATOR_HOST
  else process.env.PUBSUB_EMULATOR_HOST = priorEmulatorHost
})

it('does not advertise guaranteed forwarding or a timer', () => {
  expect(queueDriver.prepareRoute({ queueName: 'test', settings })).toMatchObject({
    sourceIdentity: 'projects/mercato-test/subscriptions/test-work-subscription',
    deadLetterIdentity: 'projects/mercato-test/subscriptions/test-dead-letter-inspection',
    capabilities: { deadLetter: 'best-effort', maxDelayMs: 0, leaseRenewal: true, statusMetrics: [] },
  })
})

it('rejects aliases, cross-project paths and credentials', () => {
  for (const override of [
    { deadLetterTopic: settings.topic },
    { deadLetterSubscription: settings.subscription },
    { topic: 'projects/foreign-project/topics/work' },
    { credentials: 'sensitive-fixture' },
  ]) {
    expect(() => queueDriver.prepareRoute({ queueName: 'fixture', settings: { ...settings, ...override } }))
      .toThrow(expect.objectContaining({ code: 'invalid_route', message: expect.not.stringContaining('sensitive-fixture') }))
  }
})

it('requires Enterprise at the package boundary', async () => {
  delete process.env.OM_ENABLE_ENTERPRISE_MODULES
  expect(() => queueDriver.prepareRoute({ queueName: 'fixture', settings }))
    .toThrow(expect.objectContaining({ code: 'enterprise_required' }))
  await expect(queueDriver.createDriver({ routes: new Map(), signal: AbortSignal.timeout(3000), timeoutMs: 3000 }))
    .rejects.toMatchObject({ code: 'enterprise_required' })
})

describe('assertPullSubscription IAM permissions check', () => {
  function createStubSubscription(options: {
    topic: string
    deadLetterTopic?: string
    grantedPermissions: string[]
  }) {
    const helperClient = new PubSub({ projectId: settings.projectId, emulatorMode: true })
    const realIam = helperClient.subscription(settings.subscription).iam
    realIam.request = jest.fn((_config, callback) => {
      callback(null, { permissions: options.grantedPermissions })
    }) as typeof realIam.request
    const testPermissionsSpy = jest.spyOn(realIam, 'testPermissions')
    const emitter = new EventEmitter()
    const subscription = Object.assign(emitter, {
      iam: realIam,
      getMetadata: jest.fn().mockResolvedValue([{
        topic: options.topic,
        ...(options.deadLetterTopic
          ? { deadLetterPolicy: { deadLetterTopic: options.deadLetterTopic, maxDeliveryAttempts: 5 } }
          : {}),
      }]),
      close: jest.fn().mockResolvedValue(undefined),
    }) as unknown as Subscription
    return { subscription, testPermissionsSpy, helperClient }
  }

  it('passes an array to subscription.iam.testPermissions when starting a non-emulator consumer', async () => {
    const { subscription, testPermissionsSpy, helperClient } = createStubSubscription({
      topic: `projects/${settings.projectId}/topics/${settings.topic}`,
      deadLetterTopic: `projects/${settings.projectId}/topics/${settings.deadLetterTopic}`,
      grantedPermissions: ['pubsub.subscriptions.consume'],
    })
    jest.spyOn(PubSub.prototype, 'subscription').mockReturnValue(subscription)
    jest.spyOn(PubSub.prototype, 'close').mockResolvedValue(undefined)

    const route = queueDriver.prepareRoute({ queueName: 'fixture', settings })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['fixture', route]]),
      signal: AbortSignal.timeout(3000),
      timeoutMs: 3000,
    })

    try {
      const consumer = await runtime.startConsumer(route, {
        concurrency: 1,
        signal: AbortSignal.timeout(3000),
        deliver: async () => 'ack',
      })
      expect(testPermissionsSpy).toHaveBeenCalledWith(['pubsub.subscriptions.consume'], { timeout: 3000 })
      await consumer.close({ signal: AbortSignal.timeout(3000) })
    } finally {
      await runtime.close({ signal: AbortSignal.timeout(3000) })
      await helperClient.close()
    }
  })

  it('fails with unavailable when subscription.iam.testPermissions reports consume permission denied', async () => {
    const { subscription, testPermissionsSpy, helperClient } = createStubSubscription({
      topic: `projects/${settings.projectId}/topics/${settings.topic}`,
      deadLetterTopic: `projects/${settings.projectId}/topics/${settings.deadLetterTopic}`,
      grantedPermissions: [],
    })
    jest.spyOn(PubSub.prototype, 'subscription').mockReturnValue(subscription)
    jest.spyOn(PubSub.prototype, 'close').mockResolvedValue(undefined)

    const route = queueDriver.prepareRoute({ queueName: 'fixture', settings })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['fixture', route]]),
      signal: AbortSignal.timeout(3000),
      timeoutMs: 3000,
    })

    try {
      await expect(runtime.startConsumer(route, {
        concurrency: 1,
        signal: AbortSignal.timeout(3000),
        deliver: async () => 'ack',
      })).rejects.toMatchObject({ code: 'unavailable' })
      expect(testPermissionsSpy).toHaveBeenCalledWith(['pubsub.subscriptions.consume'], { timeout: 3000 })
    } finally {
      await runtime.close({ signal: AbortSignal.timeout(3000) })
      await helperClient.close()
    }
  })

  it('passes an array to subscription.iam.testPermissions during non-emulator redrive', async () => {
    const { subscription, testPermissionsSpy, helperClient } = createStubSubscription({
      topic: `projects/${settings.projectId}/topics/${settings.deadLetterTopic}`,
      grantedPermissions: ['pubsub.subscriptions.consume'],
    })
    jest.spyOn(PubSub.prototype, 'subscription').mockReturnValue(subscription)
    jest.spyOn(PubSub.prototype, 'close').mockResolvedValue(undefined)

    const route = queueDriver.prepareRoute({ queueName: 'fixture', settings })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['fixture', route]]),
      signal: AbortSignal.timeout(3000),
      timeoutMs: 200,
    })

    try {
      const moved = await runtime.redrive?.(route, {
        limit: 1,
        signal: AbortSignal.timeout(3000),
        isRecoverable: () => true,
      })
      expect(moved).toBe(0)
      expect(testPermissionsSpy).toHaveBeenCalledWith(['pubsub.subscriptions.consume'], { timeout: 200 })
    } finally {
      await runtime.close({ signal: AbortSignal.timeout(3000) })
      await helperClient.close()
    }
  })

  it('skips subscription.iam.testPermissions when PUBSUB_EMULATOR_HOST is set', async () => {
    process.env.PUBSUB_EMULATOR_HOST = '127.0.0.1:8085'
    const { subscription, testPermissionsSpy, helperClient } = createStubSubscription({
      topic: `projects/${settings.projectId}/topics/${settings.topic}`,
      deadLetterTopic: `projects/${settings.projectId}/topics/${settings.deadLetterTopic}`,
      grantedPermissions: [],
    })
    jest.spyOn(PubSub.prototype, 'subscription').mockReturnValue(subscription)
    jest.spyOn(PubSub.prototype, 'close').mockResolvedValue(undefined)

    const route = queueDriver.prepareRoute({ queueName: 'fixture', settings })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['fixture', route]]),
      signal: AbortSignal.timeout(3000),
      timeoutMs: 3000,
    })

    try {
      const consumer = await runtime.startConsumer(route, {
        concurrency: 1,
        signal: AbortSignal.timeout(3000),
        deliver: async () => 'ack',
      })
      expect(testPermissionsSpy).not.toHaveBeenCalled()
      await consumer.close({ signal: AbortSignal.timeout(3000) })
    } finally {
      await runtime.close({ signal: AbortSignal.timeout(3000) })
      await helperClient.close()
    }
  })
})

describe('gcp pubsub test:live script', () => {
  it('launches Jest with --experimental-vm-modules so SDK dynamic imports succeed', () => {
    const manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>
    }
    expect(manifest.scripts?.['test:live']).toContain('--experimental-vm-modules')
    expect(manifest.scripts?.['test:live']).toContain('./jest.live.cjs')
    expect(existsSync(path.join(packageDir, 'jest.live.cjs'))).toBe(true)
  })
})
