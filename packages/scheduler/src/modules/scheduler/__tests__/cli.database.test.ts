import { AsyncLocalStorage } from 'node:async_hooks'
import type { DatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'

const storage = new AsyncLocalStorage<{ context: DatabaseExecutionContext; active: boolean }>()
const scopes: NonNullable<ReturnType<typeof storage.getStore>>[] = []
const tenantId = '11111111-1111-4111-8111-111111111111'
const scheduleId = '22222222-2222-4222-8222-222222222222'
const job = { id: scheduleId, name: 'test', scopeType: 'tenant', tenantId, organizationId: null, scheduleType: 'interval', scheduleValue: '1h', targetType: 'queue', targetQueue: 'target' }
const findOne = jest.fn()
const count = jest.fn()
const enqueue = jest.fn()
const close = jest.fn()
const dispose = jest.fn()
const createContainer = jest.fn()
const ormClear = jest.fn()
const syncQuery = jest.fn()
const redisClose = jest.fn()

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  isDatabaseRuntimeEnabled: () => true,
  runWithFreshDatabaseExecutionContext: (context: DatabaseExecutionContext, callback: () => Promise<unknown>) => {
    const scope = { context, active: true }; scopes.push(scope)
    return storage.run(scope, async () => { try { return await callback() } finally { scope.active = false } })
  },
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: () => createContainer() }))
jest.mock('@open-mercato/shared/lib/db/mikro', () => ({ getOrm: async () => {
  expect(storage.getStore()?.context.kind).toBe('maintenance')
  const em = { fork: () => em, find: syncQuery, clear: ormClear }
  return { em }
} }))
jest.mock('@open-mercato/queue', () => ({ createQueue: () => ({ enqueue, close }) }), { virtual: true })
jest.mock('bullmq', () => ({ Queue: class {
  getRepeatableJobs = async () => []
  close = redisClose
} }))
jest.mock('@open-mercato/shared/lib/redis/connection', () => ({ getRedisUrlOrThrow: () => 'redis://localhost:6379', parseRedisUrl: () => ({}) }))
jest.mock('../data/entities', () => ({ ScheduledJob: class {} }))
jest.mock('@open-mercato/shared/lib/commands', () => ({ CommandBus: class {} }))

import commands from '../cli'
import {
  defineSchedulerTriggerProviderRegistration,
  resetSchedulerTriggerProviderRuntimeForTests,
  setSchedulerTriggerProviderManifestLoader,
} from '../../../trigger-provider'
import { createLocalSchedulerTriggerProvider } from '@open-mercato/scheduler-provider-local'
import localProviderMetadata from '@open-mercato/scheduler-provider-local/package.json'

beforeEach(() => {
  jest.clearAllMocks(); scopes.length = 0
  process.env.QUEUE_STRATEGY = 'async'
  findOne.mockResolvedValue(job)
  syncQuery.mockResolvedValue([])
  close.mockResolvedValue(undefined)
  enqueue.mockImplementation(async () => {
    expect(storage.getStore()?.context).toMatchObject({ kind: 'tenant', tenantId })
    expect(storage.getStore()?.active).toBe(true)
    return 'job'
  })
  createContainer.mockImplementation(async () => {
    expect(storage.getStore()?.context.kind).toBe('maintenance')
    expect(storage.getStore()?.active).toBe(true)
    return { resolve: () => ({ findOne, count }), dispose: async () => {
      expect(storage.getStore()?.context.kind).toBe('maintenance')
      expect(storage.getStore()?.active).toBe(true)
      await dispose()
    } }
  })
})
const previousStrategy = process.env.QUEUE_STRATEGY
let output: jest.SpyInstance
beforeEach(() => { output = jest.spyOn(process.stdout, 'write').mockReturnValue(true) })
afterEach(() => { output.mockRestore(); if (previousStrategy === undefined) delete process.env.QUEUE_STRATEGY; else process.env.QUEUE_STRATEGY = previousStrategy })

test('manual run discovers persisted scope in maintenance and dispatches under a fresh tenant invocation', async () => {
  await commands.find((command) => command.command === 'run')!.run([scheduleId])
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ scheduleId, tenantId }))
  expect(scopes.map((scope) => scope.context.kind)).toEqual(['maintenance', 'tenant'])
  expect(scopes.every((scope) => !scope.active)).toBe(true)
  expect(close).toHaveBeenCalledTimes(1)
  expect(dispose).toHaveBeenCalledTimes(1)
})

