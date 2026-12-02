import crypto from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { parseExportArgs } from './lib/cliArgs'
import { resolveDataExitConfig } from './lib/config'
import { estimatePlan } from './lib/estimator'
import { moveIntoOutputDir, prepareFreshOutputDir } from './lib/localOutput'
import { executeDataExit } from './lib/runExecutor'
import { DataExitPart, DataExitRun, DataExitRunItem } from './data/entities'
import { createRunRecord, findRun, requestResume } from './lib/runStore'
import { createRunWorkerDeps } from './lib/runService'
import { createRunLifecycleHooks } from './lib/runHooks'
import { processDataExitRun, type RunWorkerOutcome } from './lib/runWorker'
import { DATA_EXIT_MAX_ATTEMPTS } from './lib/constants'
import { DataExitError } from './lib/tableJsonExporter'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  createAttachmentReader,
  createRowDecryptor,
  createStrategyContextFactory,
  describeEncryptionMaps,
  loadDataExitPlan,
} from './lib/runtime'

const USAGE = [
  'Usage:',
  '  mercato data_exit estimate --tenant <id> [--organization <id>] [--modules a,b] [--no-files] [--part-size 1GB]',
  '  mercato data_exit export --tenant <id> [--organization <id>] [--mode encrypted|plain] [--no-files] [--part-size 1GB] [--modules a,b] (--out <dir> | --store)',
  '  mercato data_exit status <runId>',
  '  mercato data_exit resume <runId>',
].join('\n')

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

async function withContainer<T>(run: (container: AwilixContainer) => Promise<T>): Promise<T> {
  const container = (await createRequestContainer()) as unknown as AwilixContainer
  return run(container)
}

const estimateCommand: ModuleCli = {
  command: 'estimate',
  async run(rest) {
    let args
    try {
      args = parseExportArgs(rest.filter((token) => token !== '--out' && token !== '--store'))
    } catch (error) {
      console.error(USAGE)
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
      return
    }
    await withContainer(async (container) => {
      const scope = { tenantId: args.tenantId, organizationId: args.organizationId }
      const runtime = await loadDataExitPlan(container, { scope, moduleIds: args.moduleIds })
      const decrypt = createRowDecryptor(container, runtime.em)
      const result = await estimatePlan({
        exec: runtime.exec,
        plan: runtime.plan,
        scope,
        includeFiles: args.includeFiles,
        partSizeBytes: args.partSizeBytes,
        strategyContext: () =>
          createStrategyContextFactory({ container, em: runtime.em, exec: runtime.exec, plan: runtime.plan, scope, mode: 'encrypted', decrypt })(
            null,
            null,
            new AbortController().signal,
          ),
      })
      for (const entry of result.modules) {
        console.log(`${entry.moduleId.padEnd(24)} ${entry.strategyId.padEnd(48)} ${String(entry.records).padStart(10)}${entry.exact ? ' ' : '~'} ${String(entry.files).padStart(7)} ${formatBytes(entry.bytes).padStart(10)}`)
      }
      console.log(`Total: ${result.totals.records} records, ${result.totals.files} files, ${formatBytes(result.totals.bytes)}, ~${result.estimatedParts} part(s)`)
      console.log(`Skipped tables: ${runtime.plan.skipped.length}`)
    })
  },
}

const exportCommand: ModuleCli = {
  command: 'export',
  async run(rest) {
    let args
    try {
      args = parseExportArgs(rest)
    } catch (error) {
      console.error(USAGE)
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
      return
    }
    if (Boolean(args.out) === args.store) {
      console.error(USAGE)
      console.error('Pass exactly one of --out <dir> (local directory) or --store (data exit storage).')
      process.exitCode = 1
      return
    }
    if (args.store) {
      await withContainer(async (container) => {
        const em = container.resolve('em') as EntityManager
        let run: DataExitRun
        try {
          run = await createRunRecord(em, {
            tenantId: args.tenantId,
            organizationId: args.organizationId,
            mode: args.mode,
            includeFiles: args.includeFiles,
            partSizeBytes: args.partSizeBytes,
            moduleIds: args.moduleIds,
            scheduledFor: null,
            requestedByUserId: null,
          })
        } catch (error) {
          if (error instanceof DataExitError && error.code === 'run_limit') {
            console.error('A data exit for this scope is already scheduled, queued or running.')
            process.exitCode = 1
            return
          }
          throw error
        }
        console.log(`Created data exit run ${run.id}`)
        await processInline(container, run.id)
        await printStatus(em, run.id)
      })
      return
    }
    if (!args.out) return
    const outputDir = await prepareFreshOutputDir(args.out)
    const config = resolveDataExitConfig()
    await withContainer(async (container) => {
      const scope = { tenantId: args.tenantId, organizationId: args.organizationId }
      const runtime = await loadDataExitPlan(container, { scope, moduleIds: args.moduleIds })
      const decrypt = createRowDecryptor(container, runtime.em)
      const strategyContext = createStrategyContextFactory({
        container,
        em: runtime.em,
        exec: runtime.exec,
        plan: runtime.plan,
        scope,
        mode: args.mode,
        decrypt,
      })
      const runId = crypto.randomUUID()
      const result = await executeDataExit(
        {
          runId,
          scope,
          mode: args.mode,
          includeFiles: args.includeFiles,
          partSizeBytes: args.partSizeBytes,
          plan: runtime.plan,
          workspaceDir: config.workspaceDir,
        },
        {
          exec: runtime.exec,
          decrypt,
          strategyContext,
          readAttachment: createAttachmentReader(container),
          encryptionMaps: async () => describeEncryptionMaps(scope),
          batchDelayMs: config.batchDelayMs,
          onSeal: async (part) => {
            await moveIntoOutputDir(part.filePath, outputDir, part.fileName)
            console.log(`Sealed ${part.fileName} (${formatBytes(part.sizeBytes)}, sha256 ${part.sha256})`)
          },
        },
      )
      console.log(`Data exit ${runId} ${result.status}: ${result.totals.records} records, ${result.totals.files} files, ${result.totals.parts} part(s) in ${outputDir}`)
      if (result.status !== 'completed') process.exitCode = 2
    })
  },
}

