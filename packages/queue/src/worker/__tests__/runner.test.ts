import { createQueue } from '../../factory'
import { closeQueueProviders, isExternalQueueSelected, startExternalQueueWorker } from '../../driver-runtime'
import type { Queue } from '../../types'
import { registerWorkerShutdownHook, runWorker } from '../runner'
import { registerWorkerGate, unregisterWorkerGate } from '@open-mercato/shared/lib/runtime/worker-gate'
import {
  registerDeferredShutdownHook,
  resetDeferredShutdownForTests,
} from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import {
  registerTelemetryRuntime,
  registerWorkerTelemetryStarter,
  resetTelemetryObserversForTests,
  resetTelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'

jest.mock('../../factory', () => ({
  createQueue: jest.fn(),
  resolveQueueStrategy: () => process.env.QUEUE_STRATEGY === 'async' ? 'async' : 'local',
}))

jest.mock('../../driver-runtime', () => ({
  closeQueueProviders: jest.fn(async () => undefined),
  isExternalQueueSelected: jest.fn(() => false),
  startExternalQueueWorker: jest.fn(),
}))

function buildFakeQueue(name: string): Queue<unknown> {
  return {
    name,
    strategy: 'local',
    enqueue: jest.fn(async () => 'job-id'),
    process: jest.fn(async () => ({ processed: -1, failed: -1, lastJobId: undefined })),
    clear: jest.fn(async () => ({ removed: 0 })),
    close: jest.fn(async () => {}),
    getJobCounts: jest.fn(async () => ({ waiting: 0, active: 0, completed: 0, failed: 0 })),
  }
}

describe('runWorker', () => {
  const createQueueMock = createQueue as jest.MockedFunction<typeof createQueue>

  afterEach(() => {
    jest.clearAllMocks()
    resetDeferredShutdownForTests()
    resetTelemetryObserversForTests()
    resetTelemetryRuntime()
  })

  it('registers SIGINT/SIGTERM shutdown handlers only once and closes all queues', async () => {
    const queueA = buildFakeQueue('queue-a')
    const queueB = buildFakeQueue('queue-b')
    createQueueMock.mockReturnValueOnce(queueA).mockReturnValueOnce(queueB)

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const shutdownHook = jest.fn(async () => {})
    const initialSigtermListeners = process.listenerCount('SIGTERM')
    const initialSigintListeners = process.listenerCount('SIGINT')

    await runWorker({
      queueName: 'queue-a',
      handler: async () => {},
      background: true,
      gracefulShutdown: true,
    })

    await runWorker({
      queueName: 'queue-b',
      handler: async () => {},
      background: true,
      gracefulShutdown: true,
    })
    registerWorkerShutdownHook(shutdownHook)

    expect(process.listenerCount('SIGTERM')).toBe(initialSigtermListeners + 1)
    expect(process.listenerCount('SIGINT')).toBe(initialSigintListeners + 1)

    const sigtermHandler = process.listeners('SIGTERM')[initialSigtermListeners] as (() => void) | undefined
    sigtermHandler?.()
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(queueA.close).toHaveBeenCalledTimes(1)
    expect(queueB.close).toHaveBeenCalledTimes(1)
    expect(shutdownHook).toHaveBeenCalledTimes(1)
    expect(exitSpy).toHaveBeenCalledWith(0)
    expect(process.listenerCount('SIGTERM')).toBe(initialSigtermListeners)
    expect(process.listenerCount('SIGINT')).toBe(initialSigintListeners)

    exitSpy.mockRestore()
  })

  it('does not register shutdown handlers when gracefulShutdown is disabled', async () => {
    createQueueMock.mockReturnValueOnce(buildFakeQueue('queue-c'))

    const initialSigtermListeners = process.listenerCount('SIGTERM')
    const initialSigintListeners = process.listenerCount('SIGINT')

    await runWorker({
      queueName: 'queue-c',
      handler: async () => {},
      background: true,
      gracefulShutdown: false,
    })

    expect(process.listenerCount('SIGTERM')).toBe(initialSigtermListeners)
    expect(process.listenerCount('SIGINT')).toBe(initialSigintListeners)
  })

  it('parks a job while a worker gate pauses the queue and runs it after resume', async () => {
    const queue = buildFakeQueue('queue-gated')
    createQueueMock.mockReturnValueOnce(queue)
    let paused = true
    const handler = jest.fn(async () => {})
    registerWorkerGate({ id: 'runner-test-gate', shouldPause: (info) => info.queueName === 'queue-gated' && paused })
    try {
      await runWorker({ queueName: 'queue-gated', handler, background: true, gracefulShutdown: false })
      const wrapped = (queue.process as jest.Mock).mock.calls[0][0] as (job: unknown, ctx: unknown) => Promise<void>
      const running = wrapped({ id: 'job-1', payload: {} }, { jobId: 'job-1' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(handler).not.toHaveBeenCalled()
      paused = false
      await running
      expect(handler).toHaveBeenCalledTimes(1)
    } finally {
      unregisterWorkerGate('runner-test-gate')
    }
  })

  it('announces the runner before process() resolves so a parked first batch still heartbeats', async () => {
    const queue = buildFakeQueue('queue-blocked')
    let releaseProcess: () => void = () => {}
    ;(queue.process as jest.Mock).mockImplementation(
      () => new Promise((resolve) => {
        releaseProcess = () => resolve({ processed: -1, failed: -1, lastJobId: undefined })
      }),
    )
    createQueueMock.mockReturnValueOnce(queue)
    const onRunnerStarted = jest.fn()
    registerWorkerGate({ id: 'runner-start-gate', shouldPause: () => false, onRunnerStarted })
    try {
      const running = runWorker({ queueName: 'queue-blocked', handler: async () => {}, background: true, gracefulShutdown: false })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(onRunnerStarted).toHaveBeenCalledWith({ kind: 'worker', queueName: 'queue-blocked' })
      releaseProcess()
      await running
    } finally {
      unregisterWorkerGate('runner-start-gate')
    }
  })
  it('reports a broker consumer that stops without being closed to the worker supervisor', async () => {
    const stopped = Promise.withResolvers<void>()
    const close = jest.fn(async () => undefined)
    jest.mocked(isExternalQueueSelected).mockReturnValueOnce(true)
    jest.mocked(startExternalQueueWorker).mockResolvedValueOnce({ close, stopped: stopped.promise })
    const onUnexpectedStop = jest.fn()

    await runWorker({
      queueName: 'external',
      handler: jest.fn(),
      background: true,
      gracefulShutdown: false,
      onUnexpectedStop,
    })
    stopped.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(onUnexpectedStop).toHaveBeenCalledWith(expect.objectContaining({ code: 'unavailable' }))
    expect(createQueueMock).not.toHaveBeenCalled()
  })

  it('fails a foreground worker and closes the driver after an unexpected disconnect', async () => {
    const close = jest.fn(async () => undefined)
    jest.mocked(isExternalQueueSelected).mockReturnValueOnce(true)
    jest.mocked(startExternalQueueWorker).mockResolvedValueOnce({ close, stopped: Promise.resolve() })

    await expect(runWorker({ queueName: 'external', handler: jest.fn(), gracefulShutdown: false }))
      .rejects.toMatchObject({ code: 'unavailable' })
    expect(close).toHaveBeenCalledTimes(1)
    expect(closeQueueProviders).toHaveBeenCalledTimes(1)
  })

  it('runs deferred shutdown hooks only after in-flight jobs drain on SIGTERM (#12336)', async () => {
    const order: string[] = []
    const jobDrain = Promise.withResolvers<void>()
    const queue = buildFakeQueue('queue-drain')
    ;(queue.close as jest.Mock).mockImplementation(async () => {
      order.push('worker.close:start')
      await jobDrain.promise
      order.push('worker.close:done')
    })
    createQueueMock.mockReturnValueOnce(queue)

    // Pre-registered resource (e.g. initialized before runWorker started)
    const preResourceClose = jest.fn(async () => { order.push('deferred:pre') })
    registerDeferredShutdownHook('test:pre', preResourceClose)

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      order.push(`exit:${code ?? 0}`)
      return undefined as never
    }) as never)

    try {
      const initialSigterm = process.listenerCount('SIGTERM')
      await runWorker({
        queueName: 'queue-drain',
        handler: async () => {},
        background: true,
        gracefulShutdown: true,
      })

      // Resource registered after worker startup
      const postResourceClose = jest.fn(async () => { order.push('deferred:post') })
      registerDeferredShutdownHook('test:post', postResourceClose)

      // Only the worker's own SIGTERM listener should be active (the pre-registered
      // immediate listener was detached when deferred mode activated).
      expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)

      const workerSigterm = process.listeners('SIGTERM')[initialSigterm - 1] as (() => void) | undefined
      workerSigterm?.()
      await new Promise<void>((resolve) => setImmediate(resolve))

      // Neither deferred resource may close before the in-flight worker finishes draining.
      expect(preResourceClose).not.toHaveBeenCalled()
      expect(postResourceClose).not.toHaveBeenCalled()

      // A resource lazily created during the drain window also waits for drain completion.
      const duringDrainClose = jest.fn(async () => { order.push('deferred:during-drain') })
      registerDeferredShutdownHook('test:during-drain', duringDrainClose)

      jobDrain.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      await new Promise<void>((resolve) => setImmediate(resolve))

      expect(preResourceClose).toHaveBeenCalledTimes(1)
      expect(postResourceClose).toHaveBeenCalledTimes(1)
      expect(duringDrainClose).toHaveBeenCalledTimes(1)
      expect(order).toEqual([
        'worker.close:start',
        'worker.close:done',
        'deferred:pre',
        'deferred:post',
        'deferred:during-drain',
        'exit:0',
      ])
    } finally {
      exitSpy.mockRestore()
    }
  })

  it('bounds worker shutdown when a deferred hook with deadlineMs never settles', async () => {
    const order: string[] = []
    const queue = buildFakeQueue('queue-bounded-shutdown')
    createQueueMock.mockReturnValueOnce(queue)

    const reportError = jest.fn(() => { order.push('telemetry:timeout') })
    const telemetryShutdown = jest.fn(async () => { order.push('telemetry:shutdown') })
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: telemetryShutdown,
    })

    const exited = Promise.withResolvers<number>()
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      const resolvedCode = code ?? 0
      order.push(`exit:${resolvedCode}`)
      exited.resolve(resolvedCode)
      return undefined as never
    }) as never)

    try {
      const initialSigterm = process.listenerCount('SIGTERM')
      await runWorker({
        queueName: 'queue-bounded-shutdown',
        handler: async () => {},
        background: true,
        gracefulShutdown: true,
      })

      const siblingHook = jest.fn(async () => { order.push('deferred:sibling') })
      registerDeferredShutdownHook('test:hung', () => new Promise<void>(() => {}), { deadlineMs: 30 })
      registerDeferredShutdownHook('test:sibling', siblingHook)

      const workerSigterm = process.listeners('SIGTERM')[initialSigterm] as (() => void) | undefined
      workerSigterm?.()

      const exitCode = await exited.promise

      expect(exitCode).toBe(0)
      expect(siblingHook).toHaveBeenCalledTimes(1)
      expect(reportError).toHaveBeenCalledTimes(1)
      expect(reportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          module: 'runtime',
          code: 'runtime.deferred_shutdown_timeout',
          attributes: { hookId: 'test:hung', deadlineMs: 30 },
        }),
      )
      expect(telemetryShutdown).toHaveBeenCalledTimes(1)
      expect(order).toEqual([
        'deferred:sibling',
        'telemetry:timeout',
        'telemetry:shutdown',
        'exit:0',
      ])
    } finally {
      exitSpy.mockRestore()
    }
  })

  it('starts registered worker telemetry observers even when TELEMETRY_BACKEND is unset (APM-only mode) and single-flights concurrent workers', async () => {
    const savedBackend = process.env.TELEMETRY_BACKEND
    delete process.env.TELEMETRY_BACKEND
    const starter = jest.fn(async () => {})
    registerWorkerTelemetryStarter('apm', starter)
    createQueueMock
      .mockReturnValueOnce(buildFakeQueue('queue-apm-1'))
      .mockReturnValueOnce(buildFakeQueue('queue-apm-2'))

    try {
      await Promise.all([
        runWorker({ queueName: 'queue-apm-1', handler: async () => {}, background: true, gracefulShutdown: false }),
        runWorker({ queueName: 'queue-apm-2', handler: async () => {}, background: true, gracefulShutdown: false }),
      ])
      expect(starter).toHaveBeenCalledTimes(1)
      expect(starter).toHaveBeenCalledWith({ role: 'worker' })
    } finally {
      if (savedBackend === undefined) delete process.env.TELEMETRY_BACKEND
      else process.env.TELEMETRY_BACKEND = savedBackend
    }
  })

  it('propagates fatal worker telemetry starter errors and aborts worker startup', async () => {
    const fatal = new Error('apm starter fatal policy error')
    registerWorkerTelemetryStarter('apm', async () => {
      throw fatal
    })

    await expect(
      runWorker({ queueName: 'queue-apm-fatal', handler: async () => {}, background: true, gracefulShutdown: false }),
    ).rejects.toBe(fatal)
    expect(createQueueMock).not.toHaveBeenCalled()
  })
})
