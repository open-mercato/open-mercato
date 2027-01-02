import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { getTelemetryRuntime } from '../telemetry/runtime'

export type BcryptModule = {
  hash(password: string, cost: number): Promise<string>
  compare(password: string, storedHash: string): Promise<boolean>
}

export type BcryptWorkerRequest =
  | { id: number; op: 'hash'; password: string; cost: number }
  | { id: number; op: 'compare'; password: string; hash: string }

export type BcryptWorkerResponse =
  | { id: number; ok: true; result: string | boolean }
  | { id: number; ok: false; message: string }

export type BcryptWorkerInstance = {
  on(event: 'message', listener: (message: BcryptWorkerResponse) => void): BcryptWorkerInstance
  on(event: 'error', listener: (error: Error) => void): BcryptWorkerInstance
  on(event: 'exit', listener: (code: number) => void): BcryptWorkerInstance
  postMessage(value: BcryptWorkerRequest): void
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
  /** Safety timeout in milliseconds for a single bcrypt worker operation. Defaults to 30_000. */
  operationTimeoutMs?: number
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

export const BCRYPT_MIN_COST = 4
export const BCRYPT_MAX_COST = 31

export const BCRYPT_WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 64,
  maxYoungGenerationSizeMb: 16,
  stackSizeMb: 4,
})

const DEFAULT_MAX_IDLE_WORKERS = 16
const DEFAULT_IDLE_TIMEOUT_MS = 30_000
const DEFAULT_OPERATION_TIMEOUT_MS = 30_000

const WORKER_SAFE_VALUE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader'])
const WORKER_SAFE_EQUALS_FLAGS = new Set(['--require', '--import', '--loader', '--experimental-loader'])

type WorkerTelemetryCode =
  | 'shared.bcrypt_worker_failed'
  | 'shared.bcrypt_worker_terminate_failed'
  | 'shared.bcrypt_worker_timeout'

function reportWorkerError(
  code: WorkerTelemetryCode,
  message: string,
  attributes: Record<string, string | number | boolean>,
): void {
  try {
    getTelemetryRuntime()?.reportError(new Error(message), {
      module: 'shared',
      code,
      attributes,
    })
  } catch {
    // Telemetry reporting must never break password verification or worker cleanup.
  }
}

function extractSafeErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const candidate = (error as { code?: unknown }).code
  return typeof candidate === 'string' && /^[A-Z0-9_]+$/u.test(candidate) ? candidate : undefined
}

/**
 * Builds a worker-safe `execArgv` list. Passing raw `process.execArgv` to `new Worker`
 * fails synchronously with `ERR_WORKER_INVALID_EXEC_ARGV` whenever the parent process
 * carries process-only flags such as `--max-old-space-size`, and fails under
 * `NODE_OPTIONS=--input-type=module`. Only allowlisted module-loader flags are carried
 * over, followed by `--input-type=commonjs` for the inline CJS worker script.
 */
export function buildBcryptWorkerExecArgv(parentExecArgv: readonly string[] = process.execArgv): string[] {
  const result: string[] = []
  for (let index = 0; index < parentExecArgv.length; index += 1) {
    const arg = parentExecArgv[index]
    if (WORKER_SAFE_VALUE_FLAGS.has(arg)) {
      const next = parentExecArgv[index + 1]
      if (typeof next === 'string') {
        result.push(arg, next)
        index += 1
      }
      continue
    }
    const separator = arg.indexOf('=')
    if (separator > 0 && WORKER_SAFE_EQUALS_FLAGS.has(arg.slice(0, separator))) {
      result.push(arg)
    }
  }
  result.push('--input-type=commonjs')
  return result
}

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
    execArgv: buildBcryptWorkerExecArgv(process.execArgv),
  })
}

type PendingJob = {
  id: number
  timer: ReturnType<typeof setTimeout> | null
  resolve: (value: string | boolean) => void
  reject: (error: Error) => void
}

type PooledWorker = {
  worker: BcryptWorkerInstance
  idleTimer: ReturnType<typeof setTimeout> | null
  activeJob: PendingJob | null
  destroyed: boolean
}

function clampNonNegativeInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

