import { bullMQOptions } from '@open-mercato/queue/bullmqOptions'
import { resolveQueueRedisConnection } from '@open-mercato/queue/factory'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { parseCronExpression } from '@open-mercato/scheduler/modules/scheduler/lib/cronParser'
import { resolveScheduleIntervalMs } from '@open-mercato/scheduler/modules/scheduler/lib/intervalParser'
import {
  SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
  type SchedulerExecutionRecord,
  type SchedulerProviderNextRun,
  type SchedulerQueueJobInspection,
  type SchedulerScheduleRef,
  type SchedulerTimingChange,
  type SchedulerTimingProjection,
  type SchedulerTriggerHealthSnapshot,
  type SchedulerTriggerProvider,
  type SchedulerTriggerProviderDefinition,
} from '@open-mercato/scheduler/trigger-provider'
import packageJson from '../package.json' with { type: 'json' }

const logger = createLogger('scheduler').child({ component: 'trigger-bullmq' })

const bullmqFailureMessages = {
  'scheduler.bullmq_health_check_failed': '[internal] BullMQ trigger provider health check failed',
  'scheduler.bullmq_close_failed': '[internal] Failed to close BullMQ trigger provider queue',
} as const

function reportBullmqFailure(code: keyof typeof bullmqFailureMessages, attributes?: { timedOut: boolean }): void {
  try {
    getTelemetryRuntime()?.reportError(new Error(bullmqFailureMessages[code]), {
      module: 'scheduler',
      code,
      attributes,
    })
  } catch {
    // A telemetry provider failure must not change provider health or shutdown.
  }
}

export const BULLMQ_SCHEDULER_QUEUE_NAME = 'scheduler-execution'
export const DEFAULT_BULLMQ_NEXT_RUN_TIMEOUT_MS = 2000
export const DEFAULT_BULLMQ_HEALTH_TIMEOUT_MS = 3000

interface BullJobScheduler {
  key: string
  name: string
  id?: string | null
  next?: number | null
  pattern?: string | null
  every?: number | null
  tz?: string | null
}

interface BullRepeatableJob {
  key: string
  name: string
  id?: string | null
}

interface BullRepeatOptions {
  tz?: string
  pattern?: string
  every?: number
}

