/**
 * Queue Package Type Definitions
 *
 * Provides type-safe abstractions for multi-strategy job queues.
 */

// ============================================================================
// Core Job Types
// ============================================================================

/**
 * Represents a job stored in the queue.
 * @template T - The payload type for this job
 */
export type QueuedJob<T = unknown> = {
  /** Unique identifier for the job */
  id: string
  /** The job payload data */
  payload: T
  /** ISO timestamp when the job was created */
  createdAt: string
  /** Optional metadata for the job */
  metadata?: Record<string, unknown>
}

/**
 * Context provided to job handlers during processing.
 */
export type JobContext = {
  /** Unique identifier of the current job */
  jobId: string
  /** Current attempt number (1-based) */
  attemptNumber: number
  /** Name of the queue being processed */
  queueName: string
  /** Optional non-sensitive progress to retain in job.metadata.retryState on the next attempt. */
  saveRetryState?: (state: Record<string, unknown>) => Promise<void>
}

/**
 * Handler function that processes jobs from the queue.
 * @template T - The payload type this handler expects
 */
export type JobHandler<T = unknown> = (
  job: QueuedJob<T>,
  ctx: JobContext
) => Promise<void> | void

// ============================================================================
// Strategy Types
// ============================================================================

/** Available queue strategy types */
export type QueueStrategyType = 'local' | 'async'

/**
 * Options for local (file-based) queue strategy.
 */
export type LocalQueueOptions<T = unknown> = {
  /**
   * Derives a coalescing key from every payload this queue enqueues, so no call site has to
   * remember to pass one. An explicit `EnqueueOptions.coalesce` overrides it.
   */
  coalesceBy?: CoalesceKeyResolver<T>
  /** Base directory for queue files. Defaults to QUEUE_BASE_DIR or '.mercato/queue' */
  baseDir?: string
  /** Number of concurrent job processors. Defaults to 1 */
  concurrency?: number
  /** Polling interval in milliseconds while work is queued. Idle safety polling uses at least 5000 ms. Defaults to 1000. */
  pollInterval?: number
}

/**
 * Redis connection options for async strategy.
 */
export type RedisConnectionOptions = {
  /** Redis connection URL (e.g., redis://localhost:6379) */
  url?: string
  /** Redis host */
  host?: string
  /** Redis port */
  port?: number
  /** Redis username */
  username?: string
  /** Redis password */
  password?: string
  /** Redis database number */
  db?: number
  /** TLS configuration for rediss / encrypted Redis */
  tls?: Record<string, unknown>
  /** IP family used by Redis DNS resolution */
  family?: number
}

/**
 * Options for async (BullMQ) queue strategy.
 */
export type AsyncQueueOptions<T = unknown> = {
  /**
   * Derives a coalescing key from every payload this queue enqueues, so no call site has to
   * remember to pass one. An explicit `EnqueueOptions.coalesce` overrides it.
   */
  coalesceBy?: CoalesceKeyResolver<T>
  /** Redis connection configuration */
  connection?: RedisConnectionOptions
  /** Number of concurrent job processors. Defaults to 1 */
  concurrency?: number
  /** Number of attempts for newly enqueued jobs. Defaults to 3. */
  attempts?: number
  /** How long a job lock is held before the job counts as stalled, in ms. Defaults to 30000. */
  lockDuration?: number
  /** Number of stalled-job recoveries BullMQ permits before failing a job. Defaults to 1. */
  maxStalledCount?: number
  /**
   * Called when the queue permanently gives up on a job WITHOUT its handler having run.
   *
   * Why this cannot be left to the handler: a queue may destroy a job before ever calling the
   * processor — the usual cause is a job redelivered once too often, past `maxStalledCount`. The
   * handler then never runs, never throws and never learns, and any state it created on enqueue (a
   * run row, a progress record) is orphaned in whatever "in progress" state it was left in, with
   * nothing to correct it.
   *
   * Contract:
   * - Fires **only** for a job the queue abandoned before its handler ran. It is deliberately not a
   *   general "job failed" hook: a handler that ran and threw owns its own outcome and has already
   *   had the chance to record it. Reporting both would double-report and would hide the difference
   *   between "the work failed" and "the work never started".
   * - **At-least-once, where the backend allows it.** The strategy reports as soon as it observes
   *   the abandonment, and also sweeps the backend's dead-job records — on worker start, then
   *   periodically — for reports that were never acknowledged. A report is acknowledged only after
   *   this callback returns, so a callback that threw or a process that died mid-report is retried
   *   by a later sweep. The callback MUST therefore be idempotent, and MUST tolerate a payload it
   *   does not recognise. Residual loss is still possible when the backend evicts its dead-job
   *   records before any sweep sees them; state that absolutely must never be stranded should also
   *   have a staleness check of its own at the domain level.
   * - Not every strategy can implement it — the local strategy runs handlers in-process, so no queue
   *   outlives a handler to abandon its job.
   *
   * Backend specifics (which failures count as abandonment, and how they are detected) belong to the
   * strategy; see `strategies/async.ts`.
   */
  onJobAbandoned?: (payload: unknown, info: AbandonedJobInfo) => void | Promise<void>
}

