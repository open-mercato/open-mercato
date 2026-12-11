// Per-spec integration durations, measured from Playwright JSON reports (results.json) of full
// main runs. plan-integration-shards.mts reads scripts/ci/integration-spec-durations.json to
// balance shards by time instead of by spec count. Refresh it with:
//   gh run download <main run id> -p 'integration-test-results-*' -D /tmp/om-durations
//   node scripts/ci/integration-spec-durations.mts /tmp/om-durations > scripts/ci/integration-spec-durations.json
// Several run directories may be passed; a spec measured in more than one is averaged.
// Run with plain `node` — Node strips the type annotations.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DURATIONS_FILE = 'scripts/ci/integration-spec-durations.json'

export type SpecDurations = {
  source: string
  specs: Record<string, number>
}

type ReportResult = { startTime?: string; duration?: number }
type ReportTest = { results?: ReportResult[] }
type ReportSpec = { file?: string; tests?: ReportTest[] }
type ReportSuite = { file?: string; specs?: ReportSpec[]; suites?: ReportSuite[] }
type Report = { suites?: ReportSuite[] }

function collectWindows(suite: ReportSuite, windows: Map<string, { start: number; end: number }>, inheritedFile?: string): void {
  const suiteFile = suite.file ?? inheritedFile
  for (const spec of suite.specs ?? []) {
    const file = spec.file ?? suiteFile
    if (!file) continue
    for (const test of spec.tests ?? []) {
      for (const result of test.results ?? []) {
        const start = Date.parse(result.startTime ?? '')
        const duration = Number(result.duration)
        if (!Number.isFinite(start) || !Number.isFinite(duration) || duration < 0) continue
        const current = windows.get(file)
        const end = start + duration
        if (!current) windows.set(file, { start, end })
        else windows.set(file, { start: Math.min(current.start, start), end: Math.max(current.end, end) })
      }
    }
  }
  for (const child of suite.suites ?? []) collectWindows(child, windows, suiteFile)
}

// One report runs its files one after another (workers: 1), so a file's wall time is the window
// from its first test start to its last test end. That counts hooks and retries, which the
// per-test durations alone would miss.
export function specSecondsFromReport(report: Report): Map<string, number> {
  const windows = new Map<string, { start: number; end: number }>()
  for (const suite of report.suites ?? []) collectWindows(suite, windows)
  const seconds = new Map<string, number>()
  for (const [file, window] of windows) seconds.set(file, Math.max(1, Math.round((window.end - window.start) / 1000)))
  return seconds
}

export function mergeSpecSeconds(measurements: readonly Map<string, number>[]): Record<string, number> {
  const samples = new Map<string, number[]>()
  for (const measurement of measurements) {
    for (const [file, seconds] of measurement) samples.set(file, [...(samples.get(file) ?? []), seconds])
  }
  const merged: Record<string, number> = {}
  for (const file of [...samples.keys()].sort()) {
    const values = samples.get(file)!
    merged[file] = Math.round(values.reduce((sum, value) => sum + value, 0) / values.length)
  }
  return merged
}

function findReports(directory: string): string[] {
  const found: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name)
    if (entry.isDirectory()) found.push(...findReports(absolute))
    else if (entry.isFile() && entry.name === 'results.json') found.push(absolute)
  }
  return found
}

export function readSpecDurations(projectRoot: string): SpecDurations | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(projectRoot, DURATIONS_FILE), 'utf8'))
    if (typeof raw !== 'object' || raw === null || typeof raw.specs !== 'object' || raw.specs === null) return null
    const specs: Record<string, number> = {}
    for (const [file, seconds] of Object.entries(raw.specs)) {
      if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) specs[file] = seconds
    }
    return { source: typeof raw.source === 'string' ? raw.source : '', specs }
  } catch {
    return null
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directories = process.argv.slice(2)
  if (directories.length === 0) {
    console.error('Usage: node scripts/ci/integration-spec-durations.mts <artifact dir> [<artifact dir> ...]')
    process.exit(1)
  }
  const measurements = directories.flatMap((directory) =>
    findReports(directory).map((file) => specSecondsFromReport(JSON.parse(fs.readFileSync(file, 'utf8')))),
  )
  const output: SpecDurations = {
    source: `Playwright results.json of ${directories.map((directory) => path.basename(path.resolve(directory))).join(', ')}`,
    specs: mergeSpecSeconds(measurements),
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
}
