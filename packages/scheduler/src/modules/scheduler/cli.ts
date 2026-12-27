import { getQueueRedisConnectionOptions, resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import { isExternalQueueSelected } from '@open-mercato/queue/driver-runtime'
import { isDatabaseRuntimeEnabled, runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { BullMQSchedulerService } from './services/bullmqSchedulerService.js'
import { LocalSchedulerService } from './services/localSchedulerService.js'
import { resolveScheduleDatabaseContext } from './lib/databaseContext.js'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/core'
import { ScheduledJob } from './data/entities.js'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { auditSchedulerModuleQueueRows } from './lib/safeQueueTargets'
import { isScheduleSourceModuleDisabled } from './lib/sourceModuleAvailability'
import { createQueue } from '@open-mercato/queue'
import type { Queue } from '@open-mercato/queue'
import type { SchedulerActiveClockCallbacks } from '../../trigger-provider/types.js'
import type { ExecuteSchedulePayload } from './workers/execute-schedule.worker.js'
import {
  closeSchedulerTriggerProviders,
  ensureSchedulerTriggerProvidersInitialized,
  isExplicitSchedulerTriggerProviderSelected,
  readSchedulerTriggerStatus,
  resolveSchedulerTriggerProviderForOperations,
} from '../../trigger-provider/runtime.js'
import {
  createPostgresActiveClockCallbacks,
  readPostgresDeploymentHealthFromEm,
  reserveManualOccurrenceInEm,
} from './lib/postgresTriggerStore.js'

const invocationContainers = new AsyncLocalStorage<AppContainer[]>()

async function createSchedulerContainer() {
  const container = await createRequestContainer()
  invocationContainers.getStore()?.push(container)
  return container
}

const unavailableProcessDependency = (): never => {
  throw new Error('[internal] Scheduler process dependencies must be resolved inside a fresh invocation')
}

const writeLine = (text = '') => {
  process.stdout.write(`${text}\n`)
}

const writeErrorLine = (text: string) => {
  process.stderr.write(`${text}\n`)
}

function parseArgs(rest: string[]): Record<string, string> {
  const args: Record<string, string> = {}
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]?.replace(/^--/, '')
    const value = rest[i + 1]
    if (key) args[key] = value ?? ''
  }
  return args
}

const listCommand: ModuleCli = {
  command: 'list',
  async run(rest) {
    const args = parseArgs(rest)
    const { resolve } = await createSchedulerContainer()
    const em = resolve('em') as EntityManager

    const where: Record<string, unknown> = { deletedAt: null }

    // Filter by tenant if provided
    if (args.tenant || args.tenantId) {
      where.tenantId = args.tenant || args.tenantId
    }

    // Filter by scope type if provided
    if (args.scope || args.scopeType) {
      where.scopeType = args.scope || args.scopeType
    }

    // Filter by enabled status if provided
    if (args.enabled) {
      const parsed = parseBooleanToken(args.enabled)
      if (parsed !== null) {
        where.isEnabled = parsed
      }
    }

    const jobs = await em.find(ScheduledJob, where, {
      orderBy: { isEnabled: 'DESC', name: 'ASC' },
    })

    if (jobs.length === 0) {
      writeLine('No scheduled jobs found.')
      return
    }

    writeLine(`\nFound ${jobs.length} scheduled job(s):\n`)
    writeLine('ID'.padEnd(38) + 'Name'.padEnd(35) + 'Type'.padEnd(12) + 'Schedule'.padEnd(20) + 'Status'.padEnd(10) + 'Next Run')
    writeLine('-'.repeat(140))

    for (const job of jobs) {
      const id = String(job.id).padEnd(38)
      const name = (job.name || '').substring(0, 33).padEnd(35)
      const type = job.scheduleType.padEnd(12)
      const schedule = (job.scheduleValue || '').substring(0, 18).padEnd(20)
      const status = (job.isEnabled ? '✓ Enabled' : '✗ Disabled').padEnd(10)
      const nextRun = job.nextRunAt ? new Date(job.nextRunAt).toISOString() : 'N/A'
      const sourceNote = isScheduleSourceModuleDisabled(job)
        ? `  ⚠ skipped: module ${job.sourceModule} is not enabled`
        : ''
      writeLine(`${id}${name}${type}${schedule}${status}${nextRun}${sourceNote}`)
    }

    writeLine('')
  },
}