/** What the queue can say about a job it gave up on. */
export type AbandonedJobInfo = {
  /** The queue driver's own job id, or null when it did not supply one. */
  jobId: string | null
  /** The failure the queue recorded, e.g. 'job stalled more than allowable limit'. */
  reason: string
}

/**
 * Conditional options type based on strategy.
 * Local strategy gets file options, async gets Redis options.
 */
export type QueueOptions<S extends QueueStrategyType, T = unknown> = S extends 'async'
  ? AsyncQueueOptions<T>
  : LocalQueueOptions<T>

/**
 * Collapses repeated enqueues of the same logical work into a single job.
 *
 * The guarantee, which holds however many enqueues arrive: **the last one always gets a run that
 * sees it.** Enqueues that arrive while a job for the key is merely waiting add nothing — that job
 * has not read anything yet, so it will observe their writes. Enqueues that arrive while a job for
 * the key is *running* are parked, and exactly one follow-up run starts when it finishes, carrying
 * the latest payload. At most one active plus one waiting job exists per key at any time.
 *
 * Ten triggers in a burst therefore produce at most two runs rather than ten, and none of them is
 * lost. Keying it on the entity being recomputed is what makes that useful:
 *
 * ```typescript
 * await queue.enqueue({ orderId }, { coalesce: { key: `order-totals:${orderId}` } })
 * ```
 *
 * The word is deliberate. This is not "deduplication" in the drop-the-duplicate sense that SQS FIFO
 * and Cloud Tasks mean, and that BullMQ's bare `deduplication: { id }` does: there, an enqueue
 * landing mid-run is discarded, the running job finishes on input that predates it, and the
 * recomputed state stays stale until some unrelated trigger happens along. That mode is not exposed
 * here — the loss is silent, and the run it saves is a run this package already requires workers to
 * tolerate (see the idempotency rule in the package's AGENTS.md). Should a caller ever genuinely
 * want it, adding an opt-out field is additive.
 */
export type CoalesceOptions = {
  /** Coalescing key, scoped to one queue. Key it on the entity the job acts on. */
  key: string
}

/**
 * Derives a coalescing key from a job's payload, set once when the queue is built.
 *
 * Return `null` or `undefined` to leave a payload uncoalesced.
 */
export type CoalesceKeyResolver<T = unknown> = (payload: T) => string | null | undefined

/**
 * Optional job scheduling options.
 */
export type EnqueueOptions = {
  /**
   * Delay job execution by this many milliseconds.
   */
  delayMs?: number
  /** Deduplicates while this ID remains queued, active, or retained by the strategy. Reuse after an uncertain outcome. */
  jobId?: string
  /** Positive publication deadline in milliseconds. Expiry does not cancel a late backend write. */
  timeoutMs?: number
  /**
   * Payload-free job type recorded on the job envelope (`metadata.jobType`) so the
   * queue status dashboard can filter by it without reading business data. Defaults
   * to the producer's own `payload.jobType` string when the payload carries one.
   */
  jobType?: string
  /**
   * Collapse this enqueue into outstanding work sharing the same key.
   *
   * Overrides the queue's own `coalesceBy`, if it has one. Best-effort per strategy: an
   * implementation that does not honour coalescing MUST still enqueue the job. Degrading toward a
   * duplicate run is acceptable; dropping one is not.
   *
   * **Combined with `delayMs`**, the two options interact, and the strategies differ:
   *
   * - **Local** takes the *earlier* of the two moments. A coalesced enqueue can pull a delayed twin
   *   forward, but collapsing never pushes a run later than the schedule an enqueue was given. The
   *   asymmetry is the one the whole feature rests on: an early run costs milliseconds, a deferred
   *   one silently leaves state wrong for the length of the delay.
   * - **Async** inherits BullMQ, which discards the colliding add outright, so the surviving job
   *   keeps its own schedule — an immediate enqueue collapsed into a delayed twin *is* deferred
   *   until that twin's delay elapses. Nothing is lost, and the parked-follow-up path is unaffected;
   *   only the moment moves.
   *
   * So do not use `delayMs` to schedule work on a coalesced key — a burst's effective delay is not
   * well-defined across strategies. Give delayed work its own key, or no key at all.
   */
  coalesce?: CoalesceOptions
}

