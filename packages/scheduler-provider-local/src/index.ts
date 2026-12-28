import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { z } from 'zod'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
  SchedulerTriggerProviderError,
  type SchedulerActiveClockCallbacks,
  type SchedulerProviderNextRun,
  type SchedulerScheduleRef,
  type SchedulerTimingChange,
  type SchedulerTriggerHealthSnapshot,
  type SchedulerTriggerProvider,
  type SchedulerTriggerProviderDefinition,
} from '@open-mercato/scheduler/trigger-provider'
import packageJson from '../package.json' with { type: 'json' }

export const LOCAL_TRIGGER_PROVIDER_ID = 'open-mercato/local' as const
export const LOCAL_TRIGGER_PACKAGE_VERSION = packageJson.version

const logger = createLogger('scheduler').child({ component: 'trigger-provider-local' })

export interface LocalSchedulerTriggerSettings {
  pollIntervalMs?: number
  batchSize?: number
  processInstanceId?: string
}

const settingsSchema = z.object({
  pollIntervalMs: z.number().int().min(100).max(3_600_000),
  batchSize: z.number().int().min(1).max(500),
  processInstanceId: z.string().trim().min(1).max(128),
})

type ResolvedLocalSettings = z.infer<typeof settingsSchema>

function readOptionalEnvInt(env: Record<string, string | undefined>, key: string): number | undefined {
  const raw = env[key]?.trim()
  if (!raw) return undefined
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) {
    throw new SchedulerTriggerProviderError(
      'invalid_configuration',
      `[internal] Invalid numeric local scheduler trigger setting: ${key}.`,
      { providerId: LOCAL_TRIGGER_PROVIDER_ID },
    )
  }
  return parsed
}

function resolveSettings(
  rawSettings: unknown,
  env: Record<string, string | undefined> = process.env,
): ResolvedLocalSettings {
  if (rawSettings !== undefined && (typeof rawSettings !== 'object' || rawSettings === null || Array.isArray(rawSettings))) {
    throw new SchedulerTriggerProviderError(
      'invalid_configuration',
      '[internal] Local scheduler trigger provider settings must be an object.',
      { providerId: LOCAL_TRIGGER_PROVIDER_ID },
    )
  }
  const input = (rawSettings ?? {}) as LocalSchedulerTriggerSettings
  const candidate = {
    pollIntervalMs: input.pollIntervalMs ?? readOptionalEnvInt(env, 'SCHEDULER_POLL_INTERVAL_MS') ?? 30_000,
    batchSize: input.batchSize ?? 50,
    processInstanceId: input.processInstanceId ?? `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`,
  }
  const parsed = settingsSchema.safeParse(candidate)
  if (!parsed.success) {
    throw new SchedulerTriggerProviderError(
      'invalid_configuration',
      '[internal] Invalid local scheduler trigger provider settings.',
      { providerId: LOCAL_TRIGGER_PROVIDER_ID },
    )
  }
  return parsed.data
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createLocalSchedulerTriggerProvider(
  rawSettings?: LocalSchedulerTriggerSettings,
  env: Record<string, string | undefined> = process.env,
): SchedulerTriggerProvider {
  const settings = resolveSettings(rawSettings, env)
  let internalAbort: AbortController | null = null
  let loopPromise: Promise<void> | null = null

  async function stopLoop(): Promise<void> {
    if (internalAbort && !internalAbort.signal.aborted) {
      internalAbort.abort()
    }
    if (loopPromise) {
      try {
        await loopPromise
      } finally {
        loopPromise = null
        internalAbort = null
      }
    }
  }

  return {
    id: LOCAL_TRIGGER_PROVIDER_ID,
    contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
    packageVersion: LOCAL_TRIGGER_PACKAGE_VERSION,
    edition: 'oss',
    capabilities: Object.freeze({
      activeClock: true,
      requiredExecutionBaseline: 'local',
      supportsNativeInspection: false,
      supportsExecutionHistory: false,
    }),

    async reconcile(_change: SchedulerTimingChange): Promise<void> {
      // Local polling discovers committed schedules directly from the database.
    },

    async getNextRun(_ref: SchedulerScheduleRef): Promise<SchedulerProviderNextRun | null> {
      return null
    },

    async checkHealth(options?: {
      timeoutMs?: number
      signal?: AbortSignal
      callbacks?: Pick<SchedulerActiveClockCallbacks, 'readDeploymentHealth'>
    }): Promise<SchedulerTriggerHealthSnapshot> {
      if (options?.signal?.aborted) {
        return { state: 'unknown', observedAt: null, reasonCode: 'aborted' }
      }
      return {
        state: 'healthy',
        observedAt: new Date().toISOString(),
      }
    },

    async start({ signal, callbacks }): Promise<void> {
      if (loopPromise) return loopPromise

      const controller = new AbortController()
      internalAbort = controller
      const onExternalAbort = () => controller.abort()
      if (signal.aborted) {
        controller.abort()
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true })
      }

      loopPromise = (async () => {
        logger.info('Local scheduler trigger provider started', {
          providerId: LOCAL_TRIGGER_PROVIDER_ID,
          pollIntervalMs: settings.pollIntervalMs,
        })
        try {
          while (!controller.signal.aborted) {
            try {
              await callbacks.reserveDueOccurrences({
                batchSize: settings.batchSize,
                leaseOwner: settings.processInstanceId,
                signal: controller.signal,
              })
            } catch (error) {
              if (!controller.signal.aborted) {
                logger.warn('Local scheduler trigger poll failed', {
                  providerId: LOCAL_TRIGGER_PROVIDER_ID,
                  err: error,
                })
                try {
                  getTelemetryRuntime()?.reportError(new Error('[internal] Local scheduler trigger poll failed'), {
                    module: 'scheduler',
                    code: 'scheduler.local_trigger_poll_failed',
                    attributes: { providerId: LOCAL_TRIGGER_PROVIDER_ID },
                  })
                } catch {
                  // A telemetry provider failure must not stop subsequent polls.
                }
              }
            }
            if (controller.signal.aborted) break
            await waitAbortable(settings.pollIntervalMs, controller.signal)
          }
        } finally {
          signal.removeEventListener('abort', onExternalAbort)
          logger.info('Local scheduler trigger provider stopped', {
            providerId: LOCAL_TRIGGER_PROVIDER_ID,
          })
        }
      })()

      return loopPromise
    },

    async stop(): Promise<void> {
      await stopLoop()
    },

    async close(): Promise<void> {
      await stopLoop()
    },
  }
}

export const localSchedulerTriggerProvider: SchedulerTriggerProviderDefinition = {
  id: LOCAL_TRIGGER_PROVIDER_ID,
  contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
  packageVersion: LOCAL_TRIGGER_PACKAGE_VERSION,
  edition: 'oss',
  capabilities: Object.freeze({
    activeClock: true,
    requiredExecutionBaseline: 'local',
    supportsNativeInspection: false,
    supportsExecutionHistory: false,
  }),
  createProvider(options) {
    return createLocalSchedulerTriggerProvider(
      options?.settings as LocalSchedulerTriggerSettings | undefined,
      options?.env,
    )
  },
}

export const schedulerTriggerProvider: SchedulerTriggerProviderDefinition = localSchedulerTriggerProvider

export default schedulerTriggerProvider
