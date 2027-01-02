import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  Queue,
  JobHandler,
  LocalQueueOptions,
  ProcessOptions,
  ProcessResult,
  EnqueueOptions,
  QueueJobScope,
  PruneFailedOptions,
  PruneFailedResult,
  QueueProcessingStats,
  InFlightJobSummary,
  RecentJob,
} from '@open-mercato/queue-provider-kit/types'
import {
  DEFAULT_FAILED_JOB_PRUNE_MAX_SCAN,
  DEFAULT_FAILED_JOB_PRUNE_TIME_BUDGET_MS,
  DEFAULT_FAILED_JOB_RETENTION_HOURS,
  FAILED_JOB_SWEEP_INTERVAL_MS,
  isOwnedLocalQuarantineFileName,
  normalizePositiveBound,
  resolveFailedJobRetentionHours,
  resolvePruneFailedRetentionHours,
} from '@open-mercato/queue-provider-kit/failed-retention'
import { computeRetentionCutoffHours } from '@open-mercato/shared/lib/retention/windows'
import { resolveCoalesceKey } from '@open-mercato/queue-provider-kit/coalescing'
import { attachTraceMetadata, runJobInTrace } from '@open-mercato/queue-provider-kit/tracing'
import { attachTenantMetadata, readJobTenant, runWithJobTenant } from '@open-mercato/queue-provider-kit/attribution'
import { parseTimestampMs, recordJobExecution, recordJobExhausted } from '@open-mercato/queue-provider-kit/metrics'
import {
  QueueIntrospectionUnavailableError,
  resolveJobType,
  resolveOffset,
  resolveWindowSize,
} from '@open-mercato/queue-provider-kit/introspection'
import { publishWithTimeout, validateEnqueueOptions } from '@open-mercato/queue-provider-kit/publication'
import { resolveLocalQueueBaseDir } from './base-dir'
import {
  QUEUE_PAYLOAD_OPEN_RETRY_DELAY_MS,
  QueuePayloadOpenError,
  createHostCodec,
  protectedCoalesceKey,
  type StoredQueueJob,
} from '@open-mercato/queue-provider-kit/payload-encryption'

const packageLogger = createLogger('queue')

type LocalState = {
  lastProcessedId?: string
  completedCount?: number
  failedCount?: number
}

/**
 * The enqueue that arrived while its coalescing twin was already running, parked on that twin's
 * record until it finishes. At most one exists per record: a later arrival overwrites it, so the
 * follow-up run always carries the latest payload.
 *
 * It keeps the id minted for the latest enqueue in the active burst, matching BullMQ's stored
 * proto-job. The caller receives the active job's id because that is the outstanding job BullMQ
 * reports for a deduplicated add; the follow-up id is internal until the job is promoted.
 */
type CoalescedNextJob<T> = StoredQueueJob<T> & {
  delayMs?: number
}

type StoredJob<T> = StoredQueueJob<T> & {
  availableAt?: string
  attemptCount?: number
  payloadOpenDeferred?: true
  /** Coalescing key. While a record carries it, further enqueues for that key collapse into it. */
  coalesceKey?: string
  coalesceNext?: CoalescedNextJob<T>
}

/**
 * The consumer's record of which jobs it selected into the current batch and has not yet finalized
 * on disk. Selection captures the payload, so every selected id is leased before the lock opens —
 * including jobs whose handlers have not started yet.
 *
 * The file gives producers, scoped cancellation, and introspection a shared view of the reserved
 * batch. The strategy's single consumer publishes it with an atomic replacement under the queue
 * lock.
 */
type ActiveLease = {
  jobIds: string[]
  since: number
  pid: number
  host: string
}

type QueueFileIdentity = {
  device: number
  inode: number
}

function payloadMatchesScope(payload: unknown, scope: QueueJobScope): boolean {
  if (!payload || typeof payload !== 'object') return false
  const scopedPayload = payload as { tenantId?: unknown; organizationId?: unknown; jobType?: unknown }
  if (scopedPayload.tenantId !== scope.tenantId) return false
  if (scope.organizationId !== undefined) {
    if ((scopedPayload.organizationId ?? null) !== scope.organizationId) return false
  }
  if (scope.jobTypes?.length) {
    return typeof scopedPayload.jobType === 'string' && scope.jobTypes.includes(scopedPayload.jobType)
  }
  return true
}

/** Polling interval while delayed or retrying work remains queued. */
const DEFAULT_POLL_INTERVAL = 1000
/** Idle safety interval for missed filesystem watcher events. */
const DEFAULT_FALLBACK_POLL_INTERVAL = 5000
const DEFAULT_MAX_ATTEMPTS = 3
const RETRY_BACKOFF_BASE_MS = 1000

/**
 * Cross-process lock tuning. A held lock only ever spans local file I/O — job
 * handlers run outside it — so realistic hold times are milliseconds and the
 * stale threshold sits orders of magnitude above them. It exists solely so a
 * process that dies mid-segment cannot wedge the queue forever. A holder that
 * was merely suspended rather than dead can still be reclaimed, which is why
 * every acquisition carries an owner token and releases only its own lock.
 */
/**
 * How long a lease written by a *different host* is believed. On the same host a lease is checked
 * against its owner's pid instead, which is exact and imposes no ceiling on how long a job may run.
 * A file-backed queue shared across hosts is outside this strategy's contract, so this is only a
 * backstop that keeps such a setup from wedging on a lease nobody will ever clear.
 */
const ACTIVE_LEASE_FOREIGN_HOST_STALE_MS = 15 * 60 * 1000

const LOCK_STALE_MS = 15_000
const LOCK_ACQUIRE_TIMEOUT_MS = 30_000
const LOCK_RETRY_MIN_MS = 2
const LOCK_RETRY_MAX_MS = 20
const RENAME_MAX_RETRIES = 5
const RENAME_RETRY_BASE_MS = 10

const fsp = fs.promises

export {
  DEFAULT_FAILED_JOB_RETENTION_HOURS,
  FAILED_JOB_SWEEP_INTERVAL_MS,
}

/**
 * Discovers local queue directory names under the configured local queue base directory
 * (`.mercato/queue` or `QUEUE_BASE_DIR`) so standalone `prune-failed --all` also reaches
 * quiet or retired local queues without starting handlers.
 */
export async function discoverLocalQueueNames(options?: { baseDir?: string }): Promise<string[]> {
  const baseDir = resolveLocalQueueBaseDir(options?.baseDir)
  let entries: fs.Dirent[]
  try {
    entries = await fsp.readdir(baseDir, { withFileTypes: true })
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right))
}