// ============================================================================
// Process Types
// ============================================================================

/**
 * Options for the process operation.
 */
export type ProcessOptions = {
  /** Maximum number of jobs to process (local strategy only) */
  limit?: number
}

/**
 * Result returned after processing jobs.
 */
export type ProcessResult = {
  /** Number of jobs successfully processed */
  processed: number
  /** Number of jobs that failed */
  failed: number
  /** ID of the last processed job */
  lastJobId?: string
}

export type QueueJobScope = {
  tenantId: string
  organizationId?: string | null
  jobTypes?: readonly string[]
}

/**
 * Options for pruning expired failed queue artifacts (`Queue.pruneFailed`).
 */
export type PruneFailedOptions = {
  /** When true, inspects and reports eligible entries without deleting anything. */
  dryRun?: boolean
  /**
   * Override the retention window in hours (`0` or `null` disables age-based pruning).
   * Omit to read `QUEUE_FAILED_JOB_RETENTION_HOURS` (default 168 hours).
   */
  retentionHours?: number | null
  /** Reference wall-clock time for cutoff calculation (defaults to `new Date()`). */
  now?: Date
  /** Maximum candidate entries to scan in one bounded sweep (defaults to 5000). */
  maxScan?: number
  /** Maximum wall-clock duration in milliseconds for one bounded sweep (defaults to 30000). */
  timeBudgetMs?: number
}

/**
 * Summary returned by `Queue.pruneFailed`.
 */
export type PruneFailedResult = {
  /** Queue name that was swept. */
  queue: string
  /** Strategy that performed the sweep. */
  strategy: QueueStrategyType
  /** Effective retention window in hours, or `null` when age-based pruning is disabled (`0`). */
  retentionHours: number | null
  /** ISO cutoff timestamp used for eligibility, or `null` when disabled. */
  cutoff: string | null
  /** Whether the sweep ran in dry-run mode (no removals performed). */
  dryRun: boolean
  /** Number of candidate entries (failed jobs or owned quarantine files) inspected. */
  scanned: number
  /** Number of inspected entries older than the cutoff and eligible for removal. */
  eligible: number
  /** Number of entries actually removed (`0` on dry-run or when disabled). */
  removed: number
  /** Number of old entries preserved because they are unacknowledged abandoned jobs. */
  skippedUnacknowledgedAbandoned: number
  /** True when the sweep stopped early due to `maxScan`, `timeBudgetMs`, or shutdown. */
  truncated: boolean
}

// ============================================================================
// Introspection Types (Queue Status Dashboard — payload-free unless noted)
// ============================================================================

/**
 * Sanitized record of a recently failed job. Intentionally OMITS `job.data` /
 * payload — this is the Tier 1 (broadly-accessible) status surface's contract.
 */
export type FailedJobSummary = {
  id: string
  queue: string
  /** Payload-free job type (`metadata.jobType` / `payload.jobType`), when the producer supplied one. */
  type?: string
  /** Best-effort worker id, when derivable from the job's own metadata. */
  workerId?: string
  /**
   * Stable, safe failure code (see `classifyFailureReason`). The raw failure text is
   * NEVER part of this broadly-accessible contract — it can echo tenant data or
   * credentials from the handler's exception and is only readable via
   * `getRecentJobs` (Tier 2: tenant-filtered, redacted, audited).
   */
  errorCode?: string
  attemptsMade?: number
  /** Epoch ms. */
  failedAt?: number
}

/** Bounded-sample processing-time metrics for one queue. Durations/timestamps only, no `data`. */
export type QueueProcessingStats = {
  /** How many completed jobs were actually sampled to compute this. */
  sampleSize: number
  /** Duration of the most recently completed job (finishedOn − processedOn), ms. */
  lastProcessingMs?: number
  /** Mean processing duration over the sample, ms. */
  avgProcessingMs?: number
  /** Tail latency over the sample, ms. */
  p95ProcessingMs?: number
  /** Mean queue latency over the sample (processedOn − timestamp), ms. */
  avgWaitMs?: number
  /** Epoch ms of the newest completed job in the sample. */
  lastCompletedAt?: number
  fidelity?: 'exact' | 'partial'
}

/**
 * Sanitized record of an in-flight (active) or queued (waiting/delayed) job, with
 * server-computed timing. Intentionally OMITS `job.data` / payload.
 */
