import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import {
  startLazyWorkerSupervisor,
  type LazyWorkerSupervisorHandle,
  type LazyWorkerSupervisorOptions,
} from '../queue-worker-supervisor'

const POLL_MS = 100
const IDLE_ENV = { OM_AUTO_SPAWN_WORKERS_IDLE_EXIT_MS: String(POLL_MS * 2) }
const BURST_ENV = { OM_AUTO_SPAWN_WORKERS_MAX_SPAWNS_PER_TICK: '1' }
const HEAP_ENV = { OM_WORKER_MAX_OLD_SPACE_MB: '96' }
const POSIX_TEST = process.platform === 'win32' ? it.skip : it

const WORKER_SCRIPT = `
const v8 = require('node:v8')
process.on('message', (message) => {
  if (message === 'exit') process.exit(0)
  if (message === 'crash') process.exit(1)
})
process.on('disconnect', () => process.exit(0))
process.on('SIGTERM', () => process.send('draining'))
process.send({
  args: process.argv.slice(2),
  nodeOptions: process.env.NODE_OPTIONS,
  preload: globalThis.mercatoFixturePreload === true,
  heapBytes: v8.getHeapStatistics().heap_size_limit,
})
`

type WorkerBoot = {
  args: string[]
  nodeOptions?: string
  preload: boolean
  heapBytes: number
}

type WorkerFixture = {
  child: ChildProcess
  queueName: string
  boot?: WorkerBoot
  drains: number
}

async function eventually<Result>(read: () => Result | undefined): Promise<Result> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const result = read()
    if (result !== undefined) return result
    await wait(10)
  }
  throw new Error('[internal] Timed out waiting for fixture child')
}