/**
 * Creates a file-based local queue.
 *
 * Jobs are stored in JSON files within a directory structure:
 * - `.mercato/queue/<name>/queue.json` - Array of queued jobs
 * - `.mercato/queue/<name>/state.json` - Processing state (last processed ID)
 * - `.mercato/queue/<name>/active.json` - Which jobs the consumer selected (created on demand)
 *
 * `EnqueueOptions.coalesce` is honoured here, not just by the `async` strategy, so development and
 * integration runs collapse bursts the way production does. A record carrying `coalesceKey` *is* the
 * key — no separate index, because a local job stays stored for its whole life. Coalescing needs one
 * thing that cannot be derived from `queue.json`, namely whether a job is running right now, and
 * `active.json` supplies it across processes.
 *
 * **Limitations:**
 * - Jobs are processed sequentially (concurrency option is for logging/compatibility only)
 * - Not suitable for production: there is no dead-letter store, no throughput
 *   beyond one job at a time, and every operation rewrites the whole queue file
 *
 * Multiple processes MAY share a queue directory, which is the default
 * development topology: the dev worker runs in its own process alongside the
 * Next.js server. What that buys you, and what it does not:
 *
 * - **Safe** — concurrent producers. Every read-modify-write segment takes the
 *   `queue.lock` directory lock and every persist swaps the file in with an
 *   atomic rename, so the file cannot be torn, no enqueue is lost to a
 *   concurrent one, and a reader always observes one complete document.
 *   Writers contend, though, so throughput degrades as processes are added.
 * - **NOT safe** — concurrent consumers. `process()` deliberately runs job
 *   handlers outside the lock, so two worker processes polling the same queue
 *   would both claim the same pending jobs and execute them twice. There is no
 *   per-job lease. Run exactly one worker process per queue; use the `async`
 *   strategy when you need more than one.
 *
 * Failed jobs are retried up to `DEFAULT_MAX_ATTEMPTS` times with exponential backoff.
 * **This strategy keeps no failed-job store**: once attempts are exhausted the job is
 * removed from `queue.json` and only counted in `state.failedCount`, so the payload is
 * lost and the failure survives solely as an error log line. The `async` strategy keeps
 * only a bounded inspection window: `removeOnFail: 1000` retains the most recent 1000
 * failures and removes older ones as later failures arrive. Workflows that require
 * no-loss persistence must write their own durable record before enqueueing, regardless
 * of strategy.
 *
 * `DEFAULT_MAX_ATTEMPTS` is a module constant, not a per-job option — callers cannot
 * request a different attempt count. (`async` likewise hard-codes `attempts: 3`.)
 * See the retry handling in `process()` below.
 *
 * All file I/O is asynchronous (`fs.promises.*`) so queue operations do not
 * block the Node.js event loop. A per-queue promise chain serializes
 * read-modify-write sequences within one instance, and the `queue.lock`
 * directory lock extends that serialization across instances and processes.
 *
 * @template T - The payload type for jobs
 * @param name - Queue name (used for directory naming)
 * @param options - Local queue options
 */
