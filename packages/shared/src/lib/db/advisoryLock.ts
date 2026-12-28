import type { EntityManager } from '@mikro-orm/postgresql'
import { calculateBackoffDelayMs } from '../delivery/retry'
import { isTransientLockDbError } from './pg-errors'

/** @internal */
export type AdvisoryLockWaitResult<T> = { done: true; value: T } | { done: false }

export type AdvisoryLockOptions<T> = {
  /** Total waiting budget from the call start. Default 15_000. */
  waitDeadlineMs?: number
  /** @internal Called after each failed attempt, with no connection held; `done: true` short-circuits. */
  onWait?: () => Promise<AdvisoryLockWaitResult<T>>
  /** Per process and key namespace: at most this many lock transactions at once (attempts included).
   *  Waiting for a slot holds no connection and counts against `waitDeadlineMs`. Default: unlimited. */
  maxConcurrentHolders?: number
}

const ADVISORY_LOCK_UNAVAILABLE_BRAND = Symbol.for('@open-mercato/shared:AdvisoryLockUnavailableError')

/**
 * The helper's own work failed with an error `isTransientLockDbError` accepts (kept as `cause`), or
 * the wait ran out. `deadline`: the wait budget ran out (contention or no free holder slot), so `fn`
 * never ran. `transient_db`: the begin or the lock query failed, so `fn` never ran. `commit_unknown`:
 * `fn` returned and the flush or commit after it failed, so its writes may or may not be committed.
 * `reason` is additive-only; branch on it, never on the message.
 */
export type AdvisoryLockUnavailableReason = 'deadline' | 'transient_db' | 'commit_unknown'

const ADVISORY_LOCK_UNAVAILABLE_MESSAGES: Record<AdvisoryLockUnavailableReason, string> = {
  deadline: '[internal] Advisory lock not acquired before the wait deadline',
  transient_db: '[internal] Advisory lock transaction failed with a transient database error',
  commit_unknown: '[internal] Advisory lock transaction failed after its callback returned; the commit outcome is unknown',
}

export class AdvisoryLockUnavailableError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && Reflect.get(value, ADVISORY_LOCK_UNAVAILABLE_BRAND) === true
  }

  readonly reason: AdvisoryLockUnavailableReason
  readonly key: string
  constructor(reason: AdvisoryLockUnavailableReason, key: string, cause?: unknown) {
    super(ADVISORY_LOCK_UNAVAILABLE_MESSAGES[reason], cause === undefined ? undefined : { cause })
    Object.defineProperty(this, ADVISORY_LOCK_UNAVAILABLE_BRAND, { value: true, enumerable: false })
    this.name = 'AdvisoryLockUnavailableError'
    this.reason = reason
    this.key = key
  }
}

const DEFAULT_WAIT_DEADLINE_MS = 15_000
const BACKOFF_ATTEMPT_CAP = 5
const BACKOFF_OPTIONS = { baseDelayMs: 50, maxJitterMs: 25 }
const KEY_NAMESPACE_PATTERN = /^[a-z][a-z0-9_]*$/
const ADVISORY_LOCK_SQL = 'select pg_try_advisory_xact_lock(hashtextextended(?, 0)) as locked'
const BLOCKING_ADVISORY_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?, 0))'

/**
 * `disableContextResolution` keeps the fork off an outer transaction resolved from the
 * async context, `useContext: false` keeps the fork's own transaction from joining one
 * later, `disableTransactions: false` keeps a source EntityManager with transactions disabled
 * from turning the lock into a statement-scoped no-op, and the cloned event manager carries
 * the request's subscribers (tenant field encryption among them) into the lock transaction.
 */
const LOCK_FORK_OPTIONS = {
  disableContextResolution: true,
  clear: true,
  useContext: false,
  disableTransactions: false,
  cloneEventManager: true,
}

/**
 * Holder slots live on `globalThis` so duplicated module instances in one process (dev
 * HMR, standalone server chunks) count against one limit. The map is created once and
 * never replaced; each namespace entry is created on first use and kept.
 */
const GLOBAL_SLOTS_KEY = '__openMercatoAdvisoryLockSlots__'

type SlotWaiter = {
  limit: number
  grant: () => void
}

type NamespaceSlots = {
  held: number
  waiters: SlotWaiter[]
}

type SlotRelease = () => void

type AttemptOutcome<T> = { acquired: true; value: T } | { acquired: false }

const NOT_ACQUIRED: AttemptOutcome<never> = { acquired: false }

const releaseNothing: SlotRelease = () => undefined

