import fs from 'node:fs'
import path from 'node:path'
import { getModuleRequirementHint } from '@open-mercato/shared/modules/module-locators'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { analyzeModuleCoupling, optionalCapabilityLabel, PLATFORM_KERNEL } from './module-coupling/analyze'
import { buildModuleIndex, inactiveModuleDependencies, missingModuleRequirements, resolveIndexedModule, type IndexedModule } from './module-index'
import {
  movedCoreModuleDeprecationMessage,
  movedCoreModuleInstallHint,
  movedCoreModuleMissingPackageMessage,
  resolveMovedCoreModuleEntries,
  type MovedCoreModuleRedirect,
} from './moved-core-modules'
import { createResolver, readEnabledModulesFromConfig, type ModuleEntry, type PackageResolver } from './resolver'

const GROUPS = [
  'missing-kernel',
  'missing-hard',
  'moved-module',
  'inactive-optional',
  'undeclared-or-upstream',
  'missing-contributions',
  'dangling',
] as const

type Group = typeof GROUPS[number]
type Finding = {
  group: Group
  module: string
  target?: string
  kind?: string
  file?: string
  line?: number
  message: string
}

function cleanFileName(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/')
}

function printHelp(command: 'list' | 'doctor'): void {
  if (command === 'list') console.log('Usage: yarn mercato module list [--all] [--json]')
  else console.log('Usage: yarn mercato module doctor [--strict] [--json]')
}

function listModules(modules: IndexedModule[], json: boolean, all: boolean): void {
  const enabled = modules.filter((module) => module.enabled)
  const rows = modules.filter((module) => all || module.enabled).map((module) => ({
    id: module.id,
    package: module.packageName,
    version: module.version,
    enabled: module.enabled,
    requires: module.requires,
    optionalRequires: module.optionalRequires,
    requiredBy: enabled.filter((other) => other.requires.some((requirement) => resolveIndexedModule(requirement, modules) === module))
      .map((other) => other.id),
    ...(module.notAnalyzed ? { notAnalyzed: module.notAnalyzed } : {}),
  }))
  if (json) {
    console.log(JSON.stringify({ version: 1, modules: rows }, null, 2))
    return
  }
  for (const row of rows) {
    const status = row.enabled ? 'enabled' : 'installed'
    const version = row.version ? `@${row.version}` : ''
    console.log(`${row.id}  ${row.package}${version}  (${status})`)
    if (row.requires.length) console.log(`  Requires: ${row.requires.join(', ')}`)
    if (row.optionalRequires.length) console.log(`  Optional: ${row.optionalRequires.join(', ')}`)
    if (row.requiredBy.length) console.log(`  Required by: ${row.requiredBy.join(', ')}`)
    if (row.notAnalyzed) console.log(`  Not analyzed: ${row.notAnalyzed}`)
  }
}

function instructionFor(target: string, modules: IndexedModule[]): string {
  const installed = resolveIndexedModule(target, modules)
  if (installed?.packageName === '@app') return `Enable '${installed.id}' in src/modules.ts.`
  if (installed) return `yarn mercato module enable ${installed.packageName} --module ${installed.id}`
  return movedCoreModuleInstallHint(target) ?? getModuleRequirementHint(target)
}

function readMovedCoreModules(resolver: PackageResolver): { entries: ModuleEntry[]; redirects: MovedCoreModuleRedirect[] } {
  const configPath = resolver.getModulesConfigPath()
  if (!fs.existsSync(configPath)) return { entries: [], redirects: [] }
  try {
    return resolveMovedCoreModuleEntries(readEnabledModulesFromConfig(configPath), resolver)
  } catch (error) {
    reportTelemetryError(error, { module: 'cli', code: 'cli.module_diagnostics_config_read_failed' })
    return { entries: [], redirects: [] }
  }
}

function movedModuleFindings(redirects: MovedCoreModuleRedirect[]): Finding[] {
  return redirects.map((redirect) => ({
    group: 'moved-module',
    module: redirect.moduleId,
    target: redirect.packageName,
    kind: redirect.installed ? 'legacy-activation' : 'missing-package',
    message: redirect.installed
      ? movedCoreModuleDeprecationMessage(redirect)
      : movedCoreModuleMissingPackageMessage(redirect),
  }))
}

