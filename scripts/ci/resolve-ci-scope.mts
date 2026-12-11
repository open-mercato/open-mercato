// Pure CI scope resolver: changed files + PR labels → test level, integration modules, lane.
// Config lives in .github/ci-scope.json (schema next to it). Design and rollout:
// .ai/specs/2026-11-25-batch-merge-and-green-tag-release-process.md, Phase 2.
// The ci.yml prepare job loads this file and ci-scope.json from the PR's base commit and runs
// them from inline drivers; keep the exports they import (parseCiScopeConfig, resolveCiScope,
// resolveJobScope, resolveStepScope, CiScopeError) stable. scripts/__tests__/resolve-ci-scope.test.ts proves parity with the
// pre-resolver logic for unlabelled PRs. The job-scope step imports resolveJobScope the same way
// and runs every job when the base copy predates it. Run with plain `node` — Node strips the type annotations.

export const SCOPE_CONTROL_PATHS: readonly string[] = [
  '.github/ci-scope.json',
  '.github/ci-scope.schema.json',
  'scripts/ci/resolve-ci-scope.mts',
  'scripts/ci/run-related-unit-tests.mts',
  'scripts/ci/plan-integration-shards.mts',
  'scripts/ci/integration-spec-durations.mts',
  'scripts/ci/integration-gate.mts',
]

export const AREA_LABEL_PREFIX = 'ci-area:'
const CI_LABEL_PREFIX = 'ci-'
const DEFAULT_LEVEL = 'scoped'
const MODULE_PATH_PATTERN = /(?:packages\/[^/]+|apps\/[^/]+)\/src\/modules\/([^/]+)/g
const INTEGRATION_SPEC_PATH_PATTERN = /^(?:packages|apps)\/[^/]+\/(?:.+\/)?__integration__\/.+$/
const CREATE_APP_TEMPLATE_PREFIX = 'packages/create-app/template/'

export function isIntegrationSpecPath(file: string): boolean {
  if (file.startsWith(CREATE_APP_TEMPLATE_PREFIX)) return false
  return INTEGRATION_SPEC_PATH_PATTERN.test(file)
}

function toIntegrationSpecTarget(file: string): string | null {
  if (file.includes(',') || file.includes('\n')) return null
  if (file.endsWith('.spec.ts')) return file
  if (file.endsWith('.meta.ts')) {
    const basename = file.slice(file.lastIndexOf('/') + 1)
    if (basename === 'meta.ts') return null
    return `${file.slice(0, -'.meta.ts'.length)}.spec.ts`
  }
  return null
}

export type CiScopeConfig = {
  default: 'scoped'
  levels: string[]
  implies: Record<string, string>
  areas: Record<string, string[]>
  ignoredLabels: string[]
  fullSuitePatterns: string[]
  docsOnly: string[]
  packageScopedJobs: Record<string, PackageScopedJob>
}

export type PackageScopedJob = {
  packages: string[]
  paths: string[]
  modules?: Record<string, string[]>
}

export type CiScopeInput = {
  event?: 'pull_request' | 'push'
  changedFiles: readonly string[]
  labels: readonly string[]
  headRef: string
  baseRef: string
  isFork: boolean
}

export type CiScopeLane = 'code' | 'docs'

export type CiScopeResult = {
  level: string
  lane: CiScopeLane
  modules: string[]
  changedModules: string[]
  areas: string[]
  areaModules: string[]
  closestModules: string[]
  changedSpecs: string[]
  skipIntegration: boolean
  integrationSpecs: string[]
  reasons: string[]
  summary: string
}

export class CiScopeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CiScopeError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new CiScopeError(`ci-scope.json: "${field}" must be an array of non-empty strings`)
  }
  return value as string[]
}

const CONFIG_KEYS = ['default', 'levels', 'implies', 'areas', 'ignoredLabels', 'fullSuitePatterns', 'docsOnly', 'packageScopedJobs']