function getSlotRegistry(): Map<string, NamespaceSlots> {
  const globals = globalThis as Record<string, unknown>
  const existing = globals[GLOBAL_SLOTS_KEY]
  if (existing instanceof Map) return existing as Map<string, NamespaceSlots>
  const created = new Map<string, NamespaceSlots>()
  globals[GLOBAL_SLOTS_KEY] = created
  return created
}

function getNamespaceSlots(namespace: string): NamespaceSlots {
  const registry = getSlotRegistry()
  const existing = registry.get(namespace)
  if (existing) return existing
  const created: NamespaceSlots = { held: 0, waiters: [] }
  registry.set(namespace, created)
  return created
}

function handOffSlots(slots: NamespaceSlots): void {
  let index = 0
  while (index < slots.waiters.length) {
    const waiter = slots.waiters[index]
    if (slots.held >= waiter.limit) {
      index += 1
      continue
    }
    slots.waiters.splice(index, 1)
    slots.held += 1
    waiter.grant()
  }
}

function createSlotRelease(slots: NamespaceSlots): SlotRelease {
  let released = false
  return () => {
    if (released) return
    released = true
    slots.held -= 1
    handOffSlots(slots)
  }
}

function acquireSlot(namespace: string, limit: number, key: string, deadlineAt: number): Promise<SlotRelease> {
  const slots = getNamespaceSlots(namespace)
  if (slots.held < limit) {
    slots.held += 1
    return Promise.resolve(createSlotRelease(slots))
  }
  const remainingMs = deadlineAt - Date.now()
  if (remainingMs <= 0) return Promise.reject(new AdvisoryLockUnavailableError('deadline', key))
  return new Promise<SlotRelease>((resolve, reject) => {
    const waiter: SlotWaiter = {
      limit,
      grant: () => {
        clearTimeout(deadlineTimer)
        resolve(createSlotRelease(slots))
      },
    }
    const deadlineTimer = setTimeout(() => {
      const position = slots.waiters.indexOf(waiter)
      if (position >= 0) slots.waiters.splice(position, 1)
      reject(new AdvisoryLockUnavailableError('deadline', key))
    }, remainingMs)
    slots.waiters.push(waiter)
  })
}

function parseKeyNamespace(key: unknown): string {
  const separator = typeof key === 'string' ? key.indexOf(':') : -1
  if (typeof key === 'string' && separator > 0 && separator < key.length - 1) {
    const namespace = key.slice(0, separator)
    if (KEY_NAMESPACE_PATTERN.test(namespace)) return namespace
  }
  throw new TypeError('[internal] Advisory lock key must be "<namespace>:<parts>" with a namespace matching ^[a-z][a-z0-9_]*$')
}

function assertInTransaction(txEm: EntityManager): void {
  if (txEm.isInTransaction()) return
  throw new Error('[internal] Advisory transaction lock requires an EntityManager inside a transaction')
}

function resolveWaitDeadlineMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_WAIT_DEADLINE_MS
  if (Number.isFinite(value) && value >= 0) return value
  throw new TypeError('[internal] Advisory lock waitDeadlineMs must be a finite number of at least 0')
}

function resolveMaxConcurrentHolders(value: number | undefined): number | null {
  if (value === undefined) return null
  if (Number.isInteger(value) && value > 0) return value
  throw new TypeError('[internal] Advisory lock maxConcurrentHolders must be a positive integer')
}

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs))
}

async function attemptLock<T>(
  lockEm: EntityManager,
  key: string,
  fn: (txEm: EntityManager) => Promise<T>,
): Promise<AttemptOutcome<T>> {
  const callback: { thrown: boolean; returned: boolean; error: unknown } = { thrown: false, returned: false, error: undefined }
  try {
    return await lockEm.transactional(async (txEm): Promise<AttemptOutcome<T>> => {
      const rows = await txEm.execute<Array<{ locked: boolean }>>(ADVISORY_LOCK_SQL, [key])
      if (rows[0]?.locked !== true) return NOT_ACQUIRED
      try {
        const value = await fn(txEm)
        callback.returned = true
        return { acquired: true, value }
      } catch (error) {
        callback.thrown = true
        callback.error = error
        throw error
      }
    })
  } catch (error) {
    if (callback.thrown) throw callback.error
    if (isTransientLockDbError(error)) {
      throw new AdvisoryLockUnavailableError(callback.returned ? 'commit_unknown' : 'transient_db', key, error)
    }
    throw error
  }
}

