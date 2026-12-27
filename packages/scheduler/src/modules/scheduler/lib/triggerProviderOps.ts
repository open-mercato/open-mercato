import { bullMQOptions } from '@open-mercato/queue/bullmqOptions'
import { resolveQueueRedisConnection } from '@open-mercato/queue/factory'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  getActiveSchedulerTriggerProvider,
  resolveSchedulerTriggerProviderForOperations,
  type SchedulerExecutionRecord,
  type SchedulerProviderNextRun,
  type SchedulerQueueJobInspection,
} from '../../../trigger-provider.js'

const logger = createLogger('scheduler').child({ component: 'trigger-ops' })

export interface CompatBullJobScheduler {
  key: string
  name: string
  id?: string | null
  next?: number | null
  pattern?: string | null
  every?: number | null
  tz?: string | null
}

export interface CompatBullRepeatableJob {
  key: string
  name: string
  id?: string | null
}

export interface CompatBullRepeatOptions {
  tz?: string
  pattern?: string
  every?: number
}

export interface CompatBullExecutionJob {
  id?: string
  name?: string
  data?: unknown
  progress?: unknown
  returnvalue?: unknown
  failedReason?: string | null
  stacktrace?: string[] | null
  attemptsMade?: number
  timestamp?: number
  processedOn?: number | null
  finishedOn?: number | null
  getState(): Promise<string>
}

export interface CompatBullQueue {
  add(name: string, data: unknown, opts?: Record<string, unknown>): Promise<unknown>
  getRepeatableJobs?(): Promise<CompatBullRepeatableJob[]>
  removeRepeatableByKey?(key: string): Promise<boolean>
  upsertJobScheduler?(
    id: string,
    repeatOptions: CompatBullRepeatOptions,
    jobTemplate: { name: string; data: unknown; opts: Record<string, unknown> },
  ): Promise<unknown>
  getJobScheduler?(id: string): Promise<CompatBullJobScheduler | undefined>
  getJobSchedulers?(): Promise<CompatBullJobScheduler[]>
  removeJobScheduler?(id: string): Promise<boolean>
  getCompleted?(start: number, end: number): Promise<CompatBullExecutionJob[]>
  getFailed?(start: number, end: number): Promise<CompatBullExecutionJob[]>
  getActive?(start: number, end: number): Promise<CompatBullExecutionJob[]>
  getWaiting?(start: number, end: number): Promise<CompatBullExecutionJob[]>
  getDelayed?(start: number, end: number): Promise<CompatBullExecutionJob[]>
  getJob?(jobId: string): Promise<CompatBullExecutionJob | undefined>
  getJobLogs?(jobId: string): Promise<{ logs?: string[] }>
  on?(event: 'error', listener: (error: Error) => void): unknown
  close(): Promise<void>
  disconnect?(): Promise<void>
}

/**
 * Single compatibility seam for opening a BullMQ queue when no explicit
 * scheduler trigger provider package was registered in the process.
 */
export async function openCompatBullmqQueue(queueName = 'scheduler-execution'): Promise<CompatBullQueue> {
  let Queue: new (name: string, opts: { connection: unknown }) => unknown
  try {
    const bullmq = await import('bullmq')
    Queue = bullmq.Queue as unknown as new (name: string, opts: { connection: unknown }) => unknown
  } catch {
    throw new Error('[internal] BullMQ is required for async scheduler. Install it with: npm install bullmq')
  }
  return new Queue(queueName, bullMQOptions({
    connection: resolveQueueRedisConnection(),
  })) as unknown as CompatBullQueue
}

<<<<<<< HEAD
=======
const ACTIVE_JOB_READ_TIMEOUT = Symbol('scheduler.active_job_read_timeout')

/**
 * Inspects BullMQ state for running broker jobs.
 *
 * Returns `null` when Redis is unreachable or times out so callers keep rows
 * as `running` instead of falsely marking them `execution_result_unknown`.
 */