export function parseCiScopeConfig(raw: unknown): CiScopeConfig {
  if (!isRecord(raw)) throw new CiScopeError('ci-scope.json: expected a JSON object')
  for (const key of Object.keys(raw)) {
    if (key !== '$schema' && !CONFIG_KEYS.includes(key)) throw new CiScopeError(`ci-scope.json: unknown key "${key}"`)
  }
  if (raw.default !== DEFAULT_LEVEL) throw new CiScopeError(`ci-scope.json: "default" must be "${DEFAULT_LEVEL}"`)

  const levels = stringArray(raw.levels, 'levels')
  if (levels.length === 0) throw new CiScopeError('ci-scope.json: "levels" must not be empty')
  for (const label of levels) {
    if (!/^ci-[a-z][a-z0-9-]*$/.test(label)) throw new CiScopeError(`ci-scope.json: level label "${label}" must look like ci-<name>`)
  }
  if (new Set(levels).size !== levels.length) throw new CiScopeError('ci-scope.json: duplicate level label')

  if (!isRecord(raw.implies)) throw new CiScopeError('ci-scope.json: "implies" must be an object')
  const implies: Record<string, string> = {}
  for (const [label, level] of Object.entries(raw.implies)) {
    if (typeof level !== 'string' || !levels.includes(level)) {
      throw new CiScopeError(`ci-scope.json: implies["${label}"] must be one of ${levels.join(', ')}`)
    }
    implies[label] = level
  }

  if (!isRecord(raw.areas)) throw new CiScopeError('ci-scope.json: "areas" must be an object')
  const areas: Record<string, string[]> = {}
  const owner = new Map<string, string>()
  for (const [area, modules] of Object.entries(raw.areas)) {
    if (!/^[a-z][a-z0-9-]*$/.test(area)) throw new CiScopeError(`ci-scope.json: area name "${area}" must be kebab-case`)
    const list = stringArray(modules, `areas.${area}`)
    if (list.length === 0) throw new CiScopeError(`ci-scope.json: area "${area}" has no modules`)
    for (const moduleId of list) {
      const previous = owner.get(moduleId)
      if (previous) throw new CiScopeError(`ci-scope.json: module "${moduleId}" is in both "${previous}" and "${area}"`)
      owner.set(moduleId, area)
    }
    areas[area] = list
  }

  const ignoredLabels = stringArray(raw.ignoredLabels, 'ignoredLabels')
  const fullSuitePatterns = stringArray(raw.fullSuitePatterns, 'fullSuitePatterns')
  if (fullSuitePatterns.length === 0) throw new CiScopeError('ci-scope.json: "fullSuitePatterns" must not be empty')
  for (const pattern of fullSuitePatterns) {
    try {
      new RegExp(pattern)
    } catch {
      throw new CiScopeError(`ci-scope.json: fullSuitePatterns entry "${pattern}" is not a valid regular expression`)
    }
  }
  const docsOnly = stringArray(raw.docsOnly, 'docsOnly')
  const packageScopedJobs = parsePackageScopedJobs(raw.packageScopedJobs)

  return { default: DEFAULT_LEVEL, levels, implies, areas, ignoredLabels, fullSuitePatterns, docsOnly, packageScopedJobs }
}

function parsePackageScopedJobs(raw: unknown): Record<string, PackageScopedJob> {
  if (!isRecord(raw)) throw new CiScopeError('ci-scope.json: "packageScopedJobs" must be an object')
  const jobs: Record<string, PackageScopedJob> = {}
  for (const [jobId, job] of Object.entries(raw)) {
    if (!/^[a-z][a-z0-9-]*$/.test(jobId)) throw new CiScopeError(`ci-scope.json: packageScopedJobs key "${jobId}" must be a kebab-case ci.yml job id`)
    if (!isRecord(job)) throw new CiScopeError(`ci-scope.json: packageScopedJobs.${jobId} must be an object`)
    for (const key of Object.keys(job)) {
      if (key !== 'packages' && key !== 'paths' && key !== 'modules') throw new CiScopeError(`ci-scope.json: packageScopedJobs.${jobId} has unknown key "${key}"`)
    }
    const packages = stringArray(job.packages, `packageScopedJobs.${jobId}.packages`)
    if (packages.length === 0) throw new CiScopeError(`ci-scope.json: packageScopedJobs.${jobId}.packages must not be empty`)
    const parsed: PackageScopedJob = { packages, paths: stringArray(job.paths, `packageScopedJobs.${jobId}.paths`) }
    if (job.modules !== undefined) {
      if (!isRecord(job.modules)) throw new CiScopeError(`ci-scope.json: packageScopedJobs.${jobId}.modules must be an object`)
      const modules: Record<string, string[]> = {}
      for (const [packageName, moduleIds] of Object.entries(job.modules)) {
        if (!packages.includes(packageName)) throw new CiScopeError(`ci-scope.json: packageScopedJobs.${jobId}.modules key "${packageName}" is not in its packages`)
        const list = stringArray(moduleIds, `packageScopedJobs.${jobId}.modules.${packageName}`)
        if (list.length === 0) throw new CiScopeError(`ci-scope.json: packageScopedJobs.${jobId}.modules.${packageName} must not be empty`)
        modules[packageName] = list
      }
      parsed.modules = modules
    }
    jobs[jobId] = parsed
  }
  return jobs
}

