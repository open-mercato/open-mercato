import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { FULL_SUITE_SHARD_COUNT } from './plan-integration-shards.mts'

const specSchema = z.object({
  file: z.string().transform((file) => file.replaceAll('\\', '/')).refine((file) =>
    !/[,\r\n\0]/.test(file) && !path.posix.isAbsolute(file) &&
    file.split('/').every((part) => part && part !== '.' && part !== '..')),
  tests: z.array(z.object({
    results: z.array(z.object({
      status: z.enum(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']),
      duration: z.number().int().nonnegative(),
    })),
  })),
})
type Suite = { specs?: z.infer<typeof specSchema>[]; suites?: Suite[] }
const suiteSchema: z.ZodType<Suite> = z.lazy(() => z.object({
  specs: z.array(specSchema).optional(),
  suites: z.array(suiteSchema).optional(),
}))
const reportSchema = z.object({
  suites: z.array(suiteSchema).min(1),
  errors: z.array(z.unknown()).length(0),
  stats: z.object({ unexpected: z.literal(0) }),
})

export function collectIntegrationShardWeights(runDirectories: string[]) {
  const runIds = runDirectories.map((directory) => path.basename(path.resolve(directory)))
  if (!runIds.length || runIds.some((id) => !/^\d+$/.test(id)) || new Set(runIds).size !== runIds.length) {
    throw new Error('Provide unique directories named after successful upstream Actions run IDs')
  }

  const history = new Map<string, number[]>()
  for (const directory of runDirectories) {
    const totals = new Map<string, number>()
    for (let shard = 1; shard <= FULL_SUITE_SHARD_COUNT; shard++) {
      const artifact = path.join(directory, `integration-test-results-${shard}`)
      const reports = readdirSync(artifact, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name === 'results.json')
      if (reports.length !== 1) throw new Error(`Expected one Playwright results.json in ${artifact}`)
      const file = path.join(reports[0].parentPath, reports[0].name)
      const report = reportSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
      const suites = [...report.suites]
      while (suites.length > 0) {
        const suite = suites.pop()!
        suites.push(...(suite.suites ?? []))
        for (const spec of suite.specs ?? []) {
          const duration = spec.tests.flatMap((test) => test.results)
            .filter(({ status }) => status !== 'skipped' && status !== 'interrupted')
            .reduce((sum, attempt) => sum + attempt.duration, 0)
          if (duration > 0) totals.set(spec.file, (totals.get(spec.file) ?? 0) + duration)
        }
      }
    }
    for (const [file, duration] of totals) {
      const durations = history.get(file) ?? []
      durations.push(duration)
      history.set(file, durations)
    }
  }
  if (!history.size) throw new Error('No executed Playwright specs in the supplied reports')

  const durationsMs = Object.fromEntries([...history.keys()].sort().map((file) => {
    const durations = history.get(file)!.sort((left, right) => left - right)
    const middle = Math.floor(durations.length / 2)
    const median = durations.length % 2 === 0 ? (durations[middle - 1] + durations[middle]) / 2 : durations[middle]
    return [file, Math.round(median)]
  }))
  const sourceRuns = runIds.map((id) => `https://github.com/open-mercato/open-mercato/actions/runs/${id}`)
  return { sourceRuns, durationsMs }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Download each full run's integration-test-results-* artifacts into a directory named by run ID.
  const weights = collectIntegrationShardWeights(process.argv.slice(2))
  const output = fileURLToPath(new URL('./integration-shard-weights.json', import.meta.url))
  const temporary = `${output}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(weights, null, 2)}\n`, { flag: 'wx' })
    renameSync(temporary, output)
  } finally {
    rmSync(temporary, { force: true })
  }
  console.log(`Updated ${Object.keys(weights.durationsMs).length} spec weights from ${weights.sourceRuns.length} runs.`)
}