describe('lazy worker CLI lifecycle with disposable children', () => {
  let appDir: string
  let mercatoBin: string
  let supervisor: LazyWorkerSupervisorHandle | undefined
  let children: WorkerFixture[]
  let pending: Map<string, { ready?: number; active?: number; delayedFuture?: number; error?: boolean }>
  let probeFn: jest.MockedFunction<NonNullable<LazyWorkerSupervisorOptions['probeFn']>>

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    appDir = mkdtempSync(join(tmpdir(), 'mercato-worker-lifecycle-'))
    mercatoBin = join(appDir, 'mercato.cjs')
    writeFileSync(mercatoBin, WORKER_SCRIPT)
    writeFileSync(join(appDir, 'fixture preload.cjs'), 'globalThis.mercatoFixturePreload = true\n')
    supervisor = undefined
    children = []
    pending = new Map()
    probeFn = jest.fn(async (queueName, strategy) => ({
      queueName, strategy, ready: 0, active: 0, delayedFuture: 0, error: false,
      ...pending.get(queueName),
    }))
  })

  afterEach(async () => {
    try {
      for (const { child } of children) {
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
      await supervisor?.close()
    } finally {
      jest.useRealTimers()
      rmSync(appDir, { recursive: true, force: true })
    }
  })

  function start(queues: string[], overrides: Partial<LazyWorkerSupervisorOptions> = {}) {
    supervisor = startLazyWorkerSupervisor({
      appDir,
      mercatoBin,
      workers: queues.map((queue) => ({ id: queue, moduleId: 'fixture', queue, concurrency: 1 })),
      runtimeEnv: {},
      pollMs: POLL_MS,
      restartOnUnexpectedExit: true,
      probeFn,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      spawnFn(command, args, options) {
        const child = spawn(command, args, { ...options, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
        const fixture: WorkerFixture = { child, queueName: args[3], drains: 0 }
        children.push(fixture)
        child.on('message', (message: 'draining' | WorkerBoot) => {
          if (message === 'draining') fixture.drains += 1
          else fixture.boot = message
        })
        return child
      },
      ...overrides,
    })
    return supervisor
  }

  it('starts all ready per-queue workers with inherited options by default', async () => {
    const runtimeEnv = { NODE_OPTIONS: '--trace-warnings' }
    for (const queueName of ['one', 'two', 'three']) pending.set(queueName, { ready: 1 })
    start(['one', 'two', 'three'], { runtimeEnv })
    await jest.advanceTimersByTimeAsync(0)
    expect(children).toHaveLength(3)
    const boot = await eventually(() => children[0].boot)
    expect(boot).toMatchObject({ args: ['queue', 'worker', 'one'], nodeOptions: runtimeEnv.NODE_OPTIONS })

    pending.clear()
    await jest.advanceTimersByTimeAsync(POLL_MS * 4)
    expect(probeFn).toHaveBeenCalledTimes(3)
    expect(children.every(({ child }) => !child.killed)).toBe(true)
  })

  it('starts capped external consumers before probing a slow stock queue', async () => {
    let finishProbe: () => void = () => undefined
    probeFn.mockImplementationOnce((queueName, strategy) => new Promise((resolve) => {
      finishProbe = () => resolve({ queueName, strategy, ready: 0, active: 0, delayedFuture: 0, error: false })
    }))
    start(['broker-one', 'broker-two', 'stock'], {
      runtimeEnv: {
        ...BURST_ENV,
        QUEUE_STRATEGY: 'npm:@fixture/provider',
        QUEUE_ROUTES: JSON.stringify({ baseline: 'async', queues: { 'broker-one': {}, 'broker-two': {} } }),
      },
    })

    try {
      await jest.advanceTimersByTimeAsync(0)
      expect(children.map(({ queueName }) => queueName)).toEqual(['broker-one'])
      await jest.advanceTimersByTimeAsync(POLL_MS)
      expect(children.map(({ queueName }) => queueName)).toEqual(['broker-one', 'broker-two'])
      expect(probeFn).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(POLL_MS)
      expect(probeFn).toHaveBeenCalledWith('stock', 'async')
    } finally {
      finishProbe()
    }
  })

  it('rotates a bounded spawn budget across a crashing child and a required external consumer', async () => {
    pending.set('alpha', { ready: 1 })
    pending.set('zulu', { ready: 1 })
    const handle = start(['alpha', 'broker', 'zulu'], {
      runtimeEnv: {
        ...BURST_ENV,
        ...IDLE_ENV,
        QUEUE_STRATEGY: 'npm:@fixture/provider',
        QUEUE_ROUTES: JSON.stringify({ baseline: 'local', queues: { broker: {} } }),
      },
    })
    await jest.advanceTimersByTimeAsync(0)
    expect(children.map(({ queueName }) => queueName)).toEqual(['broker'])
    await jest.advanceTimersByTimeAsync(POLL_MS)
    expect(children.map(({ queueName }) => queueName)).toEqual(['broker', 'alpha'])
    await eventually(() => children[1].boot)
    children[1].child.send('crash')
    await eventually(() => handle.getActiveChild('alpha') === undefined || undefined)
    expect(children).toHaveLength(2)

    await jest.advanceTimersByTimeAsync(POLL_MS)
    expect(children.map(({ queueName }) => queueName)).toEqual(['broker', 'alpha', 'zulu'])
    await jest.advanceTimersByTimeAsync(POLL_MS * 5)
    expect(children.map(({ queueName }) => queueName)).toEqual(['broker', 'alpha', 'zulu', 'alpha'])
    expect(probeFn).not.toHaveBeenCalledWith('broker', 'local')
    expect(handle.getActiveChild('broker')?.killed).toBe(false)
  })

  it('charges a failed OS launch to the poll budget and retries without tracking a child', async () => {
    const missingDir = join(appDir, 'worker-cwd')
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() }
    pending.set('alpha', { ready: 1 })
    pending.set('beta', { ready: 1 })
    const handle = start(['alpha', 'beta'], { appDir: missingDir, runtimeEnv: BURST_ENV, logger })

    await jest.advanceTimersByTimeAsync(0)
    expect(children).toHaveLength(1)
    expect(children[0].child.pid).toBeUndefined()
    expect(handle.getActiveChild('alpha')).toBeUndefined()
    expect(handle.startedQueues.size).toBe(0)
    await eventually(() => logger.error.mock.calls[0])
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to spawn worker for "alpha"'))

    mkdirSync(missingDir)
    await jest.advanceTimersByTimeAsync(POLL_MS)
    expect(children.map(({ queueName }) => queueName)).toEqual(['alpha', 'beta'])
    await jest.advanceTimersByTimeAsync(POLL_MS)
    expect(children.map(({ queueName }) => queueName)).toEqual(['alpha', 'beta', 'alpha'])
    expect(handle.getActiveChild('alpha')).toBe(children[2].child)
  })

  POSIX_TEST('resets idle time on activity or probe errors, drains once and wakes on delayed BullMQ work', async () => {
    const queueName = 'events'
    pending.set(queueName, { ready: 1 })
    const handle = start([queueName], { runtimeEnv: IDLE_ENV, strategy: 'async' })
    await jest.advanceTimersByTimeAsync(0)
    const first = children[0]
    await eventually(() => first.boot)

    for (const status of [{ ready: 1 }, { active: 1 }, { delayedFuture: 1 }, { error: true }]) {
      pending.delete(queueName)
      await jest.advanceTimersByTimeAsync(POLL_MS * 2)
      pending.set(queueName, status)
      await jest.advanceTimersByTimeAsync(POLL_MS)
      expect(first.child.killed).toBe(false)
      await jest.advanceTimersByTimeAsync(POLL_MS * 2)
      expect(handle.getActiveChild(queueName)).toBe(first.child)
    }
    pending.delete(queueName)
    await jest.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(first.child.killed).toBe(false)
    await jest.advanceTimersByTimeAsync(POLL_MS)
    await eventually(() => first.drains || undefined)

    pending.set(queueName, { delayedFuture: 1 })
    await jest.advanceTimersByTimeAsync(POLL_MS * 4)
    expect(children).toHaveLength(1)
    first.child.send('exit')
    await eventually(() => handle.getActiveChild(queueName) === undefined || undefined)
    expect(children).toHaveLength(1)
    await jest.advanceTimersByTimeAsync(POLL_MS)
    const second = children[1]
    await eventually(() => second.boot)
    expect(handle.getActiveChild(queueName)).toBe(second.child)

    pending.delete(queueName)
    await jest.advanceTimersByTimeAsync(POLL_MS * 3)
    await eventually(() => second.drains || undefined)
    let closed = false
    const closing = Promise.all([handle.close(), handle.close(), handle.done]).then(() => { closed = true })
    await jest.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(closed).toBe(false)
    expect(second.drains).toBe(1)
    second.child.send('exit')
    await closing
    expect(handle.getActiveChild(queueName)).toBeUndefined()
  })

  it('keeps a local delayed-only queue cold until the file probe reports ready', async () => {
    pending.set('local', { delayedFuture: 1 })
    start(['local'], { runtimeEnv: IDLE_ENV, strategy: 'local' })
    await jest.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(children).toHaveLength(0)
    pending.set('local', { ready: 1 })
    await jest.advanceTimersByTimeAsync(POLL_MS)
    expect((await eventually(() => children[0]?.boot)).args).toEqual(['queue', 'worker', 'local'])
  })

  it('discards demand that returns after shutdown begins', async () => {
    let finishProbe: () => void = () => undefined
    const handle = start(['late'], {
      runtimeEnv: { ...IDLE_ENV, ...BURST_ENV },
      probeFn: (queueName, strategy) => new Promise((resolve) => {
        finishProbe = () => resolve({ queueName, strategy, ready: 1, active: 0, delayedFuture: 0, error: false })
      }),
    })
    await handle.close()
    finishProbe()
    await jest.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(children).toHaveLength(0)
  })

  it('keeps the scheduler-driven shared worker and its inherited environment', async () => {
    const shouldStartSharedWorker = jest.fn(async () => true)
    const handle = start(['one', 'two'], {
      spawnMode: 'shared',
      sharedWorkerArgs: ['--with-scheduler'],
      shouldStartSharedWorker,
      runtimeEnv: { ...IDLE_ENV, ...BURST_ENV, ...HEAP_ENV, NODE_OPTIONS: '--trace-warnings' },
    })
    await jest.advanceTimersByTimeAsync(POLL_MS * 5)
    expect(children).toHaveLength(1)
    expect((await eventually(() => children[0].boot)).args).toEqual(['queue', 'worker', '--all', '--with-scheduler'])
    expect(children[0].boot?.nodeOptions).toBe('--trace-warnings')
    expect(handle.getActiveChild('one')).toBe(handle.getActiveChild('two'))
    expect(children[0].child.killed).toBe(false)
    expect(shouldStartSharedWorker).toHaveBeenCalledTimes(1)
  })

  it('caps only the per-queue child heap and preserves quoted preloads', async () => {
    const inherited = '--trace-warnings --require "./fixture preload.cjs" --max_old_space_size_percentage 75 --max-old-space-size=512'
    const runtimeEnv = { ...HEAP_ENV, NODE_OPTIONS: inherited }
    pending.set('heap', { ready: 1 })
    start(['heap'], { runtimeEnv })

    const boot = await eventually(() => children[0]?.boot)
    expect(boot.nodeOptions).toBe('--trace-warnings --require "./fixture preload.cjs" --max-old-space-size=512 --max-old-space-size=96')
    expect(boot.preload).toBe(true)
    expect(boot.heapBytes).toBeLessThan(512 * 1024 ** 2)
    expect(runtimeEnv.NODE_OPTIONS).toBe(inherited)
  })
})