export type InFlightJobSummary = {
  id: string
  queue: string
  /** Payload-free job type (`metadata.jobType` / `payload.jobType`), when the producer supplied one. */
  type?: string
  workerId?: string
  state: 'active' | 'waiting' | 'delayed'
  /** Epoch ms the job was enqueued (job.timestamp). */
  enqueuedAt?: number
  /** Epoch ms the job started processing (job.processedOn) — active only. */
  startedAt?: number
  /** now − startedAt — how long an ACTIVE job has been processing, ms. */
  runningMs?: number
  /** now − enqueuedAt — how long a WAITING/DELAYED job has been queued, ms. */
  ageMs?: number
  attemptsMade?: number
}

/**
 * A job INCLUDING its raw payload — Tier 2 (privileged) only. Redaction and
 * tenant filtering are the CALLER's responsibility (`configs/lib/queue-job-inspector.ts`),
 * never this package's — the queue itself stays a dumb transport.
 */
export type RecentJob = {
  id: string
  queue: string
  state?: string
  type?: string
  attemptsMade?: number
  timestamp?: number
  processedOn?: number
  finishedOn?: number
  failedReason?: string
  /** RAW payload. Callers MUST tenant-filter + redact before this leaves the server. */
  data: unknown
}

// ============================================================================
// Queue Interface
// ============================================================================

/**
 * Main queue interface that all strategies must implement.
 * @template T - The payload type for jobs in this queue
 */
export interface Queue<T = unknown> {
  /** Name of this queue */
  readonly name: string
  /** Strategy type used by this queue */
  readonly strategy: QueueStrategyType

  /**
   * Add a job to the queue.
   * @param data - The job payload
   * @param options - Optional scheduling options
   * @returns Promise resolving to the job ID
   */
  enqueue(data: T, options?: EnqueueOptions): Promise<string>

  /**
   * Process jobs from the queue.
   *
   * For local strategy: processes jobs synchronously and returns result with counts.
   * For async strategy: starts a worker and returns sentinel result (processed=-1).
   *
   * @param handler - Function to handle each job
   * @param options - Processing options
   * @returns ProcessResult with counts (or sentinel for async worker mode)
   */
  process(handler: JobHandler<T>, options?: ProcessOptions): Promise<ProcessResult>

  /**
   * Remove all jobs from the queue.
   * @returns Promise with count of removed jobs
   */
  clear(): Promise<{ removed: number }>

  /**
   * Remove queued jobs whose payload belongs to the provided tenant/org scope.
   * Active jobs are not forcibly terminated; callers should rely on their own
   * cancellation/heartbeat contracts for in-flight work.
   */
  removeQueuedJobsByScope?(scope: QueueJobScope): Promise<{ removed: number }>

  /**
   * Prune expired failed artifacts according to `QUEUE_FAILED_JOB_RETENTION_HOURS`.
   *
   * - Async (BullMQ): removes failed jobs whose `finishedOn` is older than the retention cutoff,
   *   skipping unacknowledged abandoned jobs (`metadata.abandonReportedAt` absent) and preserving
   *   pending, active, delayed/retryable, and completed jobs.
   * - Local: deletes owned `queue.corrupted.*.json` quarantine files in this queue's directory
   *   whose modification time is older than the retention cutoff.
   * - Returns a no-op result (`removed: 0`) when retention is set to `0` (count-only mode).
   */
  pruneFailed?(options?: PruneFailedOptions): Promise<PruneFailedResult>

  /**
   * Close the queue and release resources.
   */
  close(): Promise<void>

  /**
   * Get current job counts by status.
   * For async strategy: returns counts from BullMQ.
   * For local strategy: waiting/completed based on last processed ID.
   */
  getJobCounts(): Promise<{
    waiting: number
    active: number
    completed: number
    failed: number
    /**
     * Optional (#3105). Omitted by a strategy that cannot supply it — the local
     * strategy keeps no delayed-job state, so this is async-only today.
     */
    delayed?: number
  }>

  // ---------------------------------------------------------------------
  // Optional introspection (Queue Status Dashboard, #3105) — all additive.
  // Every method below is payload-free EXCEPT getRecentJobs, which is the
  // privileged, separately-gated Tier 2 Job Inspector contract.
  // ---------------------------------------------------------------------

  /**
   * Bounded, payload-free summary of recent failed jobs. A strategy that keeps
   * no retained failed-job store (the local strategy) leaves this unimplemented;
   * the snapshot builder then falls back to counts-only.
   */
  getFailedJobsSummary?(limit: number, offset?: number, opts?: { type?: string }): Promise<FailedJobSummary[]>

