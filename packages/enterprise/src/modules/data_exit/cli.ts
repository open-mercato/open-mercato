import crypto from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { parseExportArgs } from './lib/cliArgs'
import { resolveDataExitConfig } from './lib/config'
import { estimatePlan } from './lib/estimator'
import { moveIntoOutputDir, prepareFreshOutputDir } from './lib/localOutput'
import { executeDataExit } from './lib/runExecutor'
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
  '  mercato data_exit export --tenant <id> [--organization <id>] [--mode encrypted|plain] [--no-files] [--part-size 1GB] [--modules a,b] --out <dir>',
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
    if (!args.out) {
      console.error(USAGE)
      console.error('Pass --out <dir> to write the parts to a local directory.')
      process.exitCode = 1
      return
    }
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

const cli: ModuleCli[] = [estimateCommand, exportCommand]

export default cli
