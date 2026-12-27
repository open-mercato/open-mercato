/** @jest-environment node */
import { execFileSync } from 'node:child_process'
import { hash as bcryptHash } from 'bcryptjs'
import { registerTelemetryRuntime, resetTelemetryRuntime } from '../../telemetry/runtime'
import {
  BCRYPT_WORKER_RESOURCE_LIMITS,
  buildBcryptWorkerExecArgv,
  createBcryptWorkerPool,
  type BcryptWorkerInstance,
  type BcryptWorkerRequest,
  type BcryptWorkerResponse,
} from '../bcryptWorker'

class FakeBcryptWorker implements BcryptWorkerInstance {
  private readonly listeners = {
    message: [] as Array<(message: BcryptWorkerResponse) => void>,
    error: [] as Array<(error: Error) => void>,
    exit: [] as Array<(code: number) => void>,
  }

  readonly posted: BcryptWorkerRequest[] = []
  readonly ref = jest.fn()
  readonly unref = jest.fn()
  readonly terminate = jest.fn(async () => 0)

  on(event: 'message', listener: (message: BcryptWorkerResponse) => void): this
  on(event: 'error', listener: (error: Error) => void): this
  on(event: 'exit', listener: (code: number) => void): this
  on(
    event: 'message' | 'error' | 'exit',
    listener: ((message: BcryptWorkerResponse) => void) | ((error: Error) => void) | ((code: number) => void),
  ): this {
    if (event === 'message') this.listeners.message.push(listener as (message: BcryptWorkerResponse) => void)
    if (event === 'error') this.listeners.error.push(listener as (error: Error) => void)
    if (event === 'exit') this.listeners.exit.push(listener as (code: number) => void)
    return this
  }

  postMessage(value: BcryptWorkerRequest): void {
    this.posted.push(value)
  }

  emitMessage(message: BcryptWorkerResponse): void {
    for (const listener of this.listeners.message) listener(message)
  }

  emitError(error: Error): void {
    for (const listener of this.listeners.error) listener(error)
  }

  emitExit(code: number): void {
    for (const listener of this.listeners.exit) listener(code)
  }
}