export async function readActiveSchedulerQueueJobs(jobIds: string[]): Promise<Set<string> | null> {
  let connection: Redis | undefined
  let queue: Queue | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const [{ Queue }, { default: Redis }] = await Promise.all([import('bullmq'), import('ioredis')])
    connection = new Redis({
      ...resolveQueueRedisConnection(),
      lazyConnect: true,
      retryStrategy: () => null,
      disconnectTimeout: 0,
    })
    queue = new Queue('scheduler-execution', bullMQOptions({ connection, skipMetasUpdate: true }))
    queue.on('error', () => undefined)
    const getState = queue.getJobState.bind(queue)
    const read = Promise.all(jobIds.map(async (id) => {
      return await getState(id) === 'active' ? id : null
    }))
    // Prevent unhandledRejection when deadline wins and connection.disconnect() rejects in-flight reads.
    void read.catch(() => undefined)
    const deadline = new Promise<typeof ACTIVE_JOB_READ_TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(ACTIVE_JOB_READ_TIMEOUT), 1_500)
    })
    const active = await Promise.race([read, deadline])
    if (active === ACTIVE_JOB_READ_TIMEOUT) {
      const timeoutError = new Error('[internal] Timed out reading active BullMQ scheduler jobs')
      logger.warn('Timed out reading active BullMQ scheduler jobs', { count: jobIds.length })
      reportTelemetryError(timeoutError, {
        module: 'scheduler',
        code: 'scheduler.broker_state_read_failed',
        attributes: { timedOut: true, jobCount: jobIds.length },
      })
      return null
    }
    return new Set(active.filter((id): id is string => id !== null))
  } catch (error) {
    logger.warn('Failed to read active BullMQ scheduler jobs', { count: jobIds.length, err: error })
    reportTelemetryError(error, {
      module: 'scheduler',
      code: 'scheduler.broker_state_read_failed',
      attributes: { timedOut: false, jobCount: jobIds.length },
    })
    return null
  } finally {
    clearTimeout(timer)
    connection?.disconnect()
    void queue?.close().catch(() => undefined)
  }
}

