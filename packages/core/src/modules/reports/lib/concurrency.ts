import { readTierConfig, type ExecutionTier, type TierConfig } from './tiers'

/**
 * In-process admission control for `interactive` + `run` report statements:
 * per tenant `OM_REPORTS_TENANT_CONCURRENCY` (4), per user 2 for `interactive`.
 * Excess requests wait up to `OM_REPORTS_BUSY_WAIT_MS` (2 s) for a slot, then
 * fail with `ReportsBusyError` (429 + `Retry-After`). `async` runs are bounded
 * by their queue concurrency instead.
 */
export class ReportsBusyError extends Error {
  readonly code = 'reports_busy' as const
  readonly status = 429
  readonly retryAfterSeconds: number
  constructor(retryAfterSeconds = 2) {
    super('Too many report runs in progress; retry shortly')
    this.retryAfterSeconds = retryAfterSeconds
  }
}

type Waiter = { resolve: () => void; timer: ReturnType<typeof setTimeout> }

export type Semaphore = {
  readonly limit: number
  active(): number
  waiting(): number
  /** Resolves with a release function, or `null` when no slot freed within `waitMs`. */
  acquire(waitMs: number, signal?: AbortSignal): Promise<(() => void) | null>
}

export function createSemaphore(limit: number): Semaphore {
  let active = 0
  const queue: Waiter[] = []
  const makeRelease = () => {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = queue.shift()
      if (next) {
        clearTimeout(next.timer)
        next.resolve()
      } else {
        active -= 1
      }
    }
  }
  return {
    limit,
    active: () => active,
    waiting: () => queue.length,
    acquire(waitMs, signal) {
      if (active < limit) {
        active += 1
        return Promise.resolve(makeRelease())
      }
      if (waitMs <= 0 || signal?.aborted) return Promise.resolve(null)
      return new Promise((resolve) => {
        const waiter: Waiter = {
          resolve: () => {
            signal?.removeEventListener('abort', onAbort)
            resolve(makeRelease())
          },
          timer: setTimeout(() => {
            remove()
            resolve(null)
          }, waitMs),
        }
        const remove = () => {
          const index = queue.indexOf(waiter)
          if (index >= 0) queue.splice(index, 1)
          signal?.removeEventListener('abort', onAbort)
        }
        const onAbort = () => {
          clearTimeout(waiter.timer)
          remove()
          resolve(null)
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        queue.push(waiter)
      })
    },
  }
}

const tenantSemaphores = new Map<string, Semaphore>()
const userSemaphores = new Map<string, Semaphore>()

function semaphoreFor(map: Map<string, Semaphore>, key: string, limit: number): Semaphore {
  const existing = map.get(key)
  if (existing && existing.limit === limit) return existing
  const created = createSemaphore(limit)
  map.set(key, created)
  return created
}

function pruneIdle(map: Map<string, Semaphore>, key: string) {
  const semaphore = map.get(key)
  if (semaphore && semaphore.active() === 0 && semaphore.waiting() === 0) map.delete(key)
}

/**
 * Take a tenant slot (and a user slot for `interactive`). Returns the release
 * function; throws `ReportsBusyError` when the slots stay taken. `async` is a
 * no-op (queue concurrency bounds it).
 */
export async function acquireReportSlot(
  input: { tier: ExecutionTier; tenantId: string; userId?: string | null; signal?: AbortSignal },
  config: TierConfig = readTierConfig(),
): Promise<() => void> {
  if (input.tier === 'async') return () => undefined
  const retryAfter = Math.max(1, Math.ceil(config.busyWaitMs / 1000))
  const started = Date.now()
  const userKey = input.tier === 'interactive' && input.userId ? `${input.tenantId}:${input.userId}` : null
  let releaseUser: (() => void) | null = null
  if (userKey) {
    releaseUser = await semaphoreFor(userSemaphores, userKey, config.userInteractiveConcurrency).acquire(config.busyWaitMs, input.signal)
    if (!releaseUser) {
      pruneIdle(userSemaphores, userKey)
      throw new ReportsBusyError(retryAfter)
    }
  }
  const remaining = Math.max(0, config.busyWaitMs - (Date.now() - started))
  const releaseTenant = await semaphoreFor(tenantSemaphores, input.tenantId, config.tenantConcurrency).acquire(remaining, input.signal)
  if (!releaseTenant) {
    releaseUser?.()
    if (userKey) pruneIdle(userSemaphores, userKey)
    pruneIdle(tenantSemaphores, input.tenantId)
    throw new ReportsBusyError(retryAfter)
  }
  return () => {
    releaseTenant()
    releaseUser?.()
    pruneIdle(tenantSemaphores, input.tenantId)
    if (userKey) pruneIdle(userSemaphores, userKey)
  }
}

/** Test seam: drop every semaphore. */
export function resetReportSlots(): void {
  tenantSemaphores.clear()
  userSemaphores.clear()
}

// ---------------------------------------------------------------------------
// Builder preview sessions: a new preview aborts the previous one
// ---------------------------------------------------------------------------

const previewSessions = new Map<string, AbortController>()

/**
 * Start a preview for `(tenant, user, X-Report-Session)`. The previous
 * preview of the same session is aborted server-side (its statement is
 * cancelled through `pg_cancel_backend`). Call the returned `end` when done.
 */
export function beginPreviewSession(key: string | null): { signal: AbortSignal | undefined; end: () => void } {
  if (!key) return { signal: undefined, end: () => undefined }
  previewSessions.get(key)?.abort()
  const controller = new AbortController()
  previewSessions.set(key, controller)
  return {
    signal: controller.signal,
    end: () => {
      if (previewSessions.get(key) === controller) previewSessions.delete(key)
    },
  }
}

export function previewSessionKey(tenantId: string, userId: string, header: string | null): string | null {
  const session = header?.trim()
  if (!session || session.length > 128) return null
  return `${tenantId}:${userId}:${session}`
}

/** Abort when any input aborts (`AbortSignal.any` without requiring Node 20.3). */
export function combineSignals(...signals: Array<AbortSignal | null | undefined>): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => Boolean(signal))
  if (present.length === 0) return undefined
  if (present.length === 1) return present[0]
  const controller = new AbortController()
  for (const signal of present) {
    if (signal.aborted) {
      controller.abort()
      break
    }
    signal.addEventListener('abort', () => controller.abort(), { once: true })
  }
  return controller.signal
}
