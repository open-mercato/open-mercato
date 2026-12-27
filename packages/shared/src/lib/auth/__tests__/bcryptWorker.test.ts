/** @jest-environment node */
import { hash as bcryptHash } from 'bcryptjs'
import {
  BCRYPT_WORKER_RESOURCE_LIMITS,
  createBcryptWorkerPool,
  type BcryptWorkerInstance,
} from '../bcryptWorker'

class FakeBcryptWorker implements BcryptWorkerInstance {
  private readonly listeners = {
    message: [] as Array<(message: unknown) => void>,
    error: [] as Array<(error: Error) => void>,
    exit: [] as Array<(code: number) => void>,
  }

  readonly posted: unknown[] = []
  readonly ref = jest.fn()
  readonly unref = jest.fn()
  readonly terminate = jest.fn(async () => 0)

  on(event: 'message', listener: (message: unknown) => void): this
  on(event: 'error', listener: (error: Error) => void): this
  on(event: 'exit', listener: (code: number) => void): this
  on(
    event: 'message' | 'error' | 'exit',
    listener: ((message: unknown) => void) | ((error: Error) => void) | ((code: number) => void),
  ): this {
    if (event === 'message') this.listeners.message.push(listener as (message: unknown) => void)
    if (event === 'error') this.listeners.error.push(listener as (error: Error) => void)
    if (event === 'exit') this.listeners.exit.push(listener as (code: number) => void)
    return this
  }

  postMessage(value: unknown): void {
    this.posted.push(value)
  }

  emitMessage(message: unknown): void {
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
  it('declares an explicit bounded memory envelope for worker threads', () => {
    expect(BCRYPT_WORKER_RESOURCE_LIMITS).toEqual({
      maxOldGenerationSizeMb: 64,
      maxYoungGenerationSizeMb: 16,
      stackSizeMb: 4,
    })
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
      const msg1 = w1.posted[0] as { id: number }
      const msg2 = w2.posted[0] as { id: number }
      w1.emitMessage({ id: msg1.id, ok: true, result: true })
      w2.emitMessage({ id: msg2.id, ok: true, result: false })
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

  it('recovers cleanly after a worker error or unexpected exit without leaking secrets', async () => {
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
      const failed = pool.compare('SuperSecretPassword!', '$2b$10$storedhashvalue')
      const w1 = workers[0]
      w1.emitError(new Error('raw error with SuperSecretPassword!'))
      await expect(failed).rejects.toThrow('[internal] Bcrypt worker failed')
      expect(pool.size()).toBe(0)

      const exited = pool.hash('AnotherSecret!', 10)
      const w2 = workers[1]
      w2.emitExit(1)
      await expect(exited).rejects.toThrow('[internal] Bcrypt worker exited unexpectedly')
      expect(pool.size()).toBe(0)

      const recovered = pool.compare('ok', 'hash')
      const w3 = workers[2]
      const msg3 = w3.posted[0] as { id: number }
      w3.emitMessage({ id: msg3.id, ok: true, result: true })
      await expect(recovered).resolves.toBe(true)
      expect(pool.size()).toBe(1)
    } finally {
      await pool.dispose()
    }
  })

  it('ignores idle worker exits without crashing and rejects in-flight work on dispose', async () => {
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
    w1.emitMessage({ id: (w1.posted[0] as { id: number }).id, ok: true, result: false })
    await expect(first).resolves.toBe(false)
    expect(pool.size()).toBe(1)

    // Idle worker dies unexpectedly; pool drops it cleanly.
    w1.emitExit(0)
    expect(pool.size()).toBe(0)

    const inFlight = pool.compare('b', 'hash')
    expect(workers).toHaveLength(2)
    await pool.dispose()
    await expect(inFlight).rejects.toThrow('[internal] Bcrypt worker pool disposed')
    expect(pool.size()).toBe(0)
  })
})