>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
export async function readTriggerProviderNextRun(
  scheduleId: string,
  timeoutMs: number,
): Promise<SchedulerProviderNextRun | null> {
  const provider = getActiveSchedulerTriggerProvider()
    ?? await resolveSchedulerTriggerProviderForOperations().catch(() => null)
  if (provider) {
    return provider.getNextRun({ scheduleId }, { timeoutMs })
  }

  const queue = await openCompatBullmqQueue('scheduler-execution')
  let lastConnectionError: Error | undefined
  queue.on?.('error', (error) => {
    lastConnectionError = error
  })

  let timer: NodeJS.Timeout | undefined
  let timedOut = false
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      reject(new Error(
        `[internal] Timed out after ${timeoutMs}ms reading the BullMQ job scheduler`,
        lastConnectionError ? { cause: lastConnectionError } : undefined,
      ))
    }, timeoutMs)
  })

  const read = (async (): Promise<SchedulerProviderNextRun | null> => {
    try {
      if (typeof queue.getJobScheduler !== 'function') return null
      const state = await queue.getJobScheduler(`schedule-${scheduleId}`)
      if (!state || typeof state.next !== 'number' || !Number.isFinite(state.next)) return null
      return {
        nextRunAt: new Date(state.next),
        ...(typeof state.pattern === 'string' ? { pattern: state.pattern } : {}),
        ...(typeof state.every === 'number' ? { every: state.every } : {}),
        ...(typeof state.tz === 'string' ? { timezone: state.tz } : {}),
      }
    } finally {
      await queue.close().catch((error: unknown) => {
        logger.debug('Failed to close the BullMQ queue after reading the job scheduler', { scheduleId, err: error })
      })
    }
  })()
  void read.catch(() => undefined)

  try {
    return await Promise.race([read, deadline])
  } catch (error) {
    if (timedOut) {
      queue.close().catch(() => undefined)
      queue.disconnect?.().catch(() => undefined)
    }
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function listScheduleExecutions(options: {
  scheduleId: string
  limit: number
}): Promise<SchedulerExecutionRecord[]> {
  const provider = getActiveSchedulerTriggerProvider()
    ?? await resolveSchedulerTriggerProviderForOperations().catch(() => null)
  if (provider?.listExecutions) {
    return provider.listExecutions(options)
  }

  const queue = await openCompatBullmqQueue('scheduler-execution')
  try {
    const scanEnd = Math.min(500, Math.max(options.limit * 10, 100)) - 1
    const [completed, failed, active, waiting, delayed] = await Promise.all([
      queue.getCompleted?.(0, scanEnd) ?? [],
      queue.getFailed?.(0, scanEnd) ?? [],
      queue.getActive?.(0, scanEnd) ?? [],
      queue.getWaiting?.(0, scanEnd) ?? [],
      queue.getDelayed?.(0, scanEnd) ?? [],
    ])

    const allJobs = [...completed, ...failed, ...active, ...waiting, ...delayed]
    type BullJobData = {
      payload?: { scheduleId?: string; triggerType?: string; triggeredByUserId?: string }
      scheduleId?: string
      triggerType?: string
      triggeredByUserId?: string
    }

    const filteredJobs = allJobs
      .filter((job) => {
        const data = job.data as BullJobData | undefined
        return data?.payload?.scheduleId === options.scheduleId || data?.scheduleId === options.scheduleId
      })
      .sort((a, b) => (b.processedOn ?? b.timestamp ?? 0) - (a.processedOn ?? a.timestamp ?? 0))
      .slice(0, options.limit)

    const jobsWithState = await Promise.all(
      filteredJobs.map(async (job): Promise<SchedulerExecutionRecord> => {
        const state = await job.getState()
        const data = job.data as BullJobData | undefined
        const rawTriggerType = data?.payload?.triggerType || data?.triggerType
        return {
          id: String(job.id ?? ''),
          scheduleId: String(data?.payload?.scheduleId || data?.scheduleId || options.scheduleId),
          startedAt: job.processedOn
            ? new Date(job.processedOn).toISOString()
            : new Date(job.timestamp ?? Date.now()).toISOString(),
          finishedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
          status: state === 'completed'
            ? 'completed'
            : state === 'failed'
              ? 'failed'
              : state === 'active'
                ? 'running'
                : 'waiting',
          triggerType: rawTriggerType === 'manual' ? 'manual' : 'scheduled',
          triggeredByUserId: data?.payload?.triggeredByUserId || data?.triggeredByUserId || null,
          errorMessage: job.failedReason || null,
          errorStack: Array.isArray(job.stacktrace) ? job.stacktrace.join('\n') : null,
          durationMs: job.finishedOn && job.processedOn ? job.finishedOn - job.processedOn : null,
          queueJobId: String(job.id ?? ''),
          queueName: 'scheduler-execution',
          attemptsMade: job.attemptsMade ?? 0,
          result: job.returnvalue ?? null,
        }
      }),
    )

    jobsWithState.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
    return jobsWithState
  } finally {
    await queue.close()
  }
}

export async function inspectSchedulerQueueJob(options: {
  queueName: string
  jobId: string
  authorize?: (jobData: unknown) => Promise<boolean>
}): Promise<SchedulerQueueJobInspection | null> {
  const provider = getActiveSchedulerTriggerProvider()
    ?? await resolveSchedulerTriggerProviderForOperations().catch(() => null)
  if (provider?.inspectQueueJob) {
    return provider.inspectQueueJob(options)
  }

  const queue = await openCompatBullmqQueue(options.queueName)
  try {
    const job = await queue.getJob?.(options.jobId)
    if (!job) return null
    if (options.authorize && !(await options.authorize(job.data))) {
      return null
    }
    const state = await job.getState()
    const logs = await queue.getJobLogs?.(options.jobId)
    return {
      id: String(job.id ?? options.jobId),
      name: String(job.name ?? ''),
      data: job.data,
      state,
      progress: typeof job.progress === 'number' ? job.progress : null,
      returnvalue: job.returnvalue ?? null,
      failedReason: job.failedReason ?? null,
      stacktrace: Array.isArray(job.stacktrace) ? job.stacktrace : null,
      attemptsMade: job.attemptsMade ?? 0,
      processedOn: job.processedOn ? new Date(job.processedOn).toISOString() : null,
      finishedOn: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
      logs: logs?.logs ?? [],
    }
  } finally {
    await queue.close()
  }
}