interface BullExecutionJob {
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

interface BullQueueLike {
  client?: Promise<{ ping?: () => Promise<string> }>
  add(name: string, data: unknown, opts?: Record<string, unknown>): Promise<unknown>
  getRepeatableJobs?(): Promise<BullRepeatableJob[]>
  removeRepeatableByKey?(key: string): Promise<boolean>
  upsertJobScheduler?(
    id: string,
    repeatOptions: BullRepeatOptions,
    jobTemplate: { name: string; data: unknown; opts: Record<string, unknown> },
  ): Promise<unknown>
  getJobScheduler?(id: string): Promise<BullJobScheduler | undefined>
  getJobSchedulers?(): Promise<BullJobScheduler[]>
  removeJobScheduler?(id: string): Promise<boolean>
  getCompleted?(start: number, end: number): Promise<BullExecutionJob[]>
  getFailed?(start: number, end: number): Promise<BullExecutionJob[]>
  getActive?(start: number, end: number): Promise<BullExecutionJob[]>
  getWaiting?(start: number, end: number): Promise<BullExecutionJob[]>
  getDelayed?(start: number, end: number): Promise<BullExecutionJob[]>
  getJob?(jobId: string): Promise<BullExecutionJob | undefined>
  getJobLogs?(jobId: string): Promise<{ logs?: string[] }>
  on?(event: 'error', listener: (error: Error) => void): unknown
  close(): Promise<void>
  disconnect?(): Promise<void>
}

type BullJobSchedulerQueue = BullQueueLike & Required<Pick<
  BullQueueLike,
  'upsertJobScheduler' | 'getJobSchedulers' | 'removeJobScheduler'
>>

export interface BullmqTriggerProviderSettings {
  queueName?: string
  connection?: Record<string, unknown>
}

const JOB_RETENTION_OPTIONS = {
  removeOnComplete: {
    age: 86400 * 30,
    count: 1000,
  },
  removeOnFail: {
    age: 86400 * 90,
    count: 5000,
  },
} as const

function getScheduleJobName(scheduleId: string): string {
  return `schedule-${scheduleId}`
}

function getScheduleIdFromJobScheduler(job: BullJobScheduler): string | null {
  const candidate = [job.key, job.id, job.name].find((value) => value?.startsWith('schedule-'))
  return candidate ? candidate.slice('schedule-'.length) : null
}

function isJobSchedulerForSchedule(job: BullJobScheduler, scheduleId: string): boolean {
  return getScheduleIdFromJobScheduler(job) === scheduleId
}

function isCanonicalJobScheduler(job: BullJobScheduler, scheduleId: string): boolean {
  return job.key === getScheduleJobName(scheduleId)
}

function supportsJobSchedulers(queue: BullQueueLike): queue is BullJobSchedulerQueue {
  return typeof queue.upsertJobScheduler === 'function'
    && typeof queue.getJobSchedulers === 'function'
    && typeof queue.removeJobScheduler === 'function'
}

function isRepeatableJobForSchedule(job: BullRepeatableJob, scheduleId: string): boolean {
  const jobName = getScheduleJobName(scheduleId)
  return job.id === jobName || job.name === jobName
}

function buildRepeatOptions(schedule: Pick<SchedulerTimingProjection, 'scheduleType' | 'scheduleValue' | 'timezone'>): BullRepeatOptions {
  const opts: BullRepeatOptions = {
    tz: schedule.timezone || 'UTC',
  }
  if (schedule.scheduleType === 'cron') {
    const parsedCron = parseCronExpression(schedule.scheduleValue, schedule.timezone || 'UTC')
    if (!parsedCron.isValid) {
      throw new Error(parsedCron.error || 'Invalid cron expression')
    }
    opts.pattern = schedule.scheduleValue
  } else if (schedule.scheduleType === 'interval') {
    opts.every = resolveScheduleIntervalMs(schedule.scheduleValue)
  } else {
    throw new Error(`Unsupported schedule type: ${String(schedule.scheduleType)}`)
  }
  return opts
}

function toProviderNextRun(state: BullJobScheduler | undefined): SchedulerProviderNextRun | null {
  if (!state || typeof state.next !== 'number' || !Number.isFinite(state.next)) return null
  return {
    nextRunAt: new Date(state.next),
    ...(typeof state.pattern === 'string' ? { pattern: state.pattern } : {}),
    ...(typeof state.every === 'number' ? { every: state.every } : {}),
    ...(typeof state.tz === 'string' ? { timezone: state.tz } : {}),
  }
}

function jobSchedulerMatchesProjection(
  existing: Pick<BullJobScheduler, 'pattern' | 'every' | 'tz'>,
  schedule: Pick<SchedulerTimingProjection, 'scheduleType' | 'scheduleValue' | 'timezone'>,
): boolean {
  const expectedTz = schedule.timezone || 'UTC'
  const existingTz = existing.tz || 'UTC'
  if (schedule.scheduleType === 'cron') {
    return existing.pattern === schedule.scheduleValue
      && existing.every == null
      && existingTz === expectedTz
  }
  if (schedule.scheduleType === 'interval') {
    let expectedEvery: number
    try {
      expectedEvery = resolveScheduleIntervalMs(schedule.scheduleValue)
    } catch {
      return false
    }
    return existing.every === expectedEvery
      && existing.pattern == null
      && (existing.tz == null || existingTz === expectedTz)
  }
  return false
}

export function createBullmqTriggerProvider(
  settings: BullmqTriggerProviderSettings = {},
): SchedulerTriggerProvider {
  const queueName = settings.queueName ?? BULLMQ_SCHEDULER_QUEUE_NAME
  let sharedQueue: BullQueueLike | null = null
  let sharedQueuePromise: Promise<BullQueueLike> | null = null

  async function openQueue(targetQueueName: string): Promise<BullQueueLike> {
    let Queue: new (name: string, opts: { connection: unknown }) => unknown
    try {
      const bullmq = await import('bullmq')
      Queue = bullmq.Queue as unknown as new (name: string, opts: { connection: unknown }) => unknown
    } catch {
      throw new Error('[internal] BullMQ is required for async scheduler. Install it with: npm install bullmq')
    }
    const connection = settings.connection ?? resolveQueueRedisConnection()
    return new Queue(targetQueueName, bullMQOptions({ connection })) as unknown as BullQueueLike
  }

  async function getSharedQueue(): Promise<BullQueueLike> {
    if (sharedQueue) return sharedQueue
    if (!sharedQueuePromise) {
      const pending = openQueue(queueName)
        .then((opened) => {
          sharedQueue = opened
          return opened
        })
        .catch((error) => {
          if (sharedQueuePromise === pending) {
            sharedQueuePromise = null
          }
          throw error
        })
      sharedQueuePromise = pending
    }
    return sharedQueuePromise
  }

  async function removeLegacyRepeatableJobs(queue: BullQueueLike, scheduleId: string): Promise<number> {
    const repeatableJobs = await queue.getRepeatableJobs?.()
    if (!repeatableJobs || typeof queue.removeRepeatableByKey !== 'function') {
      return 0
    }
    let removed = 0
    for (const job of repeatableJobs) {
      if (!isRepeatableJobForSchedule(job, scheduleId)) continue
      await queue.removeRepeatableByKey(job.key)
      removed += 1
    }
    return removed
  }

  async function upsertSchedule(schedule: SchedulerTimingProjection): Promise<void> {
    const repeatOpts = buildRepeatOptions(schedule)
    const queue = await getSharedQueue()
    const jobName = getScheduleJobName(schedule.scheduleId)
    const jobData = {
      id: jobName,
      payload: {
        scheduleId: schedule.scheduleId,
        tenantId: schedule.tenantId,
        organizationId: schedule.organizationId,
        scopeType: schedule.scopeType,
      },
      createdAt: new Date().toISOString(),
    }

    if (supportsJobSchedulers(queue)) {
      const existingJobSchedulers = await queue.getJobSchedulers()
      await queue.upsertJobScheduler(jobName, repeatOpts, {
        name: jobName,
        data: jobData,
        opts: { ...JOB_RETENTION_OPTIONS },
      })
      for (const jobScheduler of existingJobSchedulers) {
        if (
          isJobSchedulerForSchedule(jobScheduler, schedule.scheduleId)
          && !isCanonicalJobScheduler(jobScheduler, schedule.scheduleId)
        ) {
          await queue.removeJobScheduler(jobScheduler.key)
        }
      }
    } else {
      await removeLegacyRepeatableJobs(queue, schedule.scheduleId)
      await queue.add(jobName, jobData, { repeat: repeatOpts, ...JOB_RETENTION_OPTIONS })
    }
  }

  async function removeSchedule(scheduleId: string): Promise<boolean> {
    const queue = await getSharedQueue()
    if (supportsJobSchedulers(queue)) {
      const jobSchedulers = await queue.getJobSchedulers()
      const matching = jobSchedulers.filter((job) => isJobSchedulerForSchedule(job, scheduleId))
      for (const jobScheduler of matching) {
        await queue.removeJobScheduler(jobScheduler.key)
      }
      return matching.length > 0
    }
    const removed = await removeLegacyRepeatableJobs(queue, scheduleId)
    return removed > 0
  }

  return {
    id: packageJson.openMercato.schedulerTriggerProvider.id,
    contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
    packageVersion: packageJson.version,
    edition: packageJson.openMercato.schedulerTriggerProvider.edition as 'oss',
    capabilities: Object.freeze({
      activeClock: false,
      requiredExecutionBaseline: 'async',
      supportsNativeInspection: true,
      supportsExecutionHistory: true,
    }),

    async reconcile(change: SchedulerTimingChange): Promise<void> {
      if (change.kind === 'upsert') {
        await upsertSchedule(change.schedule)
      } else {
        await removeSchedule(change.scheduleId)
      }
    },

    async syncAll(schedules: ReadonlyArray<SchedulerTimingProjection>): Promise<{ registered: number; removed: number }> {
      const queue = await getSharedQueue()
      const bullmqScheduleIds = new Set<string>()
      const bullmqScheduleCounts = new Map<string, number>()
      const canonicalSchedulers = new Map<string, BullJobScheduler>()

      if (supportsJobSchedulers(queue)) {
        const jobSchedulers = await queue.getJobSchedulers()
        for (const job of jobSchedulers) {
          const scheduleId = getScheduleIdFromJobScheduler(job)
          if (!scheduleId) continue
          bullmqScheduleIds.add(scheduleId)
          bullmqScheduleCounts.set(scheduleId, (bullmqScheduleCounts.get(scheduleId) ?? 0) + 1)
          if (isCanonicalJobScheduler(job, scheduleId)) {
            canonicalSchedulers.set(scheduleId, job)
          }
        }
      } else {
        const repeatableJobs = await queue.getRepeatableJobs?.() ?? []
        for (const job of repeatableJobs) {
          const candidate = job.id?.startsWith('schedule-')
            ? job.id
            : job.name?.startsWith('schedule-')
              ? job.name
              : null
          if (!candidate) continue
          const scheduleId = candidate.slice('schedule-'.length)
          bullmqScheduleIds.add(scheduleId)
          bullmqScheduleCounts.set(scheduleId, (bullmqScheduleCounts.get(scheduleId) ?? 0) + 1)
        }
      }

      const dbIds = new Set(schedules.map((schedule) => schedule.scheduleId))
      let registered = 0
      let removed = 0

      for (const schedule of schedules) {
        const canonical = canonicalSchedulers.get(schedule.scheduleId)
        const timingDrifted = supportsJobSchedulers(queue)
          && canonical !== undefined
          && !jobSchedulerMatchesProjection(canonical, schedule)
        if (
          !bullmqScheduleIds.has(schedule.scheduleId)
          || (bullmqScheduleCounts.get(schedule.scheduleId) ?? 0) > 1
          || (supportsJobSchedulers(queue) && (!canonical || timingDrifted))
        ) {
          await upsertSchedule(schedule)
          registered += 1
        }
      }

      for (const scheduleId of bullmqScheduleIds) {
        if (!dbIds.has(scheduleId)) {
          await removeSchedule(scheduleId)
          removed += 1
        }
      }

      return { registered, removed }
    },

    async getNextRun(
      ref: SchedulerScheduleRef,
      options?: { timeoutMs?: number },
    ): Promise<SchedulerProviderNextRun | null> {
      const timeoutMs = options?.timeoutMs ?? DEFAULT_BULLMQ_NEXT_RUN_TIMEOUT_MS
      const queue = await openQueue(queueName)
      let lastConnectionError: Error | undefined
      queue.on?.('error', (error) => {
        lastConnectionError = error
      })

      let timer: ReturnType<typeof setTimeout> | undefined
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
          return toProviderNextRun(await queue.getJobScheduler(getScheduleJobName(ref.scheduleId)))
        } finally {
          await queue.close().catch(() => {
            reportBullmqFailure('scheduler.bullmq_close_failed')
            logger.debug('Failed to close the BullMQ queue after reading the job scheduler', {
              scheduleId: ref.scheduleId,
            })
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
    },

    async checkHealth(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<SchedulerTriggerHealthSnapshot> {
      const timeoutMs = options?.timeoutMs ?? DEFAULT_BULLMQ_HEALTH_TIMEOUT_MS
      let probeQueue: BullQueueLike | null = null
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      let timedOut = false

      try {
        probeQueue = await openQueue(queueName)
        probeQueue.on?.('error', () => undefined)

        const probe = (async (): Promise<SchedulerTriggerHealthSnapshot> => {
          if (probeQueue?.client) {
            const client = await probeQueue.client
            if (typeof client?.ping === 'function') {
              await client.ping()
            }
          } else if (typeof probeQueue?.getJobSchedulers === 'function') {
            await probeQueue.getJobSchedulers()
          }
          return {
            state: 'healthy',
            observedAt: new Date().toISOString(),
          }
        })()
        void probe.catch(() => undefined)

        const deadline = new Promise<never>((_resolve, reject) => {
          if (options?.signal?.aborted) {
            timedOut = true
            reject(new Error('timeout'))
            return
          }
          timer = setTimeout(() => {
            timedOut = true
            reject(new Error('timeout'))
          }, timeoutMs)
          onAbort = () => {
            timedOut = true
            reject(new Error('timeout'))
          }
          options?.signal?.addEventListener('abort', onAbort, { once: true })
        })

        return await Promise.race([probe, deadline])
      } catch {
        logger.warn('BullMQ trigger provider health check failed', { timedOut })
        reportBullmqFailure('scheduler.bullmq_health_check_failed', { timedOut })
        return {
          state: timedOut ? 'unknown' : 'degraded',
          observedAt: timedOut ? null : new Date().toISOString(),
          reasonCode: timedOut ? 'health_timeout' : 'redis_unreachable',
        }
      } finally {
        if (timer) clearTimeout(timer)
        if (onAbort) {
          options?.signal?.removeEventListener('abort', onAbort)
        }
        if (probeQueue) {
          if (timedOut) {
            probeQueue.close().catch(() => reportBullmqFailure('scheduler.bullmq_close_failed'))
            probeQueue.disconnect?.().catch(() => undefined)
          } else {
            await probeQueue.close().catch(() => reportBullmqFailure('scheduler.bullmq_close_failed'))
          }
        }
      }
    },

    async listNativeSchedules(): Promise<unknown[]> {
      const queue = await getSharedQueue()
      if (supportsJobSchedulers(queue)) {
        return queue.getJobSchedulers()
      }
      return (await queue.getRepeatableJobs?.()) ?? []
    },

    async listExecutions({ scheduleId, limit }: { scheduleId: string; limit: number }): Promise<SchedulerExecutionRecord[]> {
      const queue = await openQueue(queueName)
      try {
        const scanEnd = Math.min(500, Math.max(limit * 10, 100)) - 1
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
            return data?.payload?.scheduleId === scheduleId || data?.scheduleId === scheduleId
          })
          .sort((a, b) => (b.processedOn ?? b.timestamp ?? 0) - (a.processedOn ?? a.timestamp ?? 0))
          .slice(0, limit)

        const jobsWithState = await Promise.all(
          filteredJobs.map(async (job): Promise<SchedulerExecutionRecord> => {
            const state = await job.getState()
            const data = job.data as BullJobData | undefined
            const rawTriggerType = data?.payload?.triggerType || data?.triggerType
            return {
              id: String(job.id ?? ''),
              scheduleId: String(data?.payload?.scheduleId || data?.scheduleId || scheduleId),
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
              queueName,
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
    },

    async inspectQueueJob({
      queueName: targetQueueName,
      jobId,
      authorize,
    }: {
      queueName: string
      jobId: string
      authorize?: (jobData: unknown) => Promise<boolean>
    }): Promise<SchedulerQueueJobInspection | null> {
      const queue = await openQueue(targetQueueName)
      try {
        const job = await queue.getJob?.(jobId)
        if (!job) return null
        if (authorize && !(await authorize(job.data))) {
          return null
        }
        const state = await job.getState()
        const logsResult = await queue.getJobLogs?.(jobId)
        return {
          id: String(job.id ?? jobId),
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
          logs: logsResult?.logs ?? [],
        }
      } finally {
        await queue.close()
      }
    },

    async close(): Promise<void> {
      const pending = sharedQueuePromise
      sharedQueuePromise = null
      let toClose = sharedQueue
      sharedQueue = null
      if (!toClose && pending) {
        toClose = await pending.catch(() => null)
        if (sharedQueue === toClose) {
          sharedQueue = null
        }
      }
      if (toClose) {
        try {
          await toClose.close()
        } catch {
          logger.error('Error closing BullMQ trigger provider queue')
          reportBullmqFailure('scheduler.bullmq_close_failed')
        }
      }
    },
  }
}

export const schedulerTriggerProvider: SchedulerTriggerProviderDefinition = {
  id: packageJson.openMercato.schedulerTriggerProvider.id,
  contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
  packageVersion: packageJson.version,
  edition: packageJson.openMercato.schedulerTriggerProvider.edition as 'oss',
  capabilities: Object.freeze({
    activeClock: false,
    requiredExecutionBaseline: 'async',
    supportsNativeInspection: true,
    supportsExecutionHistory: true,
  }),
  createProvider(options) {
    const settings = (options?.settings && typeof options.settings === 'object'
      ? options.settings
      : {}) as BullmqTriggerProviderSettings
    return createBullmqTriggerProvider(settings)
  },
}

export default schedulerTriggerProvider