test('manual run rejects invalid persisted tenant before queue dispatch and releases discovery container', async () => {
  findOne.mockResolvedValue({ ...job, tenantId: 'forged' })
  await expect(commands.find((command) => command.command === 'run')!.run([scheduleId])).rejects.toThrow()
  expect(enqueue).not.toHaveBeenCalled()
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(scopes.every((scope) => !scope.active)).toBe(true)
})

test('async startup sync owns finite maintenance ORM and closes Redis without constructing a process container', async () => {
  await commands.find((command) => command.command === 'start')!.run([])
  expect(createContainer).not.toHaveBeenCalled()
  expect(scopes.map((scope) => scope.context.kind)).toEqual(['maintenance'])
  expect(scopes[0].active).toBe(false)
  expect(ormClear).toHaveBeenCalledTimes(1)
  expect(redisClose).toHaveBeenCalledTimes(1)
})

test('status runs inside a fresh maintenance context and reports baseline strategy and counts', async () => {
  count.mockResolvedValueOnce(4).mockResolvedValueOnce(2).mockResolvedValueOnce(0)
  await commands.find((command) => command.command === 'status')!.run([])
  const rendered = output.mock.calls.map(([chunk]) => String(chunk)).join('')
  expect(scopes.map((scope) => scope.context.kind)).toEqual(['maintenance'])
  expect(scopes[0].active).toBe(false)
  expect(rendered).toContain('Strategy: BullMQ (async)')
  expect(rendered).toContain('Total: 4')
  expect(rendered).toContain('Enabled: 2')
  expect(rendered).toContain('Due Now: 0')
  expect(dispose).toHaveBeenCalledTimes(1)
})

test('explicit local provider controls the CLI poll cadence and batch size and stops on shutdown', async () => {
  const selector = process.env.OM_SCHEDULER_TRIGGER_PROVIDER
  const envInterval = process.env.SCHEDULER_POLL_INTERVAL_MS
  const existingSignalHandlers = new Set(process.listeners('SIGTERM'))
  const lifecycle: {
    start?: jest.SpyInstance
    stop?: jest.SpyInstance
    close?: jest.SpyInstance
  } = {}
  process.env.QUEUE_STRATEGY = 'local'
  process.env.OM_SCHEDULER_TRIGGER_PROVIDER = 'open-mercato/local'
  process.env.SCHEDULER_POLL_INTERVAL_MS = '30000'
  await resetSchedulerTriggerProviderRuntimeForTests()
  setSchedulerTriggerProviderManifestLoader(async () => ({
    schedulerProviders: [defineSchedulerTriggerProviderRegistration({
      packageMetadata: localProviderMetadata,
      settings: () => ({ pollIntervalMs: 100, batchSize: 13 }),
      load: async () => {
        const { schedulerTriggerProvider } = await import('@open-mercato/scheduler-provider-local')
        return {
          ...schedulerTriggerProvider,
          createProvider(options) {
            const provider = createLocalSchedulerTriggerProvider(
              options?.settings as Parameters<typeof createLocalSchedulerTriggerProvider>[0],
              options?.env,
            )
            lifecycle.start = jest.spyOn(provider, 'start')
            lifecycle.stop = jest.spyOn(provider, 'stop')
            lifecycle.close = jest.spyOn(provider, 'close')
            return provider
          },
        }
      },
    })],
  }))

  jest.useFakeTimers()
  const running = commands.find((command) => command.command === 'start')!.run([])
  const signalCli = () => {
    for (const listener of process.listeners('SIGTERM')) {
      if (!existingSignalHandlers.has(listener)) listener('SIGTERM')
    }
  }
  try {
    await jest.advanceTimersByTimeAsync(0)
    expect(lifecycle.start).toHaveBeenCalledTimes(1)
    expect(syncQuery).toHaveBeenCalledTimes(1)
    expect(syncQuery).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ limit: 13 }))
    await jest.advanceTimersByTimeAsync(99)
    expect(syncQuery).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(syncQuery).toHaveBeenCalledTimes(2)
    signalCli()
    await running
    expect(lifecycle.stop).toHaveBeenCalledTimes(1)
    expect(lifecycle.close).toHaveBeenCalledTimes(1)
    expect(new Set(process.listeners('SIGTERM'))).toEqual(existingSignalHandlers)
  } finally {
    signalCli()
    await running
    await resetSchedulerTriggerProviderRuntimeForTests()
    jest.useRealTimers()
    if (selector === undefined) delete process.env.OM_SCHEDULER_TRIGGER_PROVIDER
    else process.env.OM_SCHEDULER_TRIGGER_PROVIDER = selector
    if (envInterval === undefined) delete process.env.SCHEDULER_POLL_INTERVAL_MS
    else process.env.SCHEDULER_POLL_INTERVAL_MS = envInterval
  }
})