const statusCommand: ModuleCli = {
  command: 'status',
  async run() {
    const { resolve } = await createSchedulerContainer()
    const em = resolve('em') as EntityManager

    const totalCount = await em.count(ScheduledJob, { deletedAt: null })
    const enabledCount = await em.count(ScheduledJob, { isEnabled: true, deletedAt: null })
    const dueCount = await em.count(ScheduledJob, {
      isEnabled: true,
      deletedAt: null,
      nextRunAt: { $lte: new Date() },
    })

    const queueStrategy = resolveQueueStrategySetting()

    writeLine('\n📊 Scheduler Status\n')
    writeLine(`Strategy: ${queueStrategy === 'async' ? 'BullMQ (async)' : 'Local (polling)'}`)
    
    if (queueStrategy === 'local') {
      const pollInterval = parseInt(process.env.SCHEDULER_POLL_INTERVAL_MS || '30000', 10)
      writeLine(`Poll Interval: ${Math.round(pollInterval / 1000)}s`)
    }
    
    writeLine('')
    writeLine('Schedules:')
    writeLine(`  Total: ${totalCount}`)
    writeLine(`  Enabled: ${enabledCount}`)
    writeLine(`  Due Now: ${dueCount}`)
    writeLine('')

    const triggerStatus = await readSchedulerTriggerStatus({
      fresh: true,
      callbacks: {
        readDeploymentHealth: (opts) => readPostgresDeploymentHealthFromEm(em, opts),
      },
    })
    writeLine('Trigger Provider:')
    writeLine(`  Provider: ${triggerStatus.status.provider}`)
    writeLine(`  Mode: ${triggerStatus.status.mode}`)
    writeLine(`  State: ${triggerStatus.status.state}`)
    if (triggerStatus.status.reasonCode) {
      writeLine(`  Reason: ${triggerStatus.status.reasonCode}`)
    }
    if (triggerStatus.attentionRequiredCount !== undefined) {
      writeLine(`  Attention Required: ${triggerStatus.attentionRequiredCount}`)
    }
    const backlog = triggerStatus.status.executionBacklog
    if (backlog) {
      writeLine(`  Accepted, awaiting execution claim: ${backlog.count}`)
      if (backlog.oldestAgeMs !== null) {
        writeLine(`  Oldest unclaimed: ${Math.ceil(backlog.oldestAgeMs / 1000)}s${backlog.stalled ? ' (stalled)' : ''}`)
      }
    }
    writeLine('')
  },
}