function doctorFindings(modules: IndexedModule[], root: string, movedFindings: Finding[] = []): Finding[] {
  const enabled = modules.filter((module) => module.enabled)
  const enabledIds = new Set(enabled.map((module) => module.id))
  const findings: Finding[] = PLATFORM_KERNEL.filter((id) => !enabledIds.has(id)).map((module) => ({
    group: 'missing-kernel',
    module,
    message: `Enable kernel module '${module}' in src/modules.ts.`,
  }))
  findings.push(...movedFindings)
  for (const module of enabled) {
    for (const { requirement, path: chain } of missingModuleRequirements(module, modules)) {
      findings.push({
        group: 'missing-hard',
        module: module.id,
        target: requirement,
        message: `${chain.join(' → ')} is required. ${instructionFor(requirement, modules)}`,
      })
    }
  }
  for (const { source, target } of inactiveModuleDependencies(modules)) {
    const label = optionalCapabilityLabel(source, resolveIndexedModule(target, modules)?.id ?? target)
    findings.push({
      group: 'inactive-optional',
      module: source.id,
      target,
      message: `${label ?? `Optional module '${target}'`} is inactive. ${instructionFor(target, modules)}`,
    })
  }
  const coupling = analyzeModuleCoupling(modules)
  for (const finding of coupling.findings) {
    if (finding.rule === 'R4' || (enabledIds.has(finding.target) && finding.rule !== 'R2')) continue
    findings.push({
      group: 'undeclared-or-upstream',
      module: finding.module,
      target: finding.target,
      kind: finding.kind,
      file: cleanFileName(root, finding.file),
      line: finding.line,
      message: finding.message,
    })
  }
  for (const finding of coupling.contributions) {
    findings.push({
      group: 'missing-contributions',
      module: finding.module,
      target: finding.spotId,
      file: cleanFileName(root, finding.file),
      line: finding.line,
      message: `Host '${finding.spotId}' needs ${finding.minimum} enabled contributions, found ${finding.count}.`,
    })
  }
  for (const reference of coupling.dangling) {
    findings.push({
      group: 'dangling',
      module: reference.module,
      target: reference.value,
      kind: reference.kind,
      file: cleanFileName(root, reference.file),
      line: reference.line,
      message: `No installed module owns '${reference.value}'.`,
    })
  }
  const seen = new Set<string>()
  return findings.filter((finding) => {
    const key = JSON.stringify(finding)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function runModuleDiagnostics(
  command: 'list' | 'doctor',
  args: string[],
  resolver: PackageResolver = createResolver(),
): number {
  if (args.includes('--help') || args.includes('-h')) {
    printHelp(command)
    return 0
  }
  const commandFlag = command === 'list' ? '--all' : '--strict'
  const invalid = args.find((arg) => arg !== '--json' && arg !== commandFlag)
  if (invalid) {
    console.error(`Unknown module ${command} option '${invalid}'.`)
    return 1
  }
  const json = args.includes('--json')
  const moved = readMovedCoreModules(resolver)
  const indexResolver = moved.redirects.some((redirect) => !redirect.installed)
    ? { ...resolver, loadEnabledModules: () => moved.entries }
    : resolver
  const modules = buildModuleIndex(indexResolver, command === 'doctor' || args.includes('--all'))
  if (command === 'list') {
    listModules(modules, json, args.includes('--all'))
    return 0
  }
  const enabled = modules.filter((module) => module.enabled).map((module) => module.id)
  const notAnalyzed = modules.filter((module) => module.enabled && module.notAnalyzed)
    .map((module) => ({ module: module.id, reason: module.notAnalyzed }))
  const findings = doctorFindings(modules, resolver.getAppDir(), movedModuleFindings(moved.redirects))
  if (json) console.log(JSON.stringify({ version: 1, enabled, findings, ...(notAnalyzed.length ? { notAnalyzed } : {}) }, null, 2))
  else {
    for (const group of GROUPS) {
      const rows = findings.filter((finding) => finding.group === group)
      console.log(`${group} (${rows.length})`)
      for (const row of rows) {
        const location = row.file ? ` (${row.file}${row.line ? `:${row.line}` : ''})` : ''
        console.log(`  ${row.module}: ${row.message}${location}`)
      }
    }
    for (const row of notAnalyzed) console.log(`Not analyzed: ${row.module} (${row.reason})`)
  }
  const strict = args.includes('--strict')
  return findings.some((finding) =>
    finding.group === 'missing-kernel' || finding.group === 'missing-hard'
    || (finding.group === 'moved-module' && finding.kind === 'missing-package')
    || (strict && finding.group !== 'inactive-optional')) ? 1 : 0
}