/**
 * Runs `fn` in one transaction that holds `pg_try_advisory_xact_lock(hashtextextended(key, 0))`.
 * - `key` is `<namespace>:<parts>` with namespace `^[a-z][a-z0-9_]*$`; anything else throws `TypeError`.
 * - `waitDeadlineMs` must be a finite number ≥ 0 and `maxConcurrentHolders` a positive integer;
 *   anything else throws `TypeError` before any connection is taken.
 * - Pass the request (container) EntityManager. The helper forks it with
 *   `{ disableContextResolution: true, clear: true, useContext: false, disableTransactions: false, cloneEventManager: true }`,
 *   so the lock transaction never nests in a caller's transaction and commits on its own.
 * - `fn` MUST do all DB I/O on `txEm`, MUST flush its own writes, MUST be bounded (≤ one external
 *   call), MUST NOT call `transactional` again (it only opens a savepoint in the lock transaction) and
 *   MUST NOT fork or use `getConnection().execute` (another pooled connection, outside the lock).
 * - `txEm` carries the request EntityManager's subscribers (cloned event manager).
 * - A failed attempt ends its empty transaction, so waiters hold no connection between attempts.
 *   They back off 50 ms doubling up to 800 ms (plus up to 24 ms jitter), never past
 *   `waitDeadlineMs` measured from the call start, then retry.
 * - With `maxConcurrentHolders`, each attempt first takes a per-process slot for the key
 *   namespace and gives it back when the attempt fails or the lock transaction settles.
 * - Errors from the helper's own begin, lock query and commit that `isTransientLockDbError` accepts,
 *   and the deadline, throw `AdvisoryLockUnavailableError` (its `reason` says whether `fn` ran); any
 *   other error from them, and every error thrown by `fn`, propagates unchanged (a throw from `fn`
 *   rolls back).
 */
export async function withAdvisoryXactLock<T>(
  em: EntityManager,
  key: string,
  fn: (txEm: EntityManager) => Promise<T>,
  options: AdvisoryLockOptions<T> = {},
): Promise<T> {
  const namespace = parseKeyNamespace(key)
  const waitDeadlineMs = resolveWaitDeadlineMs(options.waitDeadlineMs)
  const maxConcurrentHolders = resolveMaxConcurrentHolders(options.maxConcurrentHolders)
  const deadlineAt = Date.now() + waitDeadlineMs
  const lockEm = em.fork(LOCK_FORK_OPTIONS)
  for (let attempt = 1; ; attempt += 1) {
    const releaseSlot = maxConcurrentHolders === null
      ? releaseNothing
      : await acquireSlot(namespace, maxConcurrentHolders, key, deadlineAt)
    let outcome: AttemptOutcome<T>
    try {
      outcome = await attemptLock(lockEm, key, fn)
    } finally {
      releaseSlot()
    }
    if (outcome.acquired) return outcome.value
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) throw new AdvisoryLockUnavailableError('deadline', key)
    await sleep(Math.min(calculateBackoffDelayMs(Math.min(attempt, BACKOFF_ATTEMPT_CAP), BACKOFF_OPTIONS), remainingMs))
    if (options.onWait) {
      const waitResult = await options.onWait()
      if (waitResult.done) return waitResult.value
    }
    if (Date.now() >= deadlineAt) throw new AdvisoryLockUnavailableError('deadline', key)
  }
}

/**
 * Takes `pg_advisory_xact_lock(hashtextextended(key, 0))` inside the caller's transaction and blocks
 * until it is held; PostgreSQL releases it when that transaction commits or rolls back.
 * - Same key format and hash as `withAdvisoryXactLock`, so both lock the same key space.
 * - `txEm` MUST already be in a transaction (`em.transactional`, a command handler, `withAtomicFlush`, or
 *   the `txEm` given to `withAdvisoryXactLock`'s `fn`); otherwise it throws before any query, because a
 *   statement-scoped lock protects nothing.
 * - The wait has no deadline of its own; it is bounded only by the session's `lock_timeout` or
 *   `statement_timeout`. Database errors propagate unchanged.
 */
export async function acquireAdvisoryXactLock(txEm: EntityManager, key: string): Promise<void> {
  parseKeyNamespace(key)
  assertInTransaction(txEm)
  await txEm.execute(BLOCKING_ADVISORY_LOCK_SQL, [key])
}

/**
 * Non-blocking variant of `acquireAdvisoryXactLock`: takes `pg_try_advisory_xact_lock(hashtextextended(key, 0))`
 * inside the caller's transaction and returns `true` when held, `false` when another transaction holds it.
 * Same key validation and transaction requirement; database errors propagate unchanged.
 */
export async function tryAcquireAdvisoryXactLock(txEm: EntityManager, key: string): Promise<boolean> {
  parseKeyNamespace(key)
  assertInTransaction(txEm)
  const rows = await txEm.execute<Array<{ locked: boolean }>>(ADVISORY_LOCK_SQL, [key])
  return rows[0]?.locked === true
}