const runCommand: ModuleCli = {
  command: 'run',
  async run(rest) {
    const scheduleId = rest[0]
    if (!scheduleId) {
      writeErrorLine('Usage: mercato scheduler run <schedule-id>')
      process.exitCode = 1
      return
    }

    const { resolve } = await createSchedulerContainer()
    const em = resolve('em') as EntityManager

    const job = await em.findOne(ScheduledJob, { id: scheduleId, deletedAt: null })
    if (!job) {
      writeErrorLine(`Schedule not found: ${scheduleId}`)
      process.exitCode = 1
      return
    }

    if (job.targetType === 'command') {
      throw new Error('Manual command triggers require an authenticated user. Run this schedule from the scheduler page.')
    }

    const databaseContext = isDatabaseRuntimeEnabled() ? await resolveScheduleDatabaseContext(job) : undefined

    writeLine(`\n🚀 Manually triggering schedule: ${job.name}\n`)
    writeLine(`  ID: ${job.id}`)
    writeLine(`  Type: ${job.scheduleType}`)
    writeLine(`  Schedule: ${job.scheduleValue}`)
    writeLine(`  Target: ${job.targetType === 'queue' ? job.targetQueue : job.targetCommand}`)
    writeLine('')

    const externalExecution = isExternalQueueSelected('scheduler-execution')
    if (externalExecution) {
      const provider = await resolveSchedulerTriggerProviderForOperations()
      if (!provider || provider.capabilities.executionTransport !== 'routed-queue') {
        throw new Error(
          'Manual trigger with an externally routed scheduler-execution queue requires an occurrence-fenced trigger provider (such as OM_SCHEDULER_TRIGGER_PROVIDER=open-mercato/postgres)',
        )
      }
      try {
        const reservation = databaseContext
          ? await runWithFreshDatabaseExecutionContext(databaseContext, () =>
            reserveManualOccurrenceInEm(em, { schedule: job, triggeredByUserId: null }),
          )
          : await reserveManualOccurrenceInEm(em, { schedule: job, triggeredByUserId: null })
        writeLine(`✓ Manual occurrence reserved for routed scheduler-execution publication (job ${reservation.queueJobId})`)
        writeLine(`  The trigger controller will publish it and the worker will dispatch: ${job.targetType === 'queue' ? job.targetQueue : job.targetCommand}`)
        writeLine('✓ Manual trigger completed\n')
        return
      } catch (error: unknown) {
        throw new Error(`Failed to trigger job: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // Mirrors scheduler.jobs.trigger: under the local strategy nothing consumes scheduler-execution.
    if ((resolveQueueStrategySetting()) !== 'async') {
      throw new Error(
        'Manual trigger requires QUEUE_STRATEGY=async (with the local strategy due schedules run via `mercato scheduler start`)',
      )
    }

    const payload: ExecuteSchedulePayload = {
      scheduleId: job.id,
      tenantId: job.tenantId,
      organizationId: job.organizationId,
      scopeType: job.scopeType,
      triggerType: 'manual',
      triggeredByUserId: null,
    }

    let executionQueue: Queue<ExecuteSchedulePayload> | null = null
    try {
      executionQueue = createQueue<ExecuteSchedulePayload>('scheduler-execution', 'async', {
        connection: getQueueRedisConnectionOptions(),
      })
      const queueJobId = databaseContext
        ? await runWithFreshDatabaseExecutionContext(databaseContext, () => executionQueue!.enqueue(payload))
        : await executionQueue.enqueue(payload)

      writeLine(`✓ Job successfully triggered via scheduler-execution queue (job ${queueJobId})`)
      writeLine(`  The worker will pick it up and enqueue to: ${job.targetType === 'queue' ? job.targetQueue : job.targetCommand}`)
      writeLine('✓ Manual trigger completed\n')
    } catch (error: unknown) {
      throw new Error(`Failed to trigger job: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      await executionQueue?.close().catch((closeError: unknown) => {
        writeErrorLine(`Failed to close scheduler execution queue: ${closeError instanceof Error ? closeError.message : String(closeError)}`)
      })
    }
  },
}

async function createLocalActiveClockCallbacks(): Promise<{
  callbacks: SchedulerActiveClockCallbacks
  close: () => Promise<void>
}> {
  const localService = isDatabaseRuntimeEnabled()
    ? new LocalSchedulerService(unavailableProcessDependency, (queue) => createQueue(queue, 'local'), {
      tenantHasFeature: unavailableProcessDependency, userHasAllFeatures: unavailableProcessDependency,
    })
    : (await createSchedulerContainer()).resolve<LocalSchedulerService>('localSchedulerService')
  await localService.start({ externallyClocked: true })
  return {
    callbacks: {
      async reserveDueOccurrences({ batchSize, signal }) {
        await localService.runPoll({ batchSize, signal })
        return { reservedCount: 0, skippedCount: 0 }
      },
      async publishPendingOccurrences() {
        return {
          publishedCount: 0, failedCount: 0, oldestPendingAt: null, pendingCount: 0, attentionRequiredCount: 0,
        }
      },
      async recordHeartbeat() {},
    },
    close: () => localService.stop(),
  }
}

const startCommand: ModuleCli = {
  command: 'start',
  async run() {
    if (isExplicitSchedulerTriggerProviderSelected()) {
      try {
        await ensureSchedulerTriggerProvidersInitialized()
        const provider = await resolveSchedulerTriggerProviderForOperations()
        if (!provider) {
          throw new Error('Selected scheduler trigger provider did not resolve to an active runtime')
        }
        if (
          provider.capabilities.activeClock
          && typeof provider.start === 'function'
        ) {
          writeLine(`🚀 Starting scheduler trigger controller (provider: ${provider.id})...\n`)
          let closeCallbacks: (() => Promise<void>) | undefined
          const abortController = new AbortController()
          const gracefulShutdown = () => {
            writeLine('\n📛 Shutting down scheduler trigger controller...')
            abortController.abort()
          }
          process.on('SIGINT', gracefulShutdown)
          process.on('SIGTERM', gracefulShutdown)
          try {
            const localClock = provider.capabilities.requiredExecutionBaseline === 'local'
            const container = localClock || isDatabaseRuntimeEnabled() ? null : await createSchedulerContainer()
            const host = localClock
              ? await createLocalActiveClockCallbacks()
              : createPostgresActiveClockCallbacks({
                emProvider: container ? () => container.resolve<EntityManager>('em') : undefined,
              })
            closeCallbacks = host.close
            await provider.start({ signal: abortController.signal, callbacks: host.callbacks })
          } finally {
            process.off('SIGINT', gracefulShutdown)
            process.off('SIGTERM', gracefulShutdown)
            try {
              await closeSchedulerTriggerProviders()
            } finally {
              await closeCallbacks?.()
            }
            writeLine('✓ Stopped')
          }
          return
        }
      } catch (error: unknown) {
        writeErrorLine(`❌ Failed to start scheduler trigger provider: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(1)
      }
    }

    const resolve = isDatabaseRuntimeEnabled()
      ? (name: string) => name === 'bullmqSchedulerService'
        ? new BullMQSchedulerService(unavailableProcessDependency)
        : new LocalSchedulerService(unavailableProcessDependency, (queue) => createQueue(queue, 'local'), {
          tenantHasFeature: unavailableProcessDependency, userHasAllFeatures: unavailableProcessDependency,
        }, { pollIntervalMs: parseInt(process.env.SCHEDULER_POLL_INTERVAL_MS || '30000', 10) })
      : (await createSchedulerContainer()).resolve
    const queueStrategy = resolveQueueStrategySetting()

    writeLine(`🚀 Starting scheduler (strategy: ${queueStrategy})...\n`)

    if (queueStrategy === 'async') {
      // BullMQ strategy: Sync schedules with BullMQ repeatable jobs
      try {
        const bullmqService = resolve('bullmqSchedulerService') as { syncAll(): Promise<void> } | undefined
        
        if (!bullmqService) {
          writeErrorLine('❌ BullMQSchedulerService not available.')
          writeErrorLine('   Set QUEUE_STRATEGY=async and configure REDIS_URL.')
          process.exit(1)
        }

        // Sync all enabled schedules with BullMQ
        try { await bullmqService.syncAll() } finally {
          if (isDatabaseRuntimeEnabled()) await (bullmqService as BullMQSchedulerService).destroy()
        }

        writeLine('✓ Scheduler sync completed')
        writeLine('')
        writeLine('BullMQ is managing all schedules.')
        writeLine('Start workers to process jobs:')
        writeLine('  yarn mercato queue worker --all')
        writeLine('')
      } catch (error: unknown) {
        writeErrorLine(`❌ Failed to sync schedules: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(1)
      }
    } else {
      // Local strategy: Start polling engine
      try {
        const localService = resolve('localSchedulerService') as { start(): Promise<void>; stop(): Promise<void> } | undefined
        
        if (!localService) {
          writeErrorLine('❌ LocalSchedulerService not available.')
          writeErrorLine('   This should not happen in local mode.')
          process.exit(1)
        }

        const pollInterval = parseInt(process.env.SCHEDULER_POLL_INTERVAL_MS || '30000', 10)

        // Start the local polling engine
        await localService.start()

        writeLine(`✓ Local scheduler started (polling every ${Math.round(pollInterval / 1000)} seconds)`)
        writeLine('Press Ctrl+C to stop.')
        writeLine('')
        writeLine('💡 Tip: For production, use QUEUE_STRATEGY=async with Redis.')
        writeLine('')

        // Keep the process alive and handle graceful shutdown
        const gracefulShutdown = async () => {
          writeLine('\n📛 Shutting down...')
          await localService.stop()
          writeLine('✓ Stopped')
          process.exit(0)
        }

        process.on('SIGINT', gracefulShutdown)
        process.on('SIGTERM', gracefulShutdown)

        // Keep process alive
        await new Promise(() => {}) // Never resolves
      } catch (error: unknown) {
        writeErrorLine(`❌ Failed to start local scheduler: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(1)
      }
    }
  },
}

// Lists every persisted module-authored queue-target row with its current
// dispatch verdict (#5213). Rows authored before the hardening by a
// non-user-bound API key are indistinguishable from genuine registrations at
// rest, so operators review the ALLOWED entries against their known integrations.
const auditQueueTargetsCommand: ModuleCli = {
  command: 'audit-queue-targets',
  async run(rest) {
    const args = parseArgs(rest)
    const { resolve } = await createSchedulerContainer()
    const em = resolve('em') as EntityManager

    const where: Record<string, unknown> = { deletedAt: null, sourceType: 'module' }
    if (args.tenant || args.tenantId) where.tenantId = args.tenant || args.tenantId

    const rows = await em.find(ScheduledJob, where, {
      orderBy: { name: 'ASC' },
    })

    const audits = auditSchedulerModuleQueueRows(rows)

    writeLine(`Module-authored queue-target schedules: ${audits.length}`)
    let allowedCount = 0
    for (const audit of audits) {
      const verdict = audit.dispatchAllowed ? 'ALLOWED' : 'blocked'
      if (audit.dispatchAllowed) allowedCount += 1
      writeLine(
        `[${verdict}] ${audit.scheduleId}${audit.name ? ` — ${audit.name}` : ''}` +
        ` module=${audit.sourceModule ?? '(none)'} queue=${audit.targetQueue ?? '(none)'}` +
        ` enabled=${audit.isEnabled ? 'yes' : 'no'}`,
      )
    }

    if (allowedCount > 0) {
      writeLine('')
      writeLine(`Review the ${allowedCount} ALLOWED row(s) above against your known module integrations.`)
      writeLine('Pre-upgrade rows created with a non-user-bound API key cannot be distinguished')
      writeLine('from genuine registrations at rest; disable anything unrecognized:')
      writeLine('  yarn mercato scheduler list --tenant <tenantId>')
    }
  },
}

export default [listCommand, statusCommand, runCommand, startCommand, auditQueueTargetsCommand].map((command): ModuleCli => ({
  ...command,
  async run(rest) {
    const run = () => invocationContainers.run([], async () => {
      try { return await command.run(rest) } finally {
        for (const container of invocationContainers.getStore() ?? []) {
          try { container.resolve<EntityManager>('em').clear?.() } finally { await container.dispose() }
        }
      }
    })
    if (!isDatabaseRuntimeEnabled() || command === startCommand) return run()
    return runWithFreshDatabaseExecutionContext({
      kind: 'maintenance', tenantId: null, source: 'scheduler', operation: `scheduler.cli.${command.command}`,
    }, run)
  },
}))
