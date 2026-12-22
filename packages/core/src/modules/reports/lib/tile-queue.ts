/**
 * Client-side scheduler for progressive dashboard loading (spec 5 §1): tiles
 * run one request each, at most `limit` (2) in flight per page, visible tiles
 * first. A new generation (parameters / filters changed, Refresh) aborts the
 * requests of the previous one and starts over.
 */

/**
 * Tile requests in flight per page. Matches the server's per-user interactive
 * slots (`OM_REPORTS_USER_INTERACTIVE_CONCURRENCY`, default 2): a third request
 * would only wait for a slot and fail `reports_busy`.
 */
export const TILE_REQUESTS_IN_FLIGHT = 2

/** Retries of a tile answered 429 `reports_busy` before it shows an error. */
export const TILE_BUSY_RETRIES = 4

/**
 * Back-off before retrying a busy tile: the server's `Retry-After` seconds
 * (default 1 s) grown per attempt, with jitter so concurrent viewers do not
 * retry in lockstep, capped at 8 s.
 */
export function tileBusyRetryDelayMs(retryAfter: string | null | undefined, attempt: number, random: () => number = Math.random): number {
  const seconds = Number(retryAfter)
  const base = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000
  const grown = base * Math.pow(1.5, Math.max(0, attempt))
  return Math.round(Math.min(8000, grown) * (0.75 + random() * 0.5))
}

/** Wait `ms`, resolving early (false) when `signal` aborts. */
export function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export type TileQueue = {
  /** Start a new generation for `tileIds`; returns its number. */
  reset: (tileIds: readonly string[]) => number
  /** Mark tiles visible (moves them to the front of the pending queue). */
  setVisible: (tileId: string, visible: boolean) => void
  /** Re-run one tile in the current generation (retry). */
  retry: (tileId: string) => void
  /** Abort everything in flight. */
  dispose: () => void
  /** Snapshot for tests. */
  state: () => { pending: string[]; running: string[]; generation: number }
}

export function createTileQueue(options: {
  limit?: number
  run: (tileId: string, signal: AbortSignal, generation: number) => Promise<void>
}): TileQueue {
  const limit = Math.max(1, options.limit ?? TILE_REQUESTS_IN_FLIGHT)
  const visible = new Set<string>()
  let pending: string[] = []
  const running = new Map<string, AbortController>()
  let generation = 0

  const nextTile = (): string | undefined => {
    const index = pending.findIndex((id) => visible.has(id))
    const pick = index >= 0 ? index : 0
    const [tileId] = pending.splice(pick, 1)
    return tileId
  }

  const pump = () => {
    while (running.size < limit && pending.length) {
      const tileId = nextTile()
      if (!tileId) break
      const controller = new AbortController()
      const current = generation
      running.set(tileId, controller)
      void options
        .run(tileId, controller.signal, current)
        .catch(() => undefined)
        .finally(() => {
          if (running.get(tileId) === controller) running.delete(tileId)
          if (current === generation) pump()
        })
    }
  }

  const abortAll = () => {
    for (const controller of running.values()) controller.abort()
    running.clear()
  }

  return {
    reset(tileIds) {
      generation += 1
      abortAll()
      pending = Array.from(new Set(tileIds))
      pump()
      return generation
    },
    setVisible(tileId, isVisible) {
      if (isVisible) visible.add(tileId)
      else visible.delete(tileId)
    },
    retry(tileId) {
      running.get(tileId)?.abort()
      running.delete(tileId)
      pending = [tileId, ...pending.filter((id) => id !== tileId)]
      pump()
    },
    dispose() {
      generation += 1
      pending = []
      abortAll()
    },
    state: () => ({ pending: [...pending], running: Array.from(running.keys()), generation }),
  }
}