function escapeRegExp(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
}

export function globToRegExp(glob: string): RegExp {
  let source = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*' && glob[index + 1] === '*') {
      if (glob[index + 2] === '/') {
        source += '(?:[^/]+/)*'
        index += 2
      } else {
        source += '.*'
        index += 1
      }
    } else if (char === '*') {
      source += '[^/]*'
    } else {
      source += escapeRegExp(char)
    }
  }
  return new RegExp(`^${source}$`)
}

function labelPatternMatches(pattern: string, label: string): boolean {
  if (!pattern.includes('*')) return pattern.toLowerCase() === label.toLowerCase()
  return new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`, 'i').test(label)
}

function isIgnoredLabel(label: string, config: CiScopeConfig): boolean {
  return config.ignoredLabels.some((ignored) => ignored.toLowerCase() === label)
}

export function extractChangedModules(changedFiles: readonly string[]): string[] {
  const modules = new Set<string>()
  for (const file of changedFiles) {
    for (const match of file.matchAll(MODULE_PATH_PATTERN)) modules.add(match[1])
  }
  return [...modules].sort()
}

export function fullSuitePattern(config: CiScopeConfig): RegExp {
  return new RegExp(config.fullSuitePatterns.join('|'))
}

export function validateCiLabels(labels: readonly string[], config: CiScopeConfig): void {
  const unknown = labels.filter((original) => {
    const label = original.toLowerCase()
    if (!label.startsWith(CI_LABEL_PREFIX)) return false
    if (config.levels.includes(label) || isIgnoredLabel(label, config)) return false
    if (label.startsWith(AREA_LABEL_PREFIX)) return !Object.hasOwn(config.areas, label.slice(AREA_LABEL_PREFIX.length))
    return true
  })
  if (unknown.length === 0) return
  const known = [...config.levels, ...Object.keys(config.areas).map((area) => `${AREA_LABEL_PREFIX}${area}`)]
  throw new CiScopeError(
    `Unknown CI label${unknown.length > 1 ? 's' : ''} ${unknown.map((label) => `"${label}"`).join(', ')}. ` +
      `Known ci-* labels: ${known.join(', ')}. Fix the label on the PR, or add it to .github/ci-scope.json.`,
  )
}

export function isScopeLabel(original: string, config: CiScopeConfig): boolean {
  const label = original.toLowerCase()
  if (isIgnoredLabel(label, config)) return false
  if (label.startsWith(CI_LABEL_PREFIX)) return true
  return Object.keys(config.implies).some((pattern) => labelPatternMatches(pattern, label))
}

function levelName(label: string): string {
  return label.slice(CI_LABEL_PREFIX.length)
}

export function resolveCiScope(input: CiScopeInput, config: CiScopeConfig): CiScopeResult {
  validateCiLabels(input.labels, config)

  const ranks = [DEFAULT_LEVEL, ...config.levels.map(levelName)]
  const fullLevel = ranks[ranks.length - 1]
  const lowestRaisedLevel = ranks[1]
  let level = DEFAULT_LEVEL
  const reasons: string[] = []
  const raise = (target: string, reason: string) => {
    reasons.push(reason)
    if (ranks.indexOf(target) > ranks.indexOf(level)) level = target
  }

  const changedModules = extractChangedModules(input.changedFiles)
  const event = input.event ?? 'pull_request'

  if (event !== 'pull_request') raise(fullLevel, `${event} event`)

  if (input.changedFiles.length === 0) raise(fullLevel, 'no changed files reported (an empty or failed diff cannot be scoped)')

  const controlFiles = input.changedFiles.filter((file) => SCOPE_CONTROL_PATHS.includes(file))
  if (controlFiles.length > 0) raise(fullLevel, `CI scope files changed (${controlFiles.join(', ')})`)

  const sharedPattern = fullSuitePattern(config)
  const sharedFiles = input.changedFiles.filter((file) => sharedPattern.test(file))
  if (sharedFiles.length > 0) raise(fullLevel, `shared code changed (${sharedFiles.length} file${sharedFiles.length > 1 ? 's' : ''}, e.g. ${sharedFiles[0]})`)

  const areas: string[] = []
  if (event === 'pull_request' && !input.isFork) {
    if (input.headRef.toLowerCase().startsWith('stabilize/')) raise(fullLevel, `stabilization branch ${input.headRef}`)
    for (const original of input.labels) {
      const label = original.toLowerCase()
      if (config.levels.includes(label)) raise(levelName(label), `label ${label}`)
      else if (label.startsWith(AREA_LABEL_PREFIX)) {
        const area = label.slice(AREA_LABEL_PREFIX.length)
        areas.push(area)
        raise(lowestRaisedLevel, `label ${label}`)
      } else {
        const implied = Object.entries(config.implies)
          .filter(([pattern]) => labelPatternMatches(pattern, label))
          .map(([, impliedLevel]) => impliedLevel)
          .reduce<string | null>((highest, candidate) => (highest === null || ranks.indexOf(levelName(candidate)) > ranks.indexOf(levelName(highest)) ? candidate : highest), null)
        if (implied) raise(levelName(implied), `label ${label} implies ${implied}`)
      }
    }
  } else if (event === 'pull_request' && input.labels.some((label) => isScopeLabel(label, config))) {
    reasons.push('fork PR: labels do not change the scope')
  }
  areas.sort()

  const areaModules = [...new Set(areas.flatMap((area) => config.areas[area]))].sort()
  const scopedModules = [...new Set([...changedModules, ...areaModules])].sort()
  if (level !== DEFAULT_LEVEL && level !== fullLevel && scopedModules.length === 0) {
    raise(fullLevel, `${level} requested but no module changed and no ci-area label`)
  }
  const allIntegrationSpecPaths =
    event === 'pull_request' &&
    level === DEFAULT_LEVEL &&
    areas.length === 0 &&
    input.changedFiles.length > 0 &&
    input.changedFiles.every(isIntegrationSpecPath)
  let integrationSpecs: string[] = []
  if (allIntegrationSpecPaths) {
    const mapped = input.changedFiles.map(toIntegrationSpecTarget)
    if (mapped.every((spec): spec is string => spec !== null)) {
      integrationSpecs = [...new Set(mapped)].sort()
    }
  }
  const modules = level === fullLevel ? [] : scopedModules
  const closestModules = level === fullLevel
    ? []
    : extractChangedModules(input.changedFiles.filter((file) => !isIntegrationSpecPath(file) || toIntegrationSpecTarget(file) === null))
        .filter((moduleId) => !areaModules.includes(moduleId))
  const changedSpecs = level === fullLevel
    ? []
    : [...new Set(input.changedFiles.filter(isIntegrationSpecPath).map(toIntegrationSpecTarget).filter((spec): spec is string => spec !== null))].sort()
  const skipIntegration = level !== fullLevel && modules.length === 0 && integrationSpecs.length === 0

  const docsPatterns = config.docsOnly.map(globToRegExp)
  const docsOnly = input.changedFiles.length > 0 && input.changedFiles.every((file) => docsPatterns.some((pattern) => pattern.test(file)))
  const lane: CiScopeLane = docsOnly && level === DEFAULT_LEVEL && modules.length === 0 ? 'docs' : 'code'

  return {
    level,
    lane,
    modules,
    changedModules,
    areas,
    areaModules,
    closestModules,
    changedSpecs,
    skipIntegration,
    integrationSpecs,
    reasons,
    summary: summarize({ level, lane, changedModules, areas, reasons, fullLevel, skipIntegration, integrationSpecs }),
  }
}

export const MERGE_QUEUE_LABEL = 'merge-queue'
const BATCH_BRANCH_PREFIX = 'stabilize/'

export type IntegrationLane = 'required' | 'informational'

export type IntegrationLaneInput = {
  event?: string
  labels: readonly string[]
  headRef: string
  baseRef: string
}

export type IntegrationLaneDecision = {
  lane: IntegrationLane
  reason: string
}

// Whether integration results block the run (`integration-gate` fails on a red integration job).
// Ordinary PRs get informational integration: it still runs, scoped as resolveCiScope decides,
// but only lint, typecheck, unit tests and the scoped `test` extras gate them. Integration is
// required on pushes (main, release lines), merge_group events, the batch PR (`stabilize/` head),
// PRs into a batch branch, and any PR carrying `merge-queue` — fork PRs included, because the
// label only ever makes the run stricter. Anything this function does not recognise is required.
export function resolveIntegrationLane(input: IntegrationLaneInput): IntegrationLaneDecision {
  const event = input.event ?? 'pull_request'
  if (event !== 'pull_request') return { lane: 'required', reason: `${event} event` }
  if (input.headRef.toLowerCase().startsWith(BATCH_BRANCH_PREFIX)) return { lane: 'required', reason: `batch branch ${input.headRef}` }
  if (input.baseRef.toLowerCase().startsWith(BATCH_BRANCH_PREFIX)) return { lane: 'required', reason: `pull request into batch branch ${input.baseRef}` }
  if (input.labels.some((label) => label.trim().toLowerCase() === MERGE_QUEUE_LABEL)) return { lane: 'required', reason: `label ${MERGE_QUEUE_LABEL}` }
  return { lane: 'informational', reason: `ordinary pull request (add ${MERGE_QUEUE_LABEL} to make integration blocking)` }
}

export type WorkspaceLocation = {
  name: string
  path: string
}

export type JobScopeInput = {
  level: string
  changedFiles: readonly string[]
  affectedPackages: readonly string[] | null
  areaModules?: readonly string[]
  workspaces?: readonly WorkspaceLocation[] | null
  areaPackages?: readonly string[]
}

export type JobScopeDecision = {
  run: boolean
  reason: string
  packages?: string[] | null
}

function isJobSourceFile(file: string, isDocsFile: (file: string) => boolean): boolean {
  return !isIntegrationSpecPath(file) && !isDocsFile(file) && !/\.mdx?$/i.test(file)
}

export function changedWorkspaceFiles(
  changedFiles: readonly string[],
  workspaces: readonly WorkspaceLocation[],
  config: CiScopeConfig,
): Map<string, string[]> {
  const docsPatterns = config.docsOnly.map(globToRegExp)
  const isDocsFile = (file: string): boolean => docsPatterns.some((pattern) => pattern.test(file))
  const touched = new Map<string, string[]>()
  for (const file of changedFiles) {
    if (!isJobSourceFile(file, isDocsFile)) continue
    const owner = workspaces
      .map((workspace) => ({ ...workspace, path: workspace.path.replace(/\/+$/, '') }))
      .filter((workspace) => file.startsWith(`${workspace.path}/`))
      .sort((left, right) => right.path.length - left.path.length)[0]
    if (!owner) continue
    const relative = file.slice(owner.path.length + 1)
    touched.set(owner.name, [...(touched.get(owner.name) ?? []), relative])
  }
  return touched
}

function touchesJobModules(relativeFiles: readonly string[], moduleIds: readonly string[] | undefined): boolean {
  if (!moduleIds) return relativeFiles.length > 0
  return relativeFiles.some((file) => {
    const match = /^src\/modules\/([^/]+)\//.exec(file)
    return !match || moduleIds.includes(match[1])
  })
}

function fullLevelName(config: CiScopeConfig): string {
  return levelName(config.levels[config.levels.length - 1])
}

export function resolveJobScope(input: JobScopeInput, config: CiScopeConfig): Record<string, JobScopeDecision> {
  const decisions: Record<string, JobScopeDecision> = {}
  const integrationOnlyWithoutAreas =
    input.changedFiles.length > 0 &&
    input.changedFiles.every(isIntegrationSpecPath) &&
    (input.areaModules?.length ?? 0) === 0
  for (const [jobId, job] of Object.entries(config.packageScopedJobs)) {
    if (input.level === fullLevelName(config)) {
      decisions[jobId] = { run: true, reason: `${input.level} suite` }
      continue
    }
    if (input.affectedPackages === null) {
      decisions[jobId] = { run: true, reason: 'affected packages unknown (turbo did not report them)' }
      continue
    }
    if (Array.isArray(input.workspaces)) {
      const changedByPackage = changedWorkspaceFiles(input.changedFiles, input.workspaces, config)
      const areaModules = input.areaModules ?? []
      const touched = new Set(
        job.packages.filter((name) => {
          const moduleIds = job.modules?.[name]
          if (touchesJobModules(changedByPackage.get(name) ?? [], moduleIds)) return true
          if (moduleIds) return areaModules.some((moduleId) => moduleIds.includes(moduleId))
          return (input.areaPackages ?? []).includes(name)
        }),
      )
      const pathPatterns = job.paths.map(globToRegExp)
      const paths = input.changedFiles.filter((file) => pathPatterns.some((pattern) => pattern.test(file)))
      if (paths.length > 0) {
        decisions[jobId] = { run: true, reason: `changed: ${paths.join(', ')}`, packages: null }
        continue
      }
      const packages = job.packages.filter((name) => touched.has(name))
      if (packages.length > 0) {
        decisions[jobId] = { run: true, reason: `changed or ci-area labelled: ${packages.join(', ')}`, packages }
        continue
      }
      decisions[jobId] = { run: false, reason: `out of scope · none of ${job.packages.join(', ')} changed`, packages: [] }
      continue
    }
    if (integrationOnlyWithoutAreas) {
      decisions[jobId] = { run: false, reason: 'out of scope · no runtime or unit-test package files changed' }
      continue
    }
    const packages = job.packages.filter((name) => input.affectedPackages?.includes(name))
    if (packages.length > 0) {
      decisions[jobId] = { run: true, reason: `affected: ${packages.join(', ')}` }
      continue
    }
    const pathPatterns = job.paths.map(globToRegExp)
    const paths = input.changedFiles.filter((file) => pathPatterns.some((pattern) => pattern.test(file)))
    if (paths.length > 0) {
      decisions[jobId] = { run: true, reason: `changed: ${paths.join(', ')}` }
      continue
    }
    decisions[jobId] = { run: false, reason: `out of scope · none of ${job.packages.join(', ')} is affected` }
  }
  return decisions
}

export type StepScopeInput = {
  level: string
  changedFiles: readonly string[]
  changedModules: readonly string[]
  areaModules: readonly string[]
  integrationSpecs: readonly string[]
  reasons?: readonly string[]
}

export type StepScopeResult = {
  runFullUnitTests: boolean
  runTypecheck: boolean
  runRedisTests: boolean
  runMarkitdown: boolean
  runPackedKernel: boolean
  runDsScaffold: boolean
  runCreateAppParity: boolean
  runDocumentsBundles: boolean
  runDockerBuild: boolean
  runAuthRateLimit: boolean
  runConfigsOmitted: boolean
  runGatewayAutopay: boolean
}

const ROOT_TSCONFIG_PATTERN = /^tsconfig(?:\.[^/]+)?\.json$/
export const ROOT_UNIT_TEST_INFRA_PATHS: readonly (string | RegExp)[] = [
  'package.json',
  'yarn.lock',
  '.yarnrc.yml',
  'turbo.json',
  'jest.config.base.cjs',
  'jest.setup.ts',
  'jest.dom.setup.ts',
  'scripts/jest-mikroorm-transformer.cjs',
  'scripts/jest-typescript-resolver.cjs',
  '.github/workflows/ci.yml',
  'scripts/ci/run-related-unit-tests.mts',
  ROOT_TSCONFIG_PATTERN,
]
const TYPECHECK_FILE_PATTERN =
  /(?:\.(?:[cm]?[tj]sx?|json|css|sql)|(?:^|\/)(?:yarn\.lock|\.yarnrc\.yml))$/i
const AUTH_RATE_LIMIT_MODULES = new Set(['auth', 'customer_accounts', 'ratelimit_probe'])
const CONFIGS_OMITTED_MODULES = new Set(['entities', 'configs'])
const REDIS_TEST_MODULES = new Set(['customer_accounts'])
const GATEWAY_AUTOPAY_MODULES = new Set(['gateway_autopay', 'payment_gateways', 'scheduler'])
const GATEWAY_AUTOPAY_PATH_PREFIXES = [
  'packages/gateway-autopay/',
  'packages/scheduler/',
  'packages/core/src/modules/payment_gateways/',
  'packages/core/src/helpers/integration/',
]
const GATEWAY_AUTOPAY_PATHS = ['apps/mercato/src/modules.ts', 'scripts/ci/app-build-archive.sh']
const REDIS_TEST_MODULE_PATH_PREFIXES = [...REDIS_TEST_MODULES].map((moduleId) => `packages/core/src/modules/${moduleId}/`)

function isRootUnitTestInfraPath(file: string): boolean {
  return ROOT_UNIT_TEST_INFRA_PATHS.some((entry) => (typeof entry === 'string' ? file === entry : entry.test(file)))
}

export function isTypecheckRelevantPath(file: string): boolean {
  if (file.startsWith('apps/docs/')) return false
  return TYPECHECK_FILE_PATTERN.test(file)
}

export function resolveStepScope(input: StepScopeInput, config: CiScopeConfig): StepScopeResult {
  const fullLevel = fullLevelName(config)
  const docsPatterns = config.docsOnly.map(globToRegExp)
  const isDocsFile = (file: string): boolean => docsPatterns.some((pattern) => pattern.test(file))
  const nonIntegrationFiles = input.changedFiles.filter((file) => !isIntegrationSpecPath(file))

  const fullLevelLabelReason = `label ${CI_LABEL_PREFIX}${fullLevel}`
  const isExplicitFullSuiteReason = (reason: string): boolean =>
    reason === fullLevelLabelReason ||
    reason.startsWith('stabilization branch ') ||
    (reason.endsWith(' event') && !reason.startsWith('label '))
  const requestedFullSuite = input.reasons
    ? input.level === fullLevel && input.reasons.some(isExplicitFullSuiteReason)
    : input.level !== DEFAULT_LEVEL

  const runFullUnitTests =
    requestedFullSuite ||
    input.changedFiles.length === 0 ||
    input.changedFiles.some(isRootUnitTestInfraPath)

  const runTypecheck =
    runFullUnitTests ||
    input.areaModules.length > 0 ||
    input.changedFiles.some((file) => !isDocsFile(file) && isTypecheckRelevantPath(file))

  const runRedisTests =
    runFullUnitTests ||
    input.areaModules.some((moduleId) => REDIS_TEST_MODULES.has(moduleId)) ||
    nonIntegrationFiles.some(
      (file) =>
        file.startsWith('packages/cache/') ||
        file.startsWith('packages/queue/') ||
        file.startsWith('packages/shared/src/lib/crud/') ||
        REDIS_TEST_MODULE_PATH_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
        file === 'package.json' ||
        file === 'yarn.lock' ||
        file === 'jest.config.base.cjs',
    )

  const runMarkitdown =
    runFullUnitTests ||
    nonIntegrationFiles.some(
      (file) =>
        file.startsWith('packages/core/src/modules/attachments/') ||
        file.startsWith('packages/documents/') ||
        file.startsWith('packages/ai-assistant/') ||
        file === 'package.json' ||
        file === 'yarn.lock',
    )

  const runPackedKernel =
    runFullUnitTests ||
    nonIntegrationFiles.some(
      (file) =>
        file.startsWith('packages/create-app/') ||
        file.startsWith('packages/cli/') ||
        file.startsWith('apps/mercato/src/app/') ||
        file.startsWith('config/verdaccio/') ||
        file === 'docker-compose.yml' ||
        file === 'package.json' ||
        file === 'yarn.lock' ||
        file === '.yarnrc.yml' ||
        ROOT_TSCONFIG_PATTERN.test(file),
    )

  const runDsScaffold =
    runFullUnitTests ||
    nonIntegrationFiles.some(
      (file) =>
        file.startsWith('packages/cli/') ||
        file.startsWith('packages/eslint-plugin-ds/') ||
        file === 'eslint.ds.config.mjs' ||
        file.startsWith('packages/ui/'),
    )

  const runCreateAppParity =
    runFullUnitTests ||
    nonIntegrationFiles.some(
      (file) =>
        file.startsWith('apps/mercato/') ||
        file.startsWith('packages/create-app/'),
    )

  const runDocumentsBundles =
    runFullUnitTests ||
    nonIntegrationFiles.some(
      (file) =>
        file.startsWith('packages/documents/') ||
        file.startsWith('apps/mercato/'),
    )

  const runDockerBuild =
    input.level === fullLevel ||
    input.changedFiles.length === 0 ||
    input.changedFiles.some(
      (file) =>
        file.startsWith('apps/docs/') ||
        file === 'Dockerfile' ||
        /(?:^|\/)Dockerfile(?:\.[^/]+)?$/.test(file) ||
        file.startsWith('docker/') ||
        file === '.dockerignore' ||
        file === 'turbo.json' ||
        file === 'tsconfig.json' ||
        file === 'tsconfig.base.json' ||
        file === 'package.json' ||
        file === 'yarn.lock' ||
        file === '.yarnrc.yml',
    )

  const allModules = [...input.changedModules, ...input.areaModules]
  const runAuthRateLimit =
    input.level === fullLevel ||
    runFullUnitTests ||
    allModules.some((moduleId) => AUTH_RATE_LIMIT_MODULES.has(moduleId)) ||
    input.integrationSpecs.some((spec) => spec.includes('TC-AUTH-016'))

  const nonIntegrationChangedModules = extractChangedModules(nonIntegrationFiles)
  const runConfigsOmitted =
    input.level === fullLevel ||
    runFullUnitTests ||
    input.areaModules.some((moduleId) => CONFIGS_OMITTED_MODULES.has(moduleId)) ||
    nonIntegrationChangedModules.some((moduleId) => CONFIGS_OMITTED_MODULES.has(moduleId))

  const runGatewayAutopay =
    input.level === fullLevel ||
    runFullUnitTests ||
    allModules.some((moduleId) => GATEWAY_AUTOPAY_MODULES.has(moduleId)) ||
    input.changedFiles.some(
      (file) => GATEWAY_AUTOPAY_PATH_PREFIXES.some((prefix) => file.startsWith(prefix)) || GATEWAY_AUTOPAY_PATHS.includes(file),
    )

  return {
    runFullUnitTests,
    runTypecheck,
    runRedisTests,
    runMarkitdown,
    runPackedKernel,
    runDsScaffold,
    runCreateAppParity,
    runDocumentsBundles,
    runDockerBuild,
    runAuthRateLimit,
    runConfigsOmitted,
    runGatewayAutopay,
  }
}

function summarize({ level, lane, changedModules, areas, reasons, fullLevel, skipIntegration, integrationSpecs }: {
  level: string
  lane: CiScopeLane
  changedModules: string[]
  areas: string[]
  reasons: string[]
  fullLevel: string
  skipIntegration: boolean
  integrationSpecs: string[]
}): string {
  if (lane === 'docs') return `${level} · docs lane (documentation-only change)`
  if (level === fullLevel) return `${level} · ${reasons.join('; ')}`
  if (skipIntegration) return `${level} · no integration tests (no module changed)${reasons.length ? ` · ${reasons.join('; ')}` : ''}`
  if (integrationSpecs.length > 0) {
    const extra = reasons.filter((reason) => !reason.startsWith(`label ${AREA_LABEL_PREFIX}`))
    const target = `${integrationSpecs.length} spec${integrationSpecs.length === 1 ? '' : 's'} (${integrationSpecs.join(', ')})`
    return `${level} · ${target}${extra.length ? ` · ${extra.join('; ')}` : ''}`
  }
  const parts: string[] = []
  if (changedModules.length) parts.push(`${changedModules.join(', ')} (changed)`)
  for (const area of areas) parts.push(`${area} area (label)`)
  const extra = reasons.filter((reason) => !reason.startsWith(`label ${AREA_LABEL_PREFIX}`))
  return `${level} · ${parts.join(' + ')}${extra.length ? ` · ${extra.join('; ')}` : ''}`
}