describe('bcryptWorker pool', () => {
  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('declares an explicit bounded memory envelope for worker threads', () => {
    expect(BCRYPT_WORKER_RESOURCE_LIMITS).toEqual({
      maxOldGenerationSizeMb: 64,
      maxYoungGenerationSizeMb: 16,
      stackSizeMb: 4,
    })
  })

  it('strips process-only CLI flags and enforces --input-type=commonjs in worker execArgv', () => {
    expect(buildBcryptWorkerExecArgv([
      '--max-old-space-size=4096',
      '--max-semi-space-size=64',
      '--input-type',
      'module',
      '--input-type=module',
      '--require',
      '/tmp/loader.cjs',
      '--import=/tmp/preload.mjs',
      '-r',
      '/tmp/other.cjs',
    ])).toEqual([
      '--require',
      '/tmp/loader.cjs',
      '--import=/tmp/preload.mjs',
      '-r',
      '/tmp/other.cjs',
      '--input-type=commonjs',
    ])
  })

  it('spawns a real CJS bcrypt worker even when parent runs with --max-old-space-size and NODE_OPTIONS=--input-type=module', () => {
    const parentArgs = ['--max-old-space-size=512', '--input-type=module']
    const workerExecArgv = buildBcryptWorkerExecArgv(parentArgs)
    const script = [
      "import { Worker } from 'node:worker_threads'",
      "const execArgv = JSON.parse(process.env.BCRYPT_TEST_WORKER_EXEC_ARGV ?? '[]')",
      "const worker = new Worker(",
      "  \"const { parentPort } = require('node:worker_threads'); const bcrypt = require('bcryptjs'); const h = bcrypt.hashSync('Secret#1', 4); parentPort.postMessage(bcrypt.compareSync('Secret#1', h))\",",
      "  { eval: true, execArgv },",
      ")",
      "const ok = await new Promise((resolve, reject) => {",
      "  worker.once('message', resolve)",
      "  worker.once('error', reject)",
      "})",
      "await worker.terminate()",
      "if (ok !== true) process.exit(2)",
      "process.stdout.write('WORKER_OK')",
    ].join('\n')
    const output = execFileSync(
      process.execPath,
      [...parentArgs, '-e', script],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_OPTIONS: '--input-type=module',
          BCRYPT_TEST_WORKER_EXEC_ARGV: JSON.stringify(workerExecArgv),
        },
        encoding: 'utf8',
      },
    )
    expect(output).toBe('WORKER_OK')
  })

  it('hashes and verifies $2a$, $2b$, and $2y$ hashes in a real worker thread', async () => {
    const pool = createBcryptWorkerPool({ maxIdleWorkers: 2, idleTimeoutMs: 5_000 })
    try {
      const hashed = await pool.hash('Secret#1', 10)
      expect(hashed).toMatch(/^\$2[aby]\$10\$/)
      await expect(pool.compare('Secret#1', hashed)).resolves.toBe(true)
      await expect(pool.compare('wrong', hashed)).resolves.toBe(false)

      const hash2a = (await bcryptHash('Legacy#2a', 4)).replace(/^\$2b\$/, '$2a$')
      const hash2y = (await bcryptHash('Legacy#2y', 4)).replace(/^\$2b\$/, '$2y$')
      await expect(pool.compare('Legacy#2a', hash2a)).resolves.toBe(true)
      await expect(pool.compare('Legacy#2y', hash2y)).resolves.toBe(true)
      await expect(pool.compare('wrong', hash2y)).resolves.toBe(false)
      // Sequential work reuses the single warm worker.
      expect(pool.size()).toBe(1)
    } finally {
      await pool.dispose()
      expect(pool.size()).toBe(0)
    }
  })

  it('validates cost bounds and argument types before spawning a worker', async () => {
    const workerFactory = jest.fn(() => new FakeBcryptWorker())
    const pool = createBcryptWorkerPool({ workerFactory })
    try {
      for (const badCost of [-1, 0, 3, 32, 99, 10.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(pool.hash('Secret#1', badCost)).rejects.toThrow('[internal] Invalid bcrypt hash arguments')
      }
      await expect(pool.hash(null as unknown as string, 10)).rejects.toThrow('[internal] Invalid bcrypt hash arguments')
      await expect(pool.compare(null as unknown as string, '$2b$10$abc')).rejects.toThrow('[internal] Invalid bcrypt compare arguments')
      await expect(pool.compare('Secret#1', null as unknown as string)).rejects.toThrow('[internal] Invalid bcrypt compare arguments')
      expect(workerFactory).not.toHaveBeenCalled()
    } finally {
      await pool.dispose()
    }
  })

  it('caps pooled idle workers and reaps idle workers after idleTimeoutMs', async () => {
    const workers: FakeBcryptWorker[] = []
    const pool = createBcryptWorkerPool({
      maxIdleWorkers: 1,
      idleTimeoutMs: 25,
      workerFactory: () => {
        const worker = new FakeBcryptWorker()
        workers.push(worker)
        return worker
      },
    })
    try {
      const first = pool.compare('a', 'hash-a')
      const second = pool.compare('b', 'hash-b')
      expect(workers).toHaveLength(2)
      const [w1, w2] = workers
      w1.emitMessage({ id: w1.posted[0].id, ok: true, result: true })
      w2.emitMessage({ id: w2.posted[0].id, ok: true, result: false })
      await expect(first).resolves.toBe(true)
      await expect(second).resolves.toBe(false)

      // w1 stays warm (unref'd); w2 exceeds maxIdleWorkers=1 and is terminated immediately.
      expect(w1.unref).toHaveBeenCalledTimes(1)
      expect(w2.terminate).toHaveBeenCalledTimes(1)
      expect(pool.size()).toBe(1)

      // After idleTimeoutMs, the remaining idle worker is reaped automatically.
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(w1.terminate).toHaveBeenCalledTimes(1)
      expect(pool.size()).toBe(0)
    } finally {
      await pool.dispose()
    }
  })

  it('reports sanitized telemetry for active/idle crashes, unexpected exits, and timeouts without leaking secrets', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, operation) => operation(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    })
    const workers: FakeBcryptWorker[] = []
    const pool = createBcryptWorkerPool({
      maxIdleWorkers: 2,
      idleTimeoutMs: 5_000,
      operationTimeoutMs: 30,
      workerFactory: () => {
        const worker = new FakeBcryptWorker()
        workers.push(worker)
        return worker
      },
    })
    try {
      const failed = pool.compare('SuperSecretPassword!', '$2b$10$storedhashvalue')
      const w1 = workers[0]
      const workerError = Object.assign(new Error('raw error with SuperSecretPassword!'), { code: 'ERR_WORKER_OUT_OF_MEMORY' })
      w1.emitError(workerError)
      await expect(failed).rejects.toThrow('[internal] Bcrypt worker failed')
      expect(pool.size()).toBe(0)

      const exited = pool.hash('AnotherSecret!', 10)
      const w2 = workers[1]
      w2.emitExit(1)
      await expect(exited).rejects.toThrow('[internal] Bcrypt worker exited unexpectedly')
      expect(pool.size()).toBe(0)

      const timedOut = pool.compare('SlowSecret!', '$2b$10$storedhashvalue')
      await expect(timedOut).rejects.toThrow('[internal] Bcrypt worker operation timed out')
      expect(pool.size()).toBe(0)

      const recovered = pool.compare('ok', 'hash')
      const w4 = workers[3]
      w4.emitMessage({ id: w4.posted[0].id, ok: true, result: true })
      await expect(recovered).resolves.toBe(true)
      expect(pool.size()).toBe(1)

      // Idle non-zero exit is reported and worker is dropped cleanly.
      w4.emitExit(137)
      expect(pool.size()).toBe(0)

      const serialized = JSON.stringify(reportError.mock.calls)
      expect(serialized).not.toContain('SuperSecretPassword!')
      expect(serialized).not.toContain('AnotherSecret!')
      expect(serialized).not.toContain('SlowSecret!')
      expect(reportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          module: 'shared',
          code: 'shared.bcrypt_worker_failed',
          attributes: { idle: false, errorCode: 'ERR_WORKER_OUT_OF_MEMORY' },
        }),
      )
      expect(reportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          module: 'shared',
          code: 'shared.bcrypt_worker_timeout',
          attributes: { op: 'compare', timeoutMs: 30 },
        }),
      )
      expect(reportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          module: 'shared',
          code: 'shared.bcrypt_worker_failed',
          attributes: { idle: true, exitCode: 137 },
        }),
      )
    } finally {
      await pool.dispose()
    }
  })

  it('ignores clean idle worker exits and rejects in-flight work on dispose', async () => {
    const workers: FakeBcryptWorker[] = []
    const pool = createBcryptWorkerPool({
      maxIdleWorkers: 2,
      idleTimeoutMs: 5_000,
      workerFactory: () => {
        const worker = new FakeBcryptWorker()
        workers.push(worker)
        return worker
      },
    })

    const first = pool.compare('a', 'hash')
    const w1 = workers[0]
    w1.emitMessage({ id: w1.posted[0].id, ok: true, result: false })
    await expect(first).resolves.toBe(false)
    expect(pool.size()).toBe(1)

    w1.emitExit(0)
    expect(pool.size()).toBe(0)

    const inFlight = pool.compare('b', 'hash')
    expect(workers).toHaveLength(2)
    await pool.dispose()
    await expect(inFlight).rejects.toThrow('[internal] Bcrypt worker pool disposed')
    expect(pool.size()).toBe(0)
  })

  it('handles worker reply failures, non-duplicate error+exit reporting, sync dispatch throws, terminate failures, and NaN options', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, operation) => operation(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    })

    // Sync workerFactory throw
    const failingFactoryPool = createBcryptWorkerPool({
      maxIdleWorkers: Number.NaN,
      idleTimeoutMs: Number.NaN,
      operationTimeoutMs: Number.NaN,
      workerFactory: () => {
        throw Object.assign(new Error('spawn blocked'), { code: 'ERR_WORKER_INIT_FAILED' })
      },
    })
    await expect(failingFactoryPool.compare('pw', 'hash')).rejects.toThrow('[internal] Failed to start bcrypt worker')

    // Worker message.ok=false keeps worker reusable, error+exit reports once, postMessage throw destroys & reports, terminate failure reports
    const workers: FakeBcryptWorker[] = []
    const pool = createBcryptWorkerPool({
      maxIdleWorkers: 2,
      idleTimeoutMs: 5_000,
      workerFactory: () => {
        const worker = new FakeBcryptWorker()
        workers.push(worker)
        return worker
      },
    })
    try {
      const opFailed = pool.compare('pw', 'hash')
      const w1 = workers[0]
      w1.emitMessage({ id: w1.posted[0].id, ok: false, message: '[internal] Bcrypt worker operation failed' })
      await expect(opFailed).rejects.toThrow('[internal] Bcrypt worker operation failed')
      expect(pool.size()).toBe(1)

      // Trigger error then exit on same worker; terminate rejects -> reportError once for error + once for terminate (no duplicate exit report).
      reportError.mockClear()
      w1.terminate.mockRejectedValueOnce(Object.assign(new Error('term fail'), { code: 'ERR_TERMINATE' }))
      const crashed = pool.compare('pw', 'hash')
      w1.emitError(Object.assign(new Error('crash'), { code: 'ERR_CRASH' }))
      w1.emitExit(1)
      await expect(crashed).rejects.toThrow('[internal] Bcrypt worker failed')
      await new Promise((resolve) => setImmediate(resolve))
      const failedCalls = reportError.mock.calls.filter(([, ctx]) => (ctx as { code: string }).code === 'shared.bcrypt_worker_failed')
      const termCalls = reportError.mock.calls.filter(([, ctx]) => (ctx as { code: string }).code === 'shared.bcrypt_worker_terminate_failed')
      expect(failedCalls).toHaveLength(1)
      expect(termCalls).toHaveLength(1)

      // postMessage synchronous throw
      const pool2 = createBcryptWorkerPool({
        workerFactory: () => {
          const worker = new FakeBcryptWorker()
          jest.spyOn(worker, 'postMessage').mockImplementation(() => {
            throw Object.assign(new Error('post fail'), { code: 'ERR_POST' })
          })
          return worker
        },
      })
      await expect(pool2.compare('pw', 'hash')).rejects.toThrow('[internal] Failed to dispatch bcrypt worker job')
      expect(pool2.size()).toBe(0)
    } finally {
      await pool.dispose()
    }
  })
})
