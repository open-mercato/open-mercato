import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

export type BcryptModule = {
  hash(password: string, cost: number): Promise<string>
  compare(password: string, storedHash: string): Promise<boolean>
}

export type BcryptWorkerInstance = {
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  postMessage(value: unknown): void
  ref(): void
  unref(): void
  terminate(): Promise<number>
}

export type BcryptWorkerModuleRef = {
  modulePath: string | null
  moduleSpecifier: string
  requireFrom: string
}

export type BcryptWorkerFactory = (moduleRef: BcryptWorkerModuleRef) => BcryptWorkerInstance

export type BcryptWorkerPoolOptions = {
  /** Maximum idle workers retained between operations. Defaults to 16. */
  maxIdleWorkers?: number
  /** Idle timeout in milliseconds before a warm worker is terminated. Defaults to 30_000. */
  idleTimeoutMs?: number
  /** Optional worker factory override (primarily for tests). */
  workerFactory?: BcryptWorkerFactory
  /** Optional explicit module path override (primarily for tests). */
  modulePath?: string | null
}

export type BcryptWorkerPool = BcryptModule & {
  /** Terminates every worker owned by this pool and rejects any in-flight operations. */
  dispose(): Promise<void>
  /** Number of live workers currently tracked by this pool (idle + busy). */
  size(): number
}

export const BCRYPT_WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 64,
  maxYoungGenerationSizeMb: 16,
  stackSizeMb: 4,
})

const DEFAULT_MAX_IDLE_WORKERS = 16
const DEFAULT_IDLE_TIMEOUT_MS = 30_000

/**
 * Standalone CommonJS worker script evaluated via `worker_threads` (`eval: true`)
 * so `bcryptjs` executes off the main Node.js event-loop thread across ESM builds,
 * Jest CJS transforms, Next.js/Turbopack server bundles, and Yarn PnP without
 * requiring a separate worker file path on disk.
 *
 * Because this template string is not type-checked by `tsc`, its behavior is pinned
 * by real-worker tests in `__tests__/bcryptWorker.test.ts` and
 * `__tests__/passwordHasher.concurrency.integration.test.ts`.
 */
const BCRYPT_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { createRequire } = require('node:module')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

function loadBcrypt() {
  if (typeof workerData.modulePath === 'string') {
    return require(workerData.modulePath)
  }
  try {
    return createRequire(workerData.requireFrom)(workerData.moduleSpecifier)
  } catch {
    return createRequire(pathToFileURL(path.join(process.cwd(), 'package.json')).href)(workerData.moduleSpecifier)
  }
}

const loaded = loadBcrypt()
const bcrypt = loaded && typeof loaded.compareSync === 'function' ? loaded : loaded && loaded.default
if (!bcrypt || typeof bcrypt.compareSync !== 'function' || typeof bcrypt.hashSync !== 'function') {
  throw new Error('[internal] bcryptjs does not expose hashSync/compareSync')
}

