import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { analyzeModuleCoupling, type CouplingFinding, type CouplingRule } from '../packages/cli/src/lib/module-coupling/analyze'
import { buildModuleIndex } from '../packages/cli/src/lib/module-index'
import { createResolver } from '../packages/cli/src/lib/resolver'
import { resolvePreset, STARTER_PRESETS } from '../packages/create-app/src/lib/starter-presets'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const baselinePath = path.join(root, '.ai', 'module-coupling-baseline.json')
const rules = new Set<string>(['R1', 'R2', 'R4', 'R5'])
type Baseline = { version: 1; entries: string[] }

function key(finding: CouplingFinding): string {
  return `${finding.rule}:${finding.module}:${finding.target}`
}

export function currentCouplingFindings(): {
  findings: CouplingFinding[]
  blocking: string[]
  presetBreaks: string[]
} {
  const modules = buildModuleIndex(createResolver(root))
  const report = analyzeModuleCoupling(modules, new Set(modules.map((module) => module.id)))
  const presets = Object.keys(STARTER_PRESETS).map(resolvePreset).filter((preset) => !preset.isClassic)
  const enabledByPreset = presets.map((preset) => ({
    id: preset.id,
    modules: new Set(preset.modules.map((module) => module.id)),
  }))
  const shipped = new Set(enabledByPreset.flatMap(({ modules }) => [...modules]))
  const findings = report.findings
  const blocking = findings.filter((finding) => finding.rule !== 'R4' || shipped.has(finding.module))
  const presetBreaks = enabledByPreset.flatMap(({ id, modules }) => blocking
    .filter(({ module, target }) => modules.has(module) && !modules.has(target))
    .map((finding) => `${id}: ${key(finding)}`))
  return {
    findings,
    blocking: [...new Set(blocking.map(key))].sort((left, right) => left.localeCompare(right)),
    presetBreaks: [...new Set(presetBreaks)].sort((left, right) => left.localeCompare(right)),
  }
}

function readBaseline(): Baseline {
  const baseline: { version?: unknown; entries?: unknown } = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
  if (baseline.version !== 1 || !Array.isArray(baseline.entries)
    || baseline.entries.some((entry: unknown) => typeof entry !== 'string' || !rules.has(entry.split(':')[0]))
    || new Set(baseline.entries).size !== baseline.entries.length) {
    throw new Error('Invalid module coupling baseline.')
  }
  return { version: 1, entries: baseline.entries as string[] }
}

function main(args: string[]): void {
  const unknown = args.find((arg) => arg !== '--fail' && arg !== '--prune-baseline')
  if (unknown) throw new Error(`Unknown coupling check option '${unknown}'.`)
  const report = currentCouplingFindings()
  const baseline = readBaseline()
  const active = new Set(report.blocking)
  const recorded = new Set(baseline.entries)
  const stale = baseline.entries.filter((entry) => !active.has(entry))
  const added = report.blocking.filter((entry) => !recorded.has(entry))
  const summary: Partial<Record<CouplingRule, number>> = {}
  for (const finding of report.findings) summary[finding.rule] = (summary[finding.rule] ?? 0) + 1
  console.log('Module coupling findings', summary)
  console.log(`${added.length} new blocking pairs, ${stale.length} stale baseline pairs, ${report.presetBreaks.length} preset-breaking pairs.`)
  for (const entry of report.presetBreaks) console.error(entry)
  for (const entry of added) {
    const sample = report.findings.find((finding) => key(finding) === entry)
    console.error(`${entry} ${sample ? path.relative(root, sample.file) + ':' + (sample.line ?? 1) : ''}`)
  }
  if (args.includes('--prune-baseline')) {
    fs.writeFileSync(baselinePath, `${JSON.stringify({ version: 1, entries: baseline.entries.filter((entry) => active.has(entry)) }, null, 2)}\n`)
    console.log(`Removed ${stale.length} stale pairs. New pairs were not added.`)
  } else if (stale.length) {
    console.error('Remove resolved entries with yarn check:module-coupling --prune-baseline.')
  }
  if (args.includes('--fail') && (added.length || report.presetBreaks.length || (stale.length && !args.includes('--prune-baseline')))) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2))