  /**
   * Processing-time metrics derived from a bounded, newest-first sample of
   * recently completed jobs. Payload-free — only the job's own timestamp fields
   * are read. The async strategy retains a small bounded window of completed
   * jobs (payload reduced to ownership + type) so this sample exists.
   */
  getProcessingStats?(opts?: { type?: string; sampleSize?: number }): Promise<QueueProcessingStats>

  /**
   * A small, bounded, payload-free window of in-flight (active) or queued
   * (waiting/delayed) jobs with server-computed timing, so stuck or slow jobs
   * are visible without enumerating the queue. Oldest / next-to-run first.
   * A `limit` of zero (or less) yields an empty window. A strategy that cannot
   * serve the read within its bounds throws `QueueIntrospectionUnavailableError`.
   */
  getInFlightJobsSummary?(opts: {
    state?: 'active' | 'waiting' | 'delayed'
    type?: string
    limit: number
  }): Promise<InFlightJobSummary[]>

  /**
   * Tier 2 (privileged) ONLY. Returns full jobs INCLUDING raw payload — never
   * call this from a broadly-accessible surface. Supports a bounded last-X
   * window (newest first, merged across states when `state` is omitted), or a
   * single job by `id` (the click-through path from a Tier 1 row). The returned
   * `state` is the job's actual state, never the caller's query. A strategy that
   * does not retain a requested state returns an empty list for it.
   */
  getRecentJobs?(opts: {
    state?: 'waiting' | 'active' | 'completed' | 'failed' | 'delayed'
    type?: string
    id?: string
    limit: number
    offset?: number
  }): Promise<RecentJob[]>
}

// ============================================================================
// Factory Types
// ============================================================================

/**
 * Discriminated union for queue creation options.
 */
export type CreateQueueConfig<S extends QueueStrategyType = QueueStrategyType, T = unknown> =
  S extends 'async'
    ? { strategy: 'async' } & AsyncQueueOptions<T>
    : { strategy: 'local' } & LocalQueueOptions<T>

/**
 * Factory function signature for creating queues.
 */
export type CreateQueueFn = <T = unknown>(
  name: string,
  strategy: QueueStrategyType,
  options?: QueueOptions<QueueStrategyType, T>
) => Queue<T>

// ============================================================================
// Worker Discovery Types
// ============================================================================

/**
 * Metadata exported by worker files for auto-discovery.
 *
 * @example
 * ```typescript
 * // src/modules/example/workers/my-queue.ts
 * export const metadata: WorkerMeta = {
 *   queue: 'my-queue',
 *   concurrency: 5,
 * }
 * ```
 */
export type WorkerMeta = {
  /** Queue name this worker processes */
  queue: string
  /** Optional unique identifier (defaults to <module>:workers:<filename>) */
  id?: string
  /** Worker concurrency (default: 1) */
  concurrency?: number
  /** How long a job lock is held before the job counts as stalled, in ms. */
  lockDuration?: number
  /** Number of stalled-job recoveries BullMQ permits before failing a job. */
  maxStalledCount?: number
  /**
   * Called when the queue abandons one of this worker's jobs without running the handler.
   *
   * Declared here rather than on the producing queue because the worker is the side that must hear
   * it: the event being reported is a worker restart, and the process that restarts never
   * constructs the enqueueing queue. See `AsyncQueueOptions.onJobAbandoned` for the contract.
   */
  onJobAbandoned?: AsyncQueueOptions['onJobAbandoned']
  /**
   * Opt-in flag allowing this queue to be selected as a user-facing scheduler
   * target. Internal and system-only workers (webhook processors, indexers,
   * bulk operations) must leave it unset — they stay undiscoverable by the
   * scheduler job API.
   */
  schedulerSafe?: boolean
  /**
   * Creator features a principal must hold (on top of scheduler.jobs.manage)
   * to schedule onto this worker's queue. Only read when schedulerSafe is set.
   */
  schedulerRequiredFeatures?: string[]
}

/**
 * Descriptor for a discovered and registered worker.
 * @template T - The job payload type this worker handles
 */
export type WorkerDescriptor<T = unknown> = {
  /** Unique identifier for this worker */
  id: string
  /** Queue name to process */
  queue: string
  /** Handler function */
  handler: JobHandler<T>
  /** Concurrency level */
  concurrency: number
  /** How long a job lock is held before the job counts as stalled, in ms. */
  lockDuration?: number
  /** Number of stalled-job recoveries BullMQ permits before failing a job. */
  maxStalledCount?: number
  /** Called when the queue abandons one of this worker's jobs without running the handler. */
  onJobAbandoned?: AsyncQueueOptions['onJobAbandoned']
}