parentPort.on('message', (message) => {
  if (!message || typeof message !== 'object') return
  const { id, op, password, hash, cost } = message
  try {
    if (op === 'hash') {
      const result = bcrypt.hashSync(password, cost)
      parentPort.postMessage({ id, ok: true, result })
    } else if (op === 'compare') {
      const result = bcrypt.compareSync(password, hash)
      parentPort.postMessage({ id, ok: true, result })
    } else {
      parentPort.postMessage({ id, ok: false, message: '[internal] Unknown bcrypt worker operation' })
    }
  } catch {
    parentPort.postMessage({ id, ok: false, message: '[internal] Bcrypt worker operation failed' })
  }
})
`

function resolveRequireFrom(): string {
  const url = typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')
    ? import.meta.url
    : pathToFileURL(join(process.cwd(), 'package.json')).href
  return url
}

let cachedModuleRef: BcryptWorkerModuleRef | null = null

function resolveBcryptModuleReference(): BcryptWorkerModuleRef {
  if (cachedModuleRef) return cachedModuleRef
  const requireFrom = resolveRequireFrom()
  let modulePath: string | null = null
  try {
    // Keep a static lookup so output tracing includes `bcryptjs`, while falling
    // back to runtime resolution inside the unbundled worker if Turbopack rewrites
    // `resolve` to a non-absolute module id.
    const tracedPath: unknown = createRequire(requireFrom).resolve('bcryptjs')
    if (typeof tracedPath === 'string' && isAbsolute(tracedPath)) {
      modulePath = tracedPath
    }
  } catch {
    modulePath = null
  }
  cachedModuleRef = {
    modulePath,
    moduleSpecifier: 'bcryptjs',
    requireFrom,
  }
  return cachedModuleRef
}

function defaultWorkerFactory(moduleRef: BcryptWorkerModuleRef): BcryptWorkerInstance {
  return new Worker(BCRYPT_WORKER_SOURCE, {
    eval: true,
    workerData: moduleRef,
    resourceLimits: BCRYPT_WORKER_RESOURCE_LIMITS,
    // `--input-type=module` applies only to the parent's eval/stdin entry and
    // would misinterpret this CommonJS worker source. Preserve all other flags.
    execArgv: process.execArgv.filter((arg) => !arg.startsWith('--input-type')),
  })
}

type PendingJob<T> = {
  id: number
  resolve: (value: T) => void
  reject: (error: Error) => void
}

type PooledWorker = {
  worker: BcryptWorkerInstance
  idleTimer: ReturnType<typeof setTimeout> | null
  activeJob: PendingJob<unknown> | null
  destroyed: boolean
}

export function createBcryptWorkerPool(options: BcryptWorkerPoolOptions = {}): BcryptWorkerPool {
  const maxIdleWorkers = Math.max(0, Math.floor(options.maxIdleWorkers ?? DEFAULT_MAX_IDLE_WORKERS))
  const idleTimeoutMs = Math.max(0, Math.floor(options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS))
  const workerFactory = options.workerFactory ?? defaultWorkerFactory
  const idleWorkers: PooledWorker[] = []
  const allWorkers = new Set<PooledWorker>()
  let nextJobId = 0

  const clearIdleTimer = (entry: PooledWorker): void => {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
  }

  const removeFromIdle = (entry: PooledWorker): void => {
    const index = idleWorkers.indexOf(entry)
    if (index >= 0) idleWorkers.splice(index, 1)
  }

  const destroyWorker = (entry: PooledWorker, failure?: Error): void => {
    if (entry.destroyed) return
    entry.destroyed = true
    clearIdleTimer(entry)
    removeFromIdle(entry)
    allWorkers.delete(entry)
    const job = entry.activeJob
    entry.activeJob = null
    void entry.worker.terminate().catch(() => undefined)
    if (job) {
      job.reject(failure ?? new Error('[internal] Bcrypt worker exited unexpectedly'))
    }
  }

  const releaseWorker = (entry: PooledWorker): void => {
    if (entry.destroyed) return
    if (idleWorkers.length >= maxIdleWorkers) {
      destroyWorker(entry)
      return
    }
    entry.worker.unref()
    idleWorkers.push(entry)
    if (idleTimeoutMs > 0) {
      entry.idleTimer = setTimeout(() => {
        entry.idleTimer = null
        if (!entry.destroyed && entry.activeJob === null) {
          destroyWorker(entry)
        }
      }, idleTimeoutMs)
      entry.idleTimer.unref()
    }
  }

  const spawnWorker = (): PooledWorker => {
    const moduleRef: BcryptWorkerModuleRef = options.modulePath === undefined
      ? resolveBcryptModuleReference()
      : {
          modulePath: options.modulePath,
          moduleSpecifier: 'bcryptjs',
          requireFrom: resolveRequireFrom(),
        }
    const worker = workerFactory(moduleRef)
    const entry: PooledWorker = {
      worker,
      idleTimer: null,
      activeJob: null,
      destroyed: false,
    }
    allWorkers.add(entry)

    worker.on('message', (message) => {
      if (entry.destroyed || !entry.activeJob || !message || typeof message !== 'object') return
      const record = message as { id?: unknown; ok?: unknown; result?: unknown; message?: unknown }
      if (record.id !== entry.activeJob.id) return
      const job = entry.activeJob
      entry.activeJob = null
      releaseWorker(entry)
      if (record.ok === true) {
        job.resolve(record.result)
      } else {
        job.reject(new Error('[internal] Bcrypt worker operation failed'))
      }
    })

    worker.on('error', () => {
      destroyWorker(entry, new Error('[internal] Bcrypt worker failed'))
    })

    worker.on('exit', () => {
      destroyWorker(entry, new Error('[internal] Bcrypt worker exited unexpectedly'))
    })

    return entry
  }

  const acquireWorker = (): PooledWorker => {
    while (idleWorkers.length > 0) {
      const entry = idleWorkers.pop()!
      clearIdleTimer(entry)
      if (!entry.destroyed) {
        entry.worker.ref()
        return entry
      }
    }
    return spawnWorker()
  }

  const run = <T>(payload: { op: 'hash'; password: string; cost: number } | { op: 'compare'; password: string; hash: string }): Promise<T> => (
    new Promise<T>((resolve, reject) => {
      let entry: PooledWorker
      try {
        entry = acquireWorker()
      } catch (error) {
        reject(error instanceof Error ? error : new Error('[internal] Failed to start bcrypt worker'))
        return
      }
      const id = ++nextJobId
      entry.activeJob = {
        id,
        resolve: resolve as (value: unknown) => void,
        reject,
      }
      try {
        entry.worker.postMessage({ id, ...payload })
      } catch {
        destroyWorker(entry, new Error('[internal] Failed to dispatch bcrypt worker job'))
      }
    })
  )

  const hash = async (password: string, cost: number): Promise<string> => {
    const result = await run<unknown>({ op: 'hash', password, cost })
    if (typeof result !== 'string') {
      throw new Error('[internal] Bcrypt worker returned an invalid hash result')
    }
    return result
  }

  const compare = async (password: string, storedHash: string): Promise<boolean> => {
    const result = await run<unknown>({ op: 'compare', password, hash: storedHash })
    if (typeof result !== 'boolean') {
      throw new Error('[internal] Bcrypt worker returned an invalid compare result')
    }
    return result
  }

  const dispose = async (): Promise<void> => {
    const workers = Array.from(allWorkers)
    idleWorkers.length = 0
    allWorkers.clear()
    await Promise.all(workers.map((entry) => {
      entry.destroyed = true
      clearIdleTimer(entry)
      const job = entry.activeJob
      entry.activeJob = null
      if (job) job.reject(new Error('[internal] Bcrypt worker pool disposed'))
      return entry.worker.terminate().catch(() => undefined)
    }))
  }

  const size = (): number => allWorkers.size

  return { hash, compare, dispose, size }
}

const GLOBAL_POOL_KEY = Symbol.for('@open-mercato/shared.bcryptWorkerPool')

type GlobalBcryptPoolStore = { pool?: BcryptWorkerPool }

function poolStore(): GlobalBcryptPoolStore {
  const globalStore = globalThis as unknown as Record<symbol, GlobalBcryptPoolStore | undefined>
  let current = globalStore[GLOBAL_POOL_KEY]
  if (!current) {
    current = {}
    globalStore[GLOBAL_POOL_KEY] = current
  }
  return current
}

export function getDefaultBcryptWorkerPool(): BcryptWorkerPool {
  const current = poolStore()
  if (!current.pool) current.pool = createBcryptWorkerPool()
  return current.pool
}

export async function disposeDefaultBcryptWorkerPool(): Promise<void> {
  const current = poolStore()
  const pool = current.pool
  current.pool = undefined
  if (pool) await pool.dispose()
}
