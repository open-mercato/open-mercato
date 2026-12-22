export type RenamedModule = {
  from: string
  to: string
  package: string
  since: string
  earliestRemoval: string
}

export type RenamedModuleManifest = readonly RenamedModule[]

export const RENAMED_MODULES: RenamedModuleManifest = Object.freeze([
  {
    from: 'sales_invoices_gl_posting',
    to: 'ledger_invoices',
    package: '@open-mercato/ledger',
    since: '0.11.0',
    earliestRemoval: '0.13.0',
  },
  {
    from: 'journal_entry_line_dimensions',
    to: 'ledger_dimensions',
    package: '@open-mercato/ledger',
    since: '0.11.0',
    earliestRemoval: '0.13.0',
  },
])

const MODULE_ID_PATTERN = /^[a-z][a-z0-9_]*$/

export function validateRenamedModules(manifest: RenamedModuleManifest): string[] {
  const problems: string[] = []
  const sources = new Set<string>()
  const targets = new Set<string>()
  for (const rename of manifest) {
    if (!MODULE_ID_PATTERN.test(rename.from)) problems.push(`invalid legacy module id "${rename.from}"`)
    if (!MODULE_ID_PATTERN.test(rename.to)) problems.push(`invalid module id "${rename.to}"`)
    if (rename.from === rename.to) problems.push(`module "${rename.from}" is renamed to itself`)
    if (sources.has(rename.from)) problems.push(`legacy module id "${rename.from}" is declared more than once`)
    if (targets.has(rename.to)) problems.push(`module id "${rename.to}" is the target of more than one rename`)
    if (!rename.package.startsWith('@')) problems.push(`package "${rename.package}" of "${rename.to}" is not a scoped package name`)
    sources.add(rename.from)
    targets.add(rename.to)
  }
  for (const rename of manifest) {
    if (sources.has(rename.to)) problems.push(`module id "${rename.to}" is itself renamed; chained renames are not supported`)
  }
  return problems
}

export function findRenamedModule(moduleId: string, manifest: RenamedModuleManifest = RENAMED_MODULES): RenamedModule | null {
  return manifest.find((rename) => rename.from === moduleId) ?? null
}

export function resolveRenamedModuleId(moduleId: string, manifest: RenamedModuleManifest = RENAMED_MODULES): string {
  return findRenamedModule(moduleId, manifest)?.to ?? moduleId
}

export function mapRenamedFeatureId(featureId: string, manifest: RenamedModuleManifest = RENAMED_MODULES): string {
  for (const rename of manifest) {
    if (featureId === rename.from) return rename.to
    if (featureId.startsWith(`${rename.from}.`)) return `${rename.to}${featureId.slice(rename.from.length)}`
  }
  return featureId
}

export function resolveRenamedCommandId(commandId: string, manifest: RenamedModuleManifest = RENAMED_MODULES): string {
  return mapRenamedFeatureId(commandId, manifest)
}

export function mapRenamedFeatureList(features: readonly string[], manifest: RenamedModuleManifest = RENAMED_MODULES): string[] {
  const mapped: string[] = []
  const seen = new Set<string>()
  for (const feature of features) {
    const next = mapRenamedFeatureId(feature, manifest)
    if (seen.has(next)) continue
    seen.add(next)
    mapped.push(next)
  }
  return mapped
}