export function createLocalQueue<T = unknown>(
  name: string,
  options?: LocalQueueOptions<T>
): Queue<T> {
  const nodeProcess = (globalThis as typeof globalThis & { process?: NodeJS.Process }).process
  const payloadCodec = createHostCodec<T>(name, 'local')
  // Captured here because `enqueue`'s own `options` parameter shadows this one.
  const coalesceBy = options?.coalesceBy
  const baseDir = resolveLocalQueueBaseDir(options?.baseDir)
  const queueDir = path.join(baseDir, name)
  const queueFile = path.join(queueDir, 'queue.json')
  const stateFile = path.join(queueDir, 'state.json')
  const activeFile = path.join(queueDir, 'active.json')
  const lockDir = path.join(queueDir, 'queue.lock')
  const lockOwnerFile = path.join(lockDir, 'owner')
  const logger = packageLogger.child({ queue: name })

  /**
   * Report a job failure outward, so the log line is not the only record of it.
   * Wrapped: reporting is never worth a poll cycle.
   */
  function reportQueueError(
    error: unknown,
    code: string,
    attributes?: Record<string, string | number | undefined>,
  ): void {
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'queue',
        code,
        attributes: { queue: name, ...attributes },
      })
    } catch (telemetryError) {
      // Reporting is never worth a worker — but a systematically broken bridge
      // must not be silent either, or a worker stops reporting and nothing says so.
      logger.warn('Failed to report a queue error to telemetry', { code, err: telemetryError as Error })
    }
  }
  // Note: concurrency is stored for logging/compatibility but jobs are processed sequentially
  const concurrency = options?.concurrency ?? 1
  const pollInterval = options?.pollInterval ?? DEFAULT_POLL_INTERVAL
  const fallbackPollInterval = Math.max(pollInterval, DEFAULT_FALLBACK_POLL_INTERVAL)

  // Worker state for continuous polling
  let pollingTimer: ReturnType<typeof setInterval> | null = null
  let quarantineSweepTimer: ReturnType<typeof setInterval> | null = null
  let quarantineSweepInFlight = false
  let pendingQuarantineSweep: Promise<void> | null = null
  let closing = false
  let queuedPollTimer: ReturnType<typeof setTimeout> | null = null
  let queueWatcher: fs.FSWatcher | null = null
  let queueWatcherIdentity: QueueFileIdentity | null = null
  let watcherRefreshChain: Promise<void> = Promise.resolve()
  let hasQueuedJobs = false
  let isProcessing = false
  let pollRequested = false
  let activeHandler: JobHandler<T> | null = null
  let localReservedJobIds = new Set<string>()

  // Per-queue mutex. Serializes read-modify-write segments so async fs calls
  // cannot interleave and clobber each other's writes. It only covers this
  // instance, so it also guarantees at most one outstanding `queue.lock`
  // acquisition per instance — the directory lock below is not reentrant.
  let fileOpChain: Promise<unknown> = Promise.resolve()
  function withFileLock<R>(fn: () => Promise<R>): Promise<R> {
    const run = fileOpChain.then(
      () => runExclusively(fn),
      () => runExclusively(fn),
    )
    fileOpChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Runs `fn` while holding the cross-process `queue.lock`, so read-modify-write
   * segments issued by other queue instances — in this process or another one —
   * cannot interleave with it.
   */
  async function runExclusively<R>(fn: () => Promise<R>): Promise<R> {
    await ensureDir()
    const release = await acquireDirectoryLock()
    try {
      await createMissingQueueFiles()
      return await fn()
    } finally {
      await release()
    }
  }

  // -------------------------------------------------------------------------
  // File Operations
  // -------------------------------------------------------------------------

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => { setTimeout(resolve, ms) })
  }

  async function lockHeldForMs(): Promise<number | null> {
    try {
      const stats = await fsp.stat(lockDir)
      return Date.now() - stats.mtimeMs
    } catch {
      return null
    }
  }

  /**
   * Reclaims a lock whose holder died. The rename is the serialization point:
   * only one racer can move `queue.lock` aside, so two processes cannot both
   * decide a stale lock is theirs to clear and then both create a fresh one.
   */
  async function reclaimStaleLock(heldForMs: number): Promise<void> {
    const reclaimedPath = `${lockDir}.stale.${crypto.randomUUID()}`
    try {
      await fsp.rename(lockDir, reclaimedPath)
    } catch {
      return
    }
    logger.warn('Reclaimed a stale queue lock', { lockDir, heldForMs })
    await fsp.rm(reclaimedPath, { recursive: true, force: true }).catch(() => {})
  }

  async function readLockOwner(): Promise<string | null> {
    try {
      return await fsp.readFile(lockOwnerFile, 'utf8')
    } catch {
      return null
    }
  }

  /**
   * Releases the lock only when this acquisition still owns it. A holder that
   * was suspended past `LOCK_STALE_MS` has had its lock reclaimed *and
   * replaced* by whoever reclaimed it, so an unconditional removal here would
   * delete the successor's lock and let a third caller into the critical
   * section alongside it. A missing or mismatched token means someone else owns
   * the path now, and the correct action is to leave it alone.
   */
  async function releaseDirectoryLock(token: string): Promise<void> {
    if (await readLockOwner() !== token) return
    await fsp.rm(lockDir, { recursive: true, force: true }).catch(() => {})
  }

  /**
   * Acquires the cross-process advisory lock for this queue directory.
   * `mkdir` without `recursive` is an atomic exclusive create on every platform
   * Node.js supports, which makes it the portable primitive here — no runtime
   * dependency, and no reliance on advisory `flock` semantics. The owner token
   * written into the directory is what lets the release distinguish this
   * acquisition from a successor's.
   */
  async function acquireDirectoryLock(): Promise<() => Promise<void>> {
    const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS

    for (;;) {
      let acquired = false
      try {
        await fsp.mkdir(lockDir)
        acquired = true
      } catch (e: unknown) {
        const error = e as NodeJS.ErrnoException
        if (error.code !== 'EEXIST') throw error
      }

      if (acquired) {
        const token = crypto.randomUUID()
        try {
          await fsp.writeFile(lockOwnerFile, token, 'utf8')
        } catch (error: unknown) {
          await fsp.rm(lockDir, { recursive: true, force: true }).catch(() => {})
          throw error
        }
        return () => releaseDirectoryLock(token)
      }

      const heldForMs = await lockHeldForMs()
      if (heldForMs !== null && heldForMs > LOCK_STALE_MS) {
        await reclaimStaleLock(heldForMs)
        continue
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `[internal] Timed out after ${LOCK_ACQUIRE_TIMEOUT_MS}ms waiting for the queue lock at ${lockDir}`,
        )
      }

      const jitter = LOCK_RETRY_MIN_MS + Math.random() * (LOCK_RETRY_MAX_MS - LOCK_RETRY_MIN_MS)
      await sleep(jitter)
    }
  }

  /**
   * Persists `content` by writing a unique sibling temp file and renaming it
   * onto `targetFile`. `rename` within a directory is atomic, so a concurrent
   * reader sees either the previous document or the new one in full — never the
   * torn result of a truncate-then-write.
   */
  async function writeFileAtomic(targetFile: string, content: string): Promise<void> {
    const tempFile = `${targetFile}.${crypto.randomUUID()}.tmp`
    try {
      await fsp.writeFile(tempFile, content, 'utf8')
      await renameWithContentionRetry(tempFile, targetFile)
    } catch (error: unknown) {
      await fsp.rm(tempFile, { force: true }).catch(() => {})
      throw error
    }
  }

  /**
   * Windows rejects a rename onto a file another process currently has open,
   * so retry briefly on the contention codes it raises. POSIX renames replace
   * the target unconditionally and take the first attempt.
   */
  async function renameWithContentionRetry(fromFile: string, toFile: string): Promise<void> {
    const contentionCodes = new Set(['EPERM', 'EBUSY', 'EACCES'])
    for (let attempt = 0; ; attempt++) {
      try {
        await fsp.rename(fromFile, toFile)
        return
      } catch (e: unknown) {
        const error = e as NodeJS.ErrnoException
        if (attempt >= RENAME_MAX_RETRIES || !error.code || !contentionCodes.has(error.code)) throw error
        await sleep(RENAME_RETRY_BASE_MS * (attempt + 1))
      }
    }
  }

  async function ensureDir(): Promise<void> {
    try {
      await fsp.mkdir(queueDir, { recursive: true })
    } catch (e: unknown) {
      const error = e as NodeJS.ErrnoException
      if (error.code !== 'EEXIST') throw error
    }
  }

  async function isFileMissing(targetFile: string): Promise<boolean> {
    try {
      await fsp.access(targetFile)
      return false
    } catch (e: unknown) {
      const error = e as NodeJS.ErrnoException
      if (error.code !== 'ENOENT') throw error
      return true
    }
  }

  /**
   * Publishes `queue.json` and `state.json` when absent. Call it only while
   * holding `queue.lock`: the lock keeps another instance from writing the same
   * file between the existence check and the rename, and the rename keeps every
   * reader from seeing a half-created file.
   */
  async function createMissingQueueFiles(): Promise<void> {
    if (await isFileMissing(queueFile)) await writeFileAtomic(queueFile, '[]')
    if (await isFileMissing(stateFile)) await writeFileAtomic(stateFile, '{}')
  }

  /**
   * Moves an unparsable queue file aside so its jobs stay recoverable. The
   * caller is expected to surface the failure rather than continue on an empty
   * queue: silently recreating `queue.json` here is what turned an unreadable
   * file into permanent, unreported job loss.
   */
  async function quarantineCorruptedQueueFile(): Promise<string | null> {
    const backupFile = path.join(queueDir, `queue.corrupted.${Date.now()}.${crypto.randomUUID()}.json`)
    try {
      await fsp.rename(queueFile, backupFile)
      return backupFile
    } catch (e: unknown) {
      logger.error('Failed to quarantine the corrupted queue file', { err: e as Error })
      return null
    }
  }

  async function readQueue(): Promise<StoredJob<T>[]> {
    await ensureDir()
    let content: string

    try {
      content = await fsp.readFile(queueFile, 'utf8')
    } catch (error: unknown) {
      const readError = error as NodeJS.ErrnoException
      if (readError.code === 'ENOENT') {
        return []
      }
      logger.error('Failed to read queue file', { err: readError })
      throw new Error(`Queue file unreadable: ${readError.message}`)
    }

    try {
      const parsed = JSON.parse(content) as unknown

      if (!Array.isArray(parsed)) {
        throw new Error('Queue file must contain a JSON array')
      }

      return parsed as StoredJob<T>[]
    } catch (error: unknown) {
      const parseError = error as Error
      logger.error('Failed to parse queue file', { err: parseError })
      const backupFile = await quarantineCorruptedQueueFile()
      if (backupFile) {
        logger.error('Quarantined corrupted queue file; its jobs are recoverable from the backup', { backupFile })
      }
      const recoveryHint = backupFile
        ? `has been quarantined as ${backupFile}`
        : 'could not be quarantined and was left in place'
      throw new Error(
        `[internal] Queue file ${queueFile} was unparsable and ${recoveryHint}: ${parseError.message}`,
      )
    }
  }

  async function writeQueue(jobs: StoredJob<T>[]): Promise<void> {
    await ensureDir()
    await writeFileAtomic(queueFile, JSON.stringify(jobs, null, 2))
  }

  async function readState(): Promise<LocalState> {
    await ensureDir()
    try {
      const content = await fsp.readFile(stateFile, 'utf8')
      return JSON.parse(content) as LocalState
    } catch {
      return {}
    }
  }

  async function writeState(state: LocalState): Promise<void> {
    await ensureDir()
    await writeFileAtomic(stateFile, JSON.stringify(state, null, 2))
  }

  function generateId(): string {
    return crypto.randomUUID()
  }

  // -------------------------------------------------------------------------
  // Active lease
  // -------------------------------------------------------------------------

  async function readActiveLease(): Promise<ActiveLease | null | 'unavailable'> {
    let content: string
    try {
      content = await fsp.readFile(activeFile, 'utf8')
    } catch (e: unknown) {
      const readError = e as NodeJS.ErrnoException
      if (readError.code === 'ENOENT') return null
      logger.error('Failed to read the active-job lease', { err: readError })
      reportQueueError(readError, 'queue.active_lease_read_failed')
      return 'unavailable'
    }

    try {
      const parsed = JSON.parse(content) as Partial<ActiveLease>
      if (
        !parsed || !Array.isArray(parsed.jobIds) || parsed.jobIds.some((id) => typeof id !== 'string' || id.length === 0) ||
        typeof parsed.since !== 'number' || !Number.isSafeInteger(parsed.since) || parsed.since < 0 ||
        typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid < 0 || parsed.pid > 0x7fffffff ||
        typeof parsed.host !== 'string' || parsed.host.length === 0
      ) {
        throw new Error('[internal] Malformed active-job lease')
      }
      return { jobIds: parsed.jobIds, since: parsed.since, pid: parsed.pid, host: parsed.host }
    } catch (e: unknown) {
      const parseError = e as Error
      logger.error('Failed to parse the active-job lease', { err: parseError })
      reportQueueError(parseError, 'queue.active_lease_parse_failed')
      return 'unavailable'
    }
  }

  /**
   * Whether a lease still describes a running consumer. A lease left behind by a crash must not
   * deduplicate enqueues forever, and the strategy has no per-job heartbeat to fall back on.
   */
  function isLeaseLive(lease: ActiveLease | null): lease is ActiveLease {
    if (!lease || lease.jobIds.length === 0) return false
    if (lease.host !== os.hostname()) {
      return Date.now() - lease.since <= ACTIVE_LEASE_FOREIGN_HOST_STALE_MS
    }
    if (!nodeProcess?.kill || !lease.pid) return true
    try {
      nodeProcess.kill(lease.pid, 0)
      return true
    } catch (e: unknown) {
      return (e as NodeJS.ErrnoException).code !== 'ESRCH'
    }
  }

  async function readLiveLeaseJobIds(): Promise<Set<string> | null> {
    const lease = await readActiveLease()
    if (lease === 'unavailable') return null
    return new Set([...localReservedJobIds, ...(isLeaseLive(lease) ? lease.jobIds : [])])
  }

  async function readLeaseJobIdsForIntrospection(): Promise<Set<string>> {
    const leasedJobIds = await readLiveLeaseJobIds()
    if (!leasedJobIds) throw new QueueIntrospectionUnavailableError('Local active-job lease is unavailable')
    return leasedJobIds
  }

  /**
   * Publishes the lease with an atomic rename while the queue lock still protects job selection,
   * closing the gap where a producer could mistake a selected job for a waiting one.
   */
  async function writeActiveLease(jobIds: string[]): Promise<void> {
    await ensureDir()
    const lease: ActiveLease = {
      jobIds,
      since: Date.now(),
      pid: nodeProcess?.pid ?? 0,
      host: os.hostname(),
    }
    await writeFileAtomic(activeFile, JSON.stringify(lease, null, 2))
    localReservedJobIds = new Set(jobIds)
  }

  async function releaseActiveLease(): Promise<void> {
    await fsp.rm(activeFile, { force: true }).catch((err: unknown) => {
      logger.error('Failed to release the active-job lease', { err })
      reportQueueError(err, 'queue.active_lease_release_failed')
    })
  }

  async function releaseBatchLease(): Promise<void> {
    await releaseActiveLease()
    localReservedJobIds.clear()
  }

  /**
   * Builds the follow-up job parked on a finalized record by `keepLastIfActive`.
   *
   * Everything except the delay comes from the latest producer enqueue. Only `availableAt` is
   * recomputed, because a delay means "after the enqueue is acted on", and that moment is now.
   */
  function buildFollowUpJob(record: StoredJob<T>): StoredJob<T> | null {
    const next = record.coalesceNext
    if (!next) return null
    const { delayMs, ...storedJob } = next
    const availableAt = delayMs && delayMs > 0
      ? new Date(Date.now() + delayMs).toISOString()
      : undefined
    return {
      ...storedJob,
      ...(availableAt ? { availableAt } : {}),
      ...(record.coalesceKey ? { coalesceKey: record.coalesceKey } : {}),
    }
  }

  function warnAboutDiscardedFollowUps(records: StoredJob<T>[]): void {
    const coalesceKeys = records
      .filter((record) => record.coalesceNext)
      .map((record) => record.coalesceKey ?? record.id)
    if (coalesceKeys.length === 0) return
    logger.warn(
      'Discarded coalesced follow-up jobs while clearing the queue',
      { coalesceKeys },
    )
  }

  // -------------------------------------------------------------------------
  // Queue Implementation
  // -------------------------------------------------------------------------

  async function enqueue(data: T, options?: EnqueueOptions): Promise<string> {
    validateEnqueueOptions(options)
    return publishWithTimeout(() => payloadCodec.admit(baseDir, () => publish(data, options)), options?.timeoutMs)
  }

  async function publish(data: T, options?: EnqueueOptions): Promise<string> {
    const delayMs = options?.delayMs && options.delayMs > 0 ? options.delayMs : undefined
    const availableAt = delayMs ? new Date(Date.now() + delayMs).toISOString() : undefined
    const attributedMetadata = attachTenantMetadata(attachTraceMetadata(undefined), data)
    // Payload-free job type for the status dashboard (same contract as the async strategy).
    const jobType = resolveJobType({ payload: data, metadata: { jobType: options?.jobType } })
    const metadata = jobType ? { ...(attributedMetadata ?? {}), jobType } : attributedMetadata
    const requestedKey = resolveCoalesceKey(data, options, coalesceBy)
    const id = options?.jobId ?? generateId()
    const storedPayload = await payloadCodec.store(data, id)
    const coalesceKey = protectedCoalesceKey(requestedKey, storedPayload)
    const job: StoredJob<T> = {
      id,
      ...storedPayload,
      createdAt: new Date().toISOString(),
      ...(availableAt ? { availableAt } : {}),
      ...(metadata ? { metadata } : {}),
      ...(coalesceKey ? { coalesceKey } : {}),
    }

    if (!coalesceKey) {
      await withFileLock(async () => {
        const jobs = await readQueue()
        if (options?.jobId && jobs.some((existing) => existing.id === job.id)) return
        jobs.push(job)
        await writeQueue(jobs)
      })
      return job.id
    }

    // The whole decision runs inside one locked segment, so a concurrent producer cannot slip an
    // enqueue between the lookup and the write, and the consumer cannot finalize the job being
    // examined halfway through.
    return withFileLock(async () => {
      const jobs = await readQueue()
      if (options?.jobId && jobs.some((existing) => existing.id === job.id)) return job.id
      const current = jobs.find((candidate) => candidate.coalesceKey === coalesceKey)
      if (!current) {
        jobs.push(job)
        await writeQueue(jobs)
        return job.id
      }

      if (localReservedJobIds.has(current.id) || (await readLiveLeaseJobIds())?.has(current.id)) {
        // The running job read its input before this enqueue existed, so dropping the enqueue would
        // lose the write it represents. Park it; the consumer promotes it when the current run ends.
        current.coalesceNext = {
          id: job.id,
          ...storedPayload,
          createdAt: job.createdAt,
          ...(metadata ? { metadata } : {}),
          ...(delayMs ? { delayMs } : {}),
        }
        await writeQueue(jobs)
        return current.id
      }

      // The twin is merely waiting, so it has read nothing and will observe this enqueue's writes
      // when it runs — but only if it runs no later than this enqueue asked for. Carrying the
      // earlier of the two moments keeps the guarantee one-directional: collapsing may cost a
      // caller a run that happens sooner than it asked, never one that never comes. Dropping the
      // incoming schedule instead would defer an immediate enqueue behind a delayed twin, which is
      // the silently-lost write this feature exists to prevent.
      //
      // A record in retry backoff is excluded: there `availableAt` is not a schedule any caller
      // asked for but the failure handler's spacing, and pulling it forward would let a burst of
      // triggers hot-loop a job that is failing. A retry keeps its key and its backoff both.
      const inRetryBackoff = current.payloadOpenDeferred || (current.attemptCount ?? 0) > 0
      const currentAvailableAtMs = current.availableAt ? new Date(current.availableAt).getTime() : 0
      const incomingAvailableAtMs = availableAt ? new Date(availableAt).getTime() : 0
      if (!inRetryBackoff && currentAvailableAtMs > incomingAvailableAtMs) {
        if (availableAt) current.availableAt = availableAt
        else delete current.availableAt
        await writeQueue(jobs)
        return current.id
      }

      // Coalesced with nothing to record: deliberately no write at all. Rewriting `queue.json`
      // here would rename the file and wake the consumer's watcher for a job that does not exist,
      // which is precisely the work coalescing exists to avoid.
      return current.id
    })
  }

  /**
   * Process pending jobs in a single batch (internal helper).
   */
  async function processBatch(
    handler: JobHandler<T>,
    options?: ProcessOptions
  ): Promise<ProcessResult> {
    const { state, jobs, jobsToProcess } = await withFileLock(async () => {
      const stateRead = await readState()
      const jobsRead = await readQueue()
      const pendingJobs = jobsRead.filter((job) => {
        if (!job.availableAt) return true
        return new Date(job.availableAt).getTime() <= Date.now()
      })
      const selectedJobs = options?.limit
        ? pendingJobs.slice(0, options.limit)
        : pendingJobs
      if (selectedJobs.length > 0) {
        await writeActiveLease(selectedJobs.map((job) => job.id))
      }
      return { state: stateRead, jobs: jobsRead, jobsToProcess: selectedJobs }
    })
    hasQueuedJobs = jobs.length > 0

    let processed = 0
    let failed = 0
    let lastJobId: string | undefined
    const completedJobIds = new Set<string>()
    const deadJobIds = new Set<string>()
    // Patches rather than whole records: the record is re-read below, and a producer may have parked
    // a `coalesceNext` on it while the handler ran. Rewriting it from the pre-run snapshot
    // would silently discard that enqueue.
    const retryPatches = new Map<string, Pick<StoredJob<T>, 'attemptCount' | 'availableAt' | 'payloadOpenDeferred' | 'metadata'>>()
    let leaseHeld = jobsToProcess.length > 0

    try {
      for (const job of jobsToProcess) {
        let retryState: Record<string, unknown> | undefined
        const attemptNumber = (job.attemptCount ?? 0) + 1
        const availableAtMs = parseTimestampMs(job.availableAt ?? job.createdAt)
        const startedAtMs = Date.now()
        const startedPerfMs = performance.now()
        try {
          await runWithJobTenant(job.metadata, () =>
            runJobInTrace(name, job.metadata, async () =>
              Promise.resolve(
                handler(await payloadCodec.open(job), {
                  jobId: job.id,
                  attemptNumber,
                  queueName: name,
                  saveRetryState: async (state) => { retryState = state },
                })
              )
            )
          )
          recordJobExecution({
            queueName: name,
            attemptNumber,
            availableAtMs,
            startedAtMs,
            durationMs: performance.now() - startedPerfMs,
            outcome: 'ok',
            tenantId: readJobTenant(job.metadata) ?? null,
          })
          processed++
          lastJobId = job.id
          completedJobIds.add(job.id)
          logger.info('Job completed', { jobId: job.id })
        } catch (error) {
          failed++
          lastJobId = job.id
          if (error instanceof QueuePayloadOpenError) {
            logger.error('Cannot open sealed job, keeping it queued', { jobId: job.id, err: error })
            reportQueueError(error, 'queue.payload_open_failed', { jobId: job.id })
            retryPatches.set(job.id, {
              availableAt: new Date(Date.now() + QUEUE_PAYLOAD_OPEN_RETRY_DELAY_MS).toISOString(),
              payloadOpenDeferred: true,
            })
            continue
          }
          recordJobExecution({
            queueName: name,
            attemptNumber,
            availableAtMs,
            startedAtMs,
            durationMs: performance.now() - startedPerfMs,
            outcome: 'failed',
            tenantId: readJobTenant(job.metadata) ?? null,
          })
          logger.error('Job failed', { jobId: job.id, attemptNumber, maxAttempts: DEFAULT_MAX_ATTEMPTS, err: error })
          const exhausted = attemptNumber >= DEFAULT_MAX_ATTEMPTS
          // One report per failure, coded by what the failure means: a job that
          // has burned every retry is dead, which is the condition an operator
          // pages on, and it must be distinguishable from a first attempt that
          // will simply be retried. Reporting both would double-count `om.errors`
          // on the final attempt.
          reportQueueError(error, exhausted ? 'queue.job_exhausted' : 'queue.job_failed', {
            jobId: job.id,
            attemptNumber,
          })
          if (exhausted) {
            recordJobExhausted(name)
            logger.error('Job exhausted all attempts; dropping it (no dead-letter store)', { jobId: job.id, maxAttempts: DEFAULT_MAX_ATTEMPTS })
            deadJobIds.add(job.id)
          } else {
            const backoffMs = RETRY_BACKOFF_BASE_MS * Math.pow(2, attemptNumber - 1)
            retryPatches.set(job.id, {
              attemptCount: attemptNumber,
              ...(retryState ? { metadata: { ...job.metadata, retryState } } : {}),
              availableAt: new Date(Date.now() + backoffMs).toISOString(),
            })
          }
        }
      }

      const hasChanges = completedJobIds.size > 0 || deadJobIds.size > 0 || retryPatches.size > 0
      if (hasChanges) {
        await withFileLock(async () => {
          // Re-read so jobs enqueued during handler execution are preserved.
          const currentJobs = await readQueue()
          const finalizedJobIds = new Set([...completedJobIds, ...deadJobIds])
          // A job that exhausted its attempts is finalized too, exactly as a completed one is.
          // Leaving its key behind would deduplicate every later enqueue onto a record that no
          // longer exists, and would strand its follow-up.
          const followUpJobs = currentJobs
            .filter((j) => finalizedJobIds.has(j.id))
            .map((j) => buildFollowUpJob(j))
            .filter((j): j is StoredJob<T> => j !== null)
          const updatedJobs = currentJobs
            .filter((j) => !finalizedJobIds.has(j.id))
            .map((j) => {
              const patch = retryPatches.get(j.id)
              return patch ? { ...j, ...patch } : j
            })
          // Appended in the same write that removes the job they were parked on, so there is never a
          // moment where a burst could produce a third job for one coalescing key.
          updatedJobs.push(...followUpJobs)
          await writeQueue(updatedJobs)
          hasQueuedJobs = updatedJobs.length > 0

          const newState: LocalState = {
            lastProcessedId: lastJobId,
            completedCount: (state.completedCount ?? 0) + processed,
            failedCount: (state.failedCount ?? 0) + deadJobIds.size,
          }
          await writeState(newState)
          await releaseBatchLease()
          leaseHeld = false
        })
      }

      return { processed, failed, lastJobId }
    } finally {
      if (leaseHeld) {
        await withFileLock(releaseBatchLease)
      }
    }
  }

  /**
   * Poll for and process new jobs.
   */
  async function pollAndProcess(rethrow = false): Promise<void> {
    if (!activeHandler) return
    if (isProcessing) {
      pollRequested = true
      return
    }

    isProcessing = true
    try {
      do {
        pollRequested = false
        const handler = activeHandler
        if (!handler) break
        await payloadCodec.admit(baseDir, () => processBatch(handler))
      } while (pollRequested)
    } catch (error) {
      if (rethrow) throw error
      logger.error('Polling error', { err: error })
    } finally {
      isProcessing = false
      scheduleQueuedPoll()
    }
  }

  function scheduleQueuedPoll(): void {
    if (!activeHandler || !hasQueuedJobs) {
      if (queuedPollTimer) {
        clearTimeout(queuedPollTimer)
        queuedPollTimer = null
      }
      return
    }
    if (queuedPollTimer) return
    queuedPollTimer = setTimeout(() => {
      queuedPollTimer = null
      void pollAndProcess()
    }, pollInterval)
  }

  function closeQueueWatcher(): void {
    if (queueWatcher) {
      queueWatcher.close()
      queueWatcher = null
    }
    queueWatcherIdentity = null
  }

  function refreshQueueWatcher(): Promise<void> {
    const refresh = watcherRefreshChain.then(async () => {
      if (!activeHandler) return
      try {
        if (await isFileMissing(queueFile)) await withFileLock(createMissingQueueFiles)
        const stats = await fsp.stat(queueFile)
        const nextIdentity = { device: stats.dev, inode: stats.ino }
        if (
          queueWatcher
          && queueWatcherIdentity?.device === nextIdentity.device
          && queueWatcherIdentity.inode === nextIdentity.inode
        ) {
          return
        }

        closeQueueWatcher()
        const watcher = fs.watch(queueFile, (eventType) => {
          if (eventType === 'rename') {
            queueWatcherIdentity = null
            void refreshQueueWatcher()
          }
          void pollAndProcess()
        })
        watcher.on('error', (err) => {
          logger.error('Queue watch error; fallback polling remains active', { err })
          if (queueWatcher === watcher) {
            closeQueueWatcher()
          }
        })
        if (!activeHandler) {
          watcher.close()
          return
        }
        queueWatcher = watcher
        queueWatcherIdentity = nextIdentity
      } catch (err) {
        logger.error('Failed to watch queue file; fallback polling remains active', { err })
      }
    })
    watcherRefreshChain = refresh.catch(() => undefined)
    return refresh
  }

  async function pruneFailedInternal(
    options: PruneFailedOptions | undefined,
    isBackgroundSweep: boolean,
  ): Promise<PruneFailedResult> {
    const retentionHours = resolvePruneFailedRetentionHours(options?.retentionHours)
    const dryRun = options?.dryRun === true
    if (retentionHours === null) {
      return {
        queue: name,
        strategy: 'local',
        retentionHours: null,
        cutoff: null,
        dryRun,
        scanned: 0,
        eligible: 0,
        removed: 0,
        skippedUnacknowledgedAbandoned: 0,
        truncated: false,
      }
    }

    const now = options?.now ?? new Date()
    const cutoffDate = computeRetentionCutoffHours(retentionHours, now)
    const cutoffMs = cutoffDate.getTime()
    const maxScan = normalizePositiveBound(options?.maxScan, DEFAULT_FAILED_JOB_PRUNE_MAX_SCAN)
    const timeBudgetMs = normalizePositiveBound(options?.timeBudgetMs, DEFAULT_FAILED_JOB_PRUNE_TIME_BUDGET_MS)

    let entries: fs.Dirent[]
    try {
      entries = await fsp.readdir(queueDir, { withFileTypes: true })
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          queue: name,
          strategy: 'local',
          retentionHours,
          cutoff: cutoffDate.toISOString(),
          dryRun,
          scanned: 0,
          eligible: 0,
          removed: 0,
          skippedUnacknowledgedAbandoned: 0,
          truncated: false,
        }
      }
      throw error
    }

    const startedAt = Date.now()
    let scanned = 0
    let eligible = 0
    let removed = 0
    let truncated = false

    for (const entry of entries) {
      if (isBackgroundSweep && closing) {
        truncated = true
        break
      }
      if (!isOwnedLocalQuarantineFileName(entry.name)) continue
      if (entry.isSymbolicLink() || !entry.isFile()) continue

      if (scanned >= maxScan || Date.now() - startedAt >= timeBudgetMs) {
        truncated = true
        break
      }

      const fullPath = path.join(queueDir, entry.name)
      let stats: fs.Stats
      try {
        stats = await fsp.lstat(fullPath)
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (stats.isSymbolicLink() || !stats.isFile()) continue

      scanned += 1
      if (stats.mtimeMs >= cutoffMs) continue

      eligible += 1
      if (dryRun) continue

      try {
        await fsp.unlink(fullPath)
        removed += 1
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error
        }
      }
    }

    if (removed > 0) {
      logger.info('Pruned expired local queue quarantine files', {
        retentionHours,
        cutoff: cutoffDate.toISOString(),
        removed,
        truncated,
      })
    }

    return {
      queue: name,
      strategy: 'local',
      retentionHours,
      cutoff: cutoffDate.toISOString(),
      dryRun,
      scanned,
      eligible,
      removed,
      skippedUnacknowledgedAbandoned: 0,
      truncated,
    }
  }

  async function pruneFailed(options?: PruneFailedOptions): Promise<PruneFailedResult> {
    return pruneFailedInternal(options, false)
  }

  async function sweepExpiredQuarantineFiles(): Promise<void> {
    if (closing || quarantineSweepInFlight) return
    if (resolveFailedJobRetentionHours() === null) return
    quarantineSweepInFlight = true
    const run = (async () => {
      try {
        await pruneFailedInternal(undefined, true)
      } catch (error: unknown) {
        logger.error('Local quarantine-file retention sweep failed', { err: error })
        reportQueueError(error, 'queue.quarantine_retention_sweep_failed')
      } finally {
        quarantineSweepInFlight = false
      }
    })()
    pendingQuarantineSweep = run
    try {
      await run
    } finally {
      if (pendingQuarantineSweep === run) pendingQuarantineSweep = null
    }
  }

  async function process(
    handler: JobHandler<T>,
    options?: ProcessOptions
  ): Promise<ProcessResult> {
    // If limit is specified, do a single batch (backward compatibility)
    if (options?.limit) {
      await withFileLock(releaseActiveLease)
      return payloadCodec.admit(baseDir, () => processBatch(handler, options))
    }

    if (activeHandler) {
      await close()
    }

    closing = false

    // A consumer is starting, and this strategy admits exactly one consumer per queue, so any lease
    // still on disk belongs to a run that will never finish. Clearing it is the authoritative
    // recovery from a crashed consumer: the jobs it named are still stored, so they simply run
    // again, carrying any parked follow-up with them. The alternative — ageing leases out — would
    // have to guess a ceiling on how long a handler may legitimately take.
    await withFileLock(releaseActiveLease)

    // Start continuous polling mode (like BullMQ Worker)
    activeHandler = handler

    try {
      await refreshQueueWatcher()
      await pollAndProcess(true)
    } catch (error) {
      await close()
      throw error
    }

    await sweepExpiredQuarantineFiles()

    pollingTimer = setInterval(() => {
      refreshQueueWatcher().then(() => pollAndProcess()).catch((err) => {
        logger.error('Poll cycle error', { err })
      })
    }, fallbackPollInterval)

    quarantineSweepTimer = setInterval(() => {
      void sweepExpiredQuarantineFiles()
    }, FAILED_JOB_SWEEP_INTERVAL_MS)
    ;(quarantineSweepTimer as unknown as { unref?: () => void }).unref?.()

    logger.info('Worker started', { concurrency })

    // Return sentinel value indicating continuous worker mode (like async strategy)
    return { processed: -1, failed: -1, lastJobId: undefined }
  }

  async function clear(): Promise<{ removed: number }> {
    return withFileLock(async () => {
      const jobs = await readQueue()
      const removed = jobs.length
      warnAboutDiscardedFollowUps(jobs)
      await writeQueue([])
      hasQueuedJobs = false
      scheduleQueuedPoll()
      // Reset state but preserve counts for historical tracking
      const state = await readState()
      await writeState({
        completedCount: state.completedCount,
        failedCount: state.failedCount,
      })
      return { removed }
    })
  }

  async function removeQueuedJobsByScope(scope: QueueJobScope): Promise<{ removed: number }> {
    return withFileLock(async () => {
      const jobs = await readQueue()
      const leasedJobIds = await readLiveLeaseJobIds()
      if (!leasedJobIds) throw new Error('[internal] Cannot cancel queued jobs while the active-job lease is unavailable')
      const retainedJobs = jobs.filter((job) => leasedJobIds.has(job.id) || !payloadMatchesScope(job.payload, scope))
      const removed = jobs.length - retainedJobs.length
      if (removed > 0) {
        const retainedIds = new Set(retainedJobs.map((job) => job.id))
        warnAboutDiscardedFollowUps(jobs.filter((job) => !retainedIds.has(job.id)))
        await writeQueue(retainedJobs)
      }
      hasQueuedJobs = retainedJobs.length > 0
      scheduleQueuedPoll()
      return { removed }
    })
  }

  async function close(): Promise<void> {
    closing = true
    activeHandler = null
    if (queuedPollTimer) {
      clearTimeout(queuedPollTimer)
      queuedPollTimer = null
    }
    closeQueueWatcher()

    // Stop polling timer
    if (pollingTimer) {
      clearInterval(pollingTimer)
      pollingTimer = null
    }
    if (quarantineSweepTimer) {
      clearInterval(quarantineSweepTimer)
      quarantineSweepTimer = null
    }
    if (pendingQuarantineSweep) {
      await Promise.race([
        pendingQuarantineSweep.catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000)
          ;(timer as unknown as { unref?: () => void }).unref?.()
        }),
      ])
    }
    // Wait for any in-progress processing to complete (with timeout)
    const SHUTDOWN_TIMEOUT = 5000
    const startTime = Date.now()

    while (isProcessing) {
      if (Date.now() - startTime > SHUTDOWN_TIMEOUT) {
        logger.warn('Force closing after shutdown timeout', { timeoutMs: SHUTDOWN_TIMEOUT })
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  async function getJobCounts(): Promise<{
    waiting: number
    active: number
    completed: number
    failed: number
  }> {
    return withFileLock(async () => {
      const state = await readState()
      const jobs = await readQueue()
      // Intersected with the stored jobs rather than trusted outright, so a lease naming a job that
      // has since been cleared away cannot inflate the count or push `waiting` negative.
      const leasedJobIds = await readLeaseJobIdsForIntrospection()
      const active = jobs.filter((job) => leasedJobIds.has(job.id)).length

      return {
        // A job stays stored while it runs, so waiting is what is left once the active ones are
        // discounted.
        waiting: jobs.length - active,
        active,
        completed: state.completedCount ?? 0,
        failed: state.failedCount ?? 0,
        // `delayed` omitted: this strategy keeps no delayed-job state distinct from waiting.
      }
    })
  }

  const MAX_IN_FLIGHT_LIMIT = 50
  const DEFAULT_IN_FLIGHT_LIMIT = 20
  const MAX_RECENT_JOBS_LIMIT = 100
  const DEFAULT_RECENT_JOBS_LIMIT = 20
  /**
   * Largest `queue.json` the introspection reads will parse. The local strategy stores payloads
   * inline in one JSON document, so there is no index to window over: a read costs a full parse of
   * the file. Past this size the optional summaries report "unavailable" instead of scanning — the
   * (existing) counts stay available, and the `async` strategy is the one meant for real backlogs.
   */
  const MAX_INTROSPECTION_FILE_BYTES = 8 * 1024 * 1024
  /** One dashboard refresh issues several introspection calls; they share a single parse of an unchanged file. */
  const INTROSPECTION_CACHE_TTL_MS = 2000
  let introspectionCache: { key: string; at: number; jobs: StoredJob<T>[] } | null = null

  function jobEnqueuedAtMs(job: StoredJob<T>): number | undefined {
    const parsed = Date.parse(job.createdAt)
    return Number.isFinite(parsed) ? parsed : undefined
  }

  function classifyJob(job: StoredJob<T>, leasedJobIds: Set<string>, now: number): 'active' | 'waiting' | 'delayed' {
    if (leasedJobIds.has(job.id)) return 'active'
    if (!job.availableAt) return 'waiting'
    const availableAt = Date.parse(job.availableAt)
    return Number.isFinite(availableAt) && availableAt > now ? 'delayed' : 'waiting'
  }

  async function readIntrospectionSnapshot() {
    return withFileLock(async () => {
      const jobs = await readIntrospectionJobs()
      const leasedJobIds = await readLeaseJobIdsForIntrospection()
      return { jobs, leasedJobIds }
    })
  }

  /**
   * Reads the bounded queue file under the lock without quarantining a corrupt file.
   * Only the job records are cached because the lease can change before `queue.json` does.
   */
  async function readIntrospectionJobs(): Promise<StoredJob<T>[]> {
    let stats: fs.Stats
    try {
      stats = await fsp.stat(queueFile)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new QueueIntrospectionUnavailableError('Local queue file is not readable')
    }
    if (stats.size > MAX_INTROSPECTION_FILE_BYTES) {
      throw new QueueIntrospectionUnavailableError('Local queue backlog is too large to introspect')
    }

    const key = `${stats.ino}:${stats.size}:${stats.mtimeMs}`
    const now = Date.now()
    if (introspectionCache && introspectionCache.key === key && now - introspectionCache.at < INTROSPECTION_CACHE_TTL_MS) {
      return introspectionCache.jobs
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(await fsp.readFile(queueFile, 'utf8'))
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new QueueIntrospectionUnavailableError('Local queue file could not be parsed')
    }
    if (!Array.isArray(parsed)) throw new QueueIntrospectionUnavailableError('Local queue file is malformed')

    introspectionCache = { key, at: now, jobs: parsed as StoredJob<T>[] }
    return introspectionCache.jobs
  }

  /**
   * No completed-job records are retained (`state.json` holds only a count), so
   * there is no sample to derive durations from. Reporting an honestly-empty
   * `partial` result — rather than a fabricated number — is this strategy's
   * documented fallback (see the class doc comment on retention).
   */
  async function getProcessingStats(): Promise<QueueProcessingStats> {
    return { sampleSize: 0, fidelity: 'partial' }
  }

  /** The lease shows which jobs are reserved; it does not track individual handler start times. */
  async function getInFlightJobsSummary(opts: {
    state?: 'active' | 'waiting' | 'delayed'
    type?: string
    limit: number
  }): Promise<InFlightJobSummary[]> {
    const state = opts.state ?? 'active'
    const cappedLimit = resolveWindowSize(opts.limit, DEFAULT_IN_FLIGHT_LIMIT, MAX_IN_FLIGHT_LIMIT)
    if (cappedLimit === 0) return []

    const { jobs, leasedJobIds } = await readIntrospectionSnapshot()
    const now = Date.now()
    // `queue.json` is append-ordered, so file order IS oldest-first (the head of the queue — the
    // jobs that look stuck). Delayed jobs are ordered by when they become available instead.
    const matching = jobs.filter(
      (job) => classifyJob(job, leasedJobIds, now) === state && (!opts.type || resolveJobType(job) === opts.type),
    )
    const head = state === 'delayed'
      ? matching.sort((a, b) => (Date.parse(a.availableAt ?? '') || 0) - (Date.parse(b.availableAt ?? '') || 0))
      : matching

    return head.slice(0, cappedLimit).map((job) => {
      const enqueuedAt = jobEnqueuedAtMs(job)
      return {
        id: job.id,
        queue: name,
        type: resolveJobType(job),
        state,
        enqueuedAt,
        ageMs: enqueuedAt !== undefined ? now - enqueuedAt : undefined,
        attemptsMade: job.attemptCount,
      }
    })
  }

  function toRecentJob(job: StoredJob<T>, state: 'active' | 'waiting' | 'delayed'): RecentJob {
    return {
      id: job.id,
      queue: name,
      state,
      type: resolveJobType(job),
      timestamp: jobEnqueuedAtMs(job),
      attemptsMade: job.attemptCount,
      data: job.sealedPayload === undefined ? job.payload : undefined,
    }
  }

  /** Tier 2 (privileged) only. Completed and exhausted jobs leave no retained records. */
  async function getRecentJobs(opts: {
    state?: 'waiting' | 'active' | 'completed' | 'failed' | 'delayed'
    type?: string
    id?: string
    limit: number
    offset?: number
  }): Promise<RecentJob[]> {
    if (opts.id) {
      const { jobs, leasedJobIds } = await readIntrospectionSnapshot()
      const job = jobs.find((candidate) => candidate.id === opts.id)
      return job ? [toRecentJob(job, classifyJob(job, leasedJobIds, Date.now()))] : []
    }

    if (opts.state === 'completed' || opts.state === 'failed') return []
    const cappedLimit = resolveWindowSize(opts.limit, DEFAULT_RECENT_JOBS_LIMIT, MAX_RECENT_JOBS_LIMIT)
    if (cappedLimit === 0) return []
    const boundedOffset = resolveOffset(opts.offset)

    const { jobs, leasedJobIds } = await readIntrospectionSnapshot()
    const now = Date.now()
    const result: RecentJob[] = []
    let skipped = 0
    // Newest-first, mirroring the async strategy's ordering contract: walk the append-ordered file backwards.
    for (let index = jobs.length - 1; index >= 0 && result.length < cappedLimit; index--) {
      const job = jobs[index]
      const state = classifyJob(job, leasedJobIds, now)
      if (opts.state && state !== opts.state) continue
      if (opts.type && resolveJobType(job) !== opts.type) continue
      if (skipped < boundedOffset) {
        skipped++
        continue
      }
      result.push(toRecentJob(job, state))
    }
    return result
  }

  return {
    name,
    strategy: 'local',
    enqueue,
    process,
    clear: () => payloadCodec.admit(baseDir, clear),
    removeQueuedJobsByScope: scope => payloadCodec.admit(baseDir, () => removeQueuedJobsByScope(scope)),
    pruneFailed: options => payloadCodec.admit(baseDir, () => pruneFailed(options)),
    close,
    getJobCounts,
    getProcessingStats,
    getInFlightJobsSummary,
    getRecentJobs,
  }
}