export function createBcryptWorkerPool(options: BcryptWorkerPoolOptions = {}): BcryptWorkerPool {
  const maxIdleWorkers = clampNonNegativeInt(options.maxIdleWorkers, DEFAULT_MAX_IDLE_WORKERS)
  const idleTimeoutMs = clampNonNegativeInt(options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS)
  const operationTimeoutMs = clampNonNegativeInt(options.operationTimeoutMs, DEFAULT_OPERATION_TIMEOUT_MS)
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

  const clearJobTimer = (job: PendingJob): void => {
    if (job.timer !== null) {
      clearTimeout(job.timer)
      job.timer = null
    }
  }

  const removeFromIdle = (entry: PooledWorker): void => {
    const index = idleWorkers.indexOf(entry)
    if (index >= 0) idleWorkers.splice(index, 1)
  }

  const terminateWorker = (worker: BcryptWorkerInstance): Promise<void> => (
    worker.terminate().then(
      () => undefined,
      (error: unknown) => {
        const errorCode = extractSafeErrorCode(error)
        reportWorkerError(
          'shared.bcrypt_worker_terminate_failed',
          '[internal] Failed to terminate bcrypt worker',
          errorCode ? { errorCode } : {},
        )
      },
    )
  )

  const destroyWorker = (entry: PooledWorker, failure?: Error): void => {
    if (entry.destroyed) return
    entry.destroyed = true
    clearIdleTimer(entry)
    removeFromIdle(entry)
    allWorkers.delete(entry)
    const job = entry.activeJob
    entry.activeJob = null
    if (job) clearJobTimer(job)
    void terminateWorker(entry.worker)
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
      if (message.id !== entry.activeJob.id) return
      const job = entry.activeJob
      entry.activeJob = null
      clearJobTimer(job)
      releaseWorker(entry)
      if (message.ok === true) {
        job.resolve(message.result)
      } else {
        job.reject(new Error('[internal] Bcrypt worker operation failed'))
      }
    })

    worker.on('error', (error) => {
      if (entry.destroyed) return
      const errorCode = extractSafeErrorCode(error)
      reportWorkerError(
        'shared.bcrypt_worker_failed',
        '[internal] Bcrypt worker failed',
        {
          idle: entry.activeJob === null,
          ...(errorCode ? { errorCode } : {}),
        },
      )
      destroyWorker(entry, new Error('[internal] Bcrypt worker failed'))
    })

    worker.on('exit', (code) => {
      if (entry.destroyed) return
      const isIdle = entry.activeJob === null
      if (!isIdle || code !== 0) {
        reportWorkerError(
          'shared.bcrypt_worker_failed',
          '[internal] Bcrypt worker exited unexpectedly',
          { idle: isIdle, exitCode: code },
        )
      }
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

  const run = (
    payload: { op: 'hash'; password: string; cost: number } | { op: 'compare'; password: string; hash: string },
  ): Promise<string | boolean> => (
    new Promise<string | boolean>((resolve, reject) => {
      let entry: PooledWorker
      try {
        entry = acquireWorker()
      } catch (error) {
        const errorCode = extractSafeErrorCode(error)
        reportWorkerError(
          'shared.bcrypt_worker_failed',
          '[internal] Failed to start bcrypt worker',
          { idle: false, ...(errorCode ? { errorCode } : {}) },
        )
        reject(new Error('[internal] Failed to start bcrypt worker'))
        return
      }
      const id = ++nextJobId
      const job: PendingJob = { id, timer: null, resolve, reject }
      if (operationTimeoutMs > 0) {
        job.timer = setTimeout(() => {
          job.timer = null
          if (!entry.destroyed && entry.activeJob === job) {
            reportWorkerError(
              'shared.bcrypt_worker_timeout',
              '[internal] Bcrypt worker operation timed out',
              { op: payload.op, timeoutMs: operationTimeoutMs },
            )
            destroyWorker(entry, new Error('[internal] Bcrypt worker operation timed out'))
          }
        }, operationTimeoutMs)
        job.timer.unref()
      }
      entry.activeJob = job
      try {
        entry.worker.postMessage({ id, ...payload })
      } catch (error) {
        const errorCode = extractSafeErrorCode(error)
        reportWorkerError(
          'shared.bcrypt_worker_failed',
          '[internal] Failed to dispatch bcrypt worker job',
          { idle: false, ...(errorCode ? { errorCode } : {}) },
        )
        destroyWorker(entry, new Error('[internal] Failed to dispatch bcrypt worker job'))
      }
    })
  )

  const hash = async (password: string, cost: number): Promise<string> => {
    if (typeof password !== 'string' || !Number.isInteger(cost) || cost < BCRYPT_MIN_COST || cost > BCRYPT_MAX_COST) {
      throw new Error('[internal] Invalid bcrypt hash arguments')
    }
    const result = await run({ op: 'hash', password, cost })
    if (typeof result !== 'string') {
      throw new Error('[internal] Bcrypt worker returned an invalid hash result')
    }
    return result
  }

  const compare = async (password: string, storedHash: string): Promise<boolean> => {
    if (typeof password !== 'string' || typeof storedHash !== 'string') {
      throw new Error('[internal] Invalid bcrypt compare arguments')
    }
    const result = await run({ op: 'compare', password, hash: storedHash })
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
      if (job) {
        clearJobTimer(job)
        job.reject(new Error('[internal] Bcrypt worker pool disposed'))
      }
      return terminateWorker(entry.worker)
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