async function processInline(container: AwilixContainer, runId: string): Promise<RunWorkerOutcome | null> {
  const deps = createRunWorkerDeps(container, createRunLifecycleHooks(container))
  for (let attempt = 1; attempt <= DATA_EXIT_MAX_ATTEMPTS; attempt++) {
    try {
      const outcome = await processDataExitRun(runId, deps)
      if (outcome.outcome === 'deferred') {
        console.error('Another data exit is running; the run stays queued for the background worker.')
        process.exitCode = 3
      }
      if (outcome.outcome === 'skipped') console.error(`Run not processed (${outcome.reason}).`)
      if (outcome.outcome === 'failed' || outcome.outcome === 'incomplete' || outcome.outcome === 'cancelled') process.exitCode = 2
      return outcome
    } catch (error) {
      console.error(`Attempt ${attempt} failed: ${error instanceof DataExitError ? error.code : 'internal_error'}`)
    }
  }
  process.exitCode = 2
  return null
}

async function printStatus(em: EntityManager, runId: string): Promise<boolean> {
  const fork = em.fork()
  const run = await fork.findOne(DataExitRun, { id: runId, deletedAt: null })
  if (!run) {
    console.error('Data exit run not found.')
    process.exitCode = 1
    return false
  }
  const items = await fork.find(DataExitRunItem, { runId, deletedAt: null }, { orderBy: { position: 'asc' } })
  const parts = await fork.find(DataExitPart, { runId, deletedAt: null }, { orderBy: { seq: 'asc' } })
  const totals = run.totals ?? { records: 0, files: 0, bytes: 0, parts: 0 }
  console.log(`Run ${run.id}: ${run.status}${run.errorCode ? ` (${run.errorCode})` : ''}${run.resumable ? ', resumable' : ''}`)
  console.log(`Scope: tenant ${run.tenantId}${run.organizationId ? `, organization ${run.organizationId}` : ' (whole tenant)'}; mode ${run.mode}; attempt ${run.attempt}`)
  console.log(`Totals: ${totals.records} records, ${totals.files} files, ${formatBytes(totals.bytes)}, ${totals.parts} part(s)`)
  const failedItems = items.filter((item) => item.status === 'failed')
  if (failedItems.length > 0) console.log(`Failed items: ${failedItems.map((item) => `${item.strategyId} (${item.errorCode ?? 'error'})`).join(', ')}`)
  for (const part of parts) {
    console.log(`  part ${String(part.seq).padStart(4, '0')}  ${formatBytes(Number(part.sizeBytes)).padStart(10)}  sha256 ${part.sha256}${part.oversize ? '  oversize' : ''}`)
  }
  if (run.retentionExpiresAt) console.log(`Expires: ${run.retentionExpiresAt.toISOString()}`)
  return true
}

const statusCommand: ModuleCli = {
  command: 'status',
  async run(rest) {
    const runId = rest[0]
    if (!runId || !/^[0-9a-f-]{36}$/i.test(runId)) {
      console.error(USAGE)
      process.exitCode = 1
      return
    }
    await withContainer(async (container) => {
      await printStatus(container.resolve('em') as EntityManager, runId)
    })
  },
}

const resumeCommand: ModuleCli = {
  command: 'resume',
  async run(rest) {
    const runId = rest[0]
    if (!runId || !/^[0-9a-f-]{36}$/i.test(runId)) {
      console.error(USAGE)
      process.exitCode = 1
      return
    }
    await withContainer(async (container) => {
      const em = container.resolve('em') as EntityManager
      const run = await findRun(em, runId)
      if (!run) {
        console.error('Data exit run not found.')
        process.exitCode = 1
        return
      }
      const transition = await requestResume(em, run)
      if (!transition.ok) {
        console.error(transition.code === 'run_limit' ? 'Another data exit for this scope is active.' : 'This run cannot be resumed.')
        process.exitCode = 1
        return
      }
      await processInline(container, runId)
      await printStatus(em, runId)
    })
  },
}

const cli: ModuleCli[] = [estimateCommand, exportCommand, statusCommand, resumeCommand]

export default cli
